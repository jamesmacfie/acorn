// The ManagedAgentsBridge, built over a ManagedAgentRuntime.
//
// It sits beside the routes, not in the plugin's node entry, because it is the error taxonomy that turns
// the runtime's thrown messages into the status codes the managed routes promise. The node entry owns
// composition, not HTTP semantics.
import { BridgeError, isProviderOperationError } from '@acorn/plugin-api/node'
import type { AgentRuntimeState } from '../../contract/wire.ts'
import type { RunStatus } from '@acorn/protocol/runs.ts'
import { sessionListRow } from '../../shared/sessionList'
import { foldToolEvents } from '../../shared/toolFold'
import { foldUsageEvents } from '../../shared/usageFold'
import type { ManagedAgentRuntime } from '../sessions/runtime'
import type { AgentDelegationService } from '../delegation/service'
import type { ManagedAgentsBridge } from './managed'
import { REFERENCE_EVENT_READ, sessionReferenceContext } from '../sessions/sessionReference'

// The runtime throws plain Errors and has no idea it is behind HTTP, so the mapping goes by message
// shape. An unmatched error rethrows and becomes a 500, which is the honest answer for a bug.
function bridgeFailure(error: unknown): never {
  // Something a phone needs shell access for (`PhoneShellRequiredError`), matched by name like the next.
  if (error instanceof Error && error.name === 'PhoneShellRequiredError')
    throw new BridgeError(403, 'phone_refused', error.message)
  // A file the attachment store turns down (`AttachmentRefusedError`). The message names the limit it broke.
  if (error instanceof Error && error.name === 'AttachmentRefusedError')
    throw new BridgeError(422, 'attachment_refused', error.message)
  // The secret gate's refusal (`SecretPublicationRefused`), matched by
  // shape so this bridge does not load the checker. Its message names rules and positions, never a value.
  if (error instanceof Error && 'refusal' in error) throw new BridgeError(409, 'secret_check_blocked', error.message)
  // The instruction check's refusal (`InstructionAdmissionError`), whose code says what to review.
  if (error instanceof Error && error.name === 'InstructionAdmissionError' && 'code' in error) {
    throw new BridgeError(409, String(error.code), error.message)
  }
  const message = error instanceof Error ? error.message : 'Managed agent operation failed.'
  if (/before summarizing|returned an empty/.test(message))
    throw new BridgeError(422, 'agent_summary_unavailable', message)
  // A request naming a provider this Node never registered, as opposed to one that is unavailable now.
  if (/^Unknown agent provider/.test(message)) throw new BridgeError(400, 'bad_request', message)
  if (/not found/i.test(message)) throw new BridgeError(404, 'agent_not_found', message)
  if (/already exists/.test(message)) throw new BridgeError(409, 'agent_conflict', message)
  if (/not available|unavailable|no mapped checkout/i.test(message)) {
    throw new BridgeError(422, 'agent_provider_unavailable', message)
  }
  // A request another answer is already settling, or a button the request never offered, is the
  // caller's conflict with the request's state, not a fault in the Node.
  if (/active turn|not ready|controlled|archived|pending|support|steer|in progress|not offered/i.test(message)) {
    throw new BridgeError(409, 'agent_conflict', message)
  }
  throw error
}

const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation()
  } catch (error) {
    return bridgeFailure(error)
  }
}

/** `guarded`, except a provider's own failure passes through for the route to report with its status. */
const generation = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation()
  } catch (error) {
    if (isProviderOperationError(error)) throw error
    return bridgeFailure(error)
  }
}

// How many sessions this plugin offers the merged list. Same reasoning as the workflows half: it is a
// "what is happening now" surface, not an archive.
const RUN_LIST_LIMIT = 100
// Open requests are rare, usually one per waiting session, so this is a bound, not a page.
const OPEN_REQUESTS_LIMIT = 100

const TERMINAL_AGENT_STATES = new Set<AgentRuntimeState>(['stopped', 'failed', 'archived'])

const toRunStatus = (state: AgentRuntimeState): RunStatus => {
  if (state === 'failed') return 'failed'
  if (state === 'stopped' || state === 'archived') return 'done'
  // Connected and idle, or blocked on a permission or a question: both are "somebody has to do
  // something before this moves".
  if (state === 'ready' || state === 'waiting') return 'waiting'
  return 'running'
}

export function managedAgentsBridge(
  runtime: ManagedAgentRuntime,
  delegation?: Pick<AgentDelegationService, 'projectSessionList'>,
  reconciled: Promise<void> = Promise.resolve(),
): ManagedAgentsBridge {
  // Not wrapped in `guarded`. These answer the router's authorization question, and bridgeFailure would
  // turn a "not found" into a thrown BridgeError(404), skipping the comparison the guard needs to make.
  const taskIdForSession = async (sessionId: string) => (await runtime.store.getSession(sessionId))?.taskId ?? null
  return {
    taskIdForSession,
    reconciled: () => reconciled,
    taskIdForAttachment: async (attachmentId) => (await runtime.attachments.get(attachmentId))?.taskId ?? null,
    // Two hops: an artifact belongs to a session, and the session names the task.
    taskIdForArtifact: async (artifactId) => {
      const sessionId = (await runtime.artifacts.get(artifactId))?.sessionId
      return sessionId ? await taskIdForSession(sessionId) : null
    },
    providers: (force) => guarded(() => runtime.providers.list(force)),
    addAccount: (providerId, name) => guarded(() => runtime.addAccount(providerId, name)),
    removeAccount: (providerId, name) => guarded(() => runtime.removeAccount(providerId, name)),
    setDefaultAccount: (providerId, name) => guarded(() => runtime.setDefaultAccount(providerId, name)),
    setAccountDetails: (providerId, name, change) => guarded(() => runtime.setAccountDetails(providerId, name, change)),
    setAccountDisplay: (show) => guarded(() => runtime.setAccountDisplay(show)),
    openAccountTerminal: (taskId, providerId, name, signIn) =>
      guarded(() => runtime.openAccountTerminal(taskId, providerId, name, signIn)),
    footprint: async () => ({
      ...(await runtime.upkeep.processFootprint()),
      ...(await runtime.upkeep.diskFootprint()),
    }),
    stopIdleNow: async () => ({ stopped: (await runtime.upkeep.stopIdleSessionsNow()).length }),
    // A session projected to the merged run list's shape. Live sessions
    // only: the list answers "what is happening on this node", and an archived session is history the
    // Agents pane already shows in full.
    //
    // Eleven runtime states collapse to four here, and the join is the useful part: `ready` and
    // `waiting` both mean blocked on a person, which is the state an owner scanning the list is
    // looking for.
    runs: async () => {
      const { sessions } = await guarded(() => runtime.store.listSessions({ archived: false, limit: RUN_LIST_LIMIT }))
      return {
        runs: sessions.map((session) => ({
          id: session.id,
          title: session.title,
          status: toRunStatus(session.runtimeState),
          startedAt: session.createdAt,
          endedAt: TERMINAL_AGENT_STATES.has(session.runtimeState) ? session.updatedAt : null,
          taskId: session.taskId,
          // No cost. It lives per turn inside `usage_json`, and parsing every turn to draw a list is
          // the wrong trade (see the `/runs` route).
          costUsd: null,
          detail: session.model ? `${session.providerId} · ${session.model}` : session.providerId,
        })),
      }
    },
    uploadAttachment: (taskId, filename, mediaType, bytes) =>
      guarded(() => runtime.attachments.upload(taskId, filename, mediaType, bytes)),
    attachment: (attachmentId) => guarded(() => runtime.attachments.get(attachmentId)),
    removeAttachment: (attachmentId) => guarded(() => runtime.attachments.removeUnreferenced(attachmentId)),
    attachmentContent: (attachmentId) => guarded(() => runtime.attachments.read(attachmentId)),
    artifacts: (sessionId) => guarded(() => runtime.artifacts.list(sessionId)),
    spawnedTurns: (sessionId) => guarded(() => runtime.store.spawnedTurns(sessionId)),
    artifact: (artifactId) => guarded(() => runtime.artifacts.get(artifactId)),
    artifactContent: (artifactId) => guarded(() => runtime.artifacts.read(artifactId)),
    // A device needs the durable row so it can select the conversation while the provider connects.
    // Workflow execution bypasses this HTTP bridge and keeps runtime.createSession's ready-on-return
    // contract.
    createSession: (input, idempotencyKey) => guarded(() => runtime.acceptSession(input, idempotencyKey)),
    importTranscript: (input) => guarded(() => runtime.importTranscript(input)),
    verifyImportedResume: (sessionId) => guarded(() => runtime.verifyImportedResume(sessionId)),
    listSessions: (filter) =>
      guarded(async () => {
        const page = await runtime.store.listSessions(filter)
        const projected = delegation ? await delegation.projectSessionList(page) : page
        return { ...projected, sessions: projected.sessions.map(sessionListRow) }
      }),
    openRequests: () => guarded(async () => ({ requests: await runtime.store.openRequests(OPEN_REQUESTS_LIMIT) })),
    // Folded here rather than in the store, because this is the one caller whose reader folds anyway.
    // `store.snapshot` still answers workflow execution and the wait route with every row
    // (`foldUsageEvents` says why). Usage folds for every reader, since applying a usage row twice
    // changes nothing; tool calls only for one that asks (`fold=1`). The client read paths already omit `searchText`.
    snapshot: (sessionId, afterSeq, eventLimit, foldTools) =>
      guarded(async () => {
        const snapshot = await runtime.store.clientSnapshot(sessionId, afterSeq, eventLimit)
        const events = foldUsageEvents(snapshot.events)
        return { ...snapshot, events: foldTools ? foldToolEvents(events) : events }
      }),
    referenceContext: (sessionId) =>
      guarded(async () => sessionReferenceContext(await runtime.store.recentSnapshot(sessionId, REFERENCE_EVENT_READ))),
    setGoal: (sessionId, objective) => guarded(() => runtime.setGoal(sessionId, objective)),
    resumeGoal: (sessionId) => guarded(() => runtime.resumeGoal(sessionId)),
    events: (sessionId, afterSeq, limit, foldTools) =>
      guarded(async () => {
        const page = await runtime.store.clientEventPage(sessionId, afterSeq, limit)
        const events = foldTools ? foldToolEvents(foldUsageEvents(page.events)) : page.events
        return { ...page, events }
      }),
    toolCall: (sessionId, toolId) =>
      guarded(async () => {
        const read = await runtime.store.toolCall(sessionId, toolId)
        if (!read) throw new BridgeError(404, 'not_found', 'This session has no such tool call.')
        return read
      }),
    runningBackgroundCommands: (taskId) => guarded(() => runtime.store.runningBackgroundCommands(taskId)),
    enqueueTurn: (sessionId, input) => guarded(() => runtime.enqueueTurn(sessionId, input)),
    implementCodexPlan: (sessionId, itemId) => guarded(() => runtime.implementCodexPlan(sessionId, itemId)),
    patchQueuedTurn: (sessionId, turnId, patch) => guarded(() => runtime.patchQueuedTurn(sessionId, turnId, patch)),
    cancelTurn: (sessionId, turnId) => guarded(() => runtime.cancelTurn(sessionId, turnId)),
    steerTurn: (sessionId, turnId) => guarded(() => runtime.steerTurn(sessionId, turnId)),
    cancelSubagent: (sessionId, subagentId) => guarded(() => runtime.cancelSubagent(sessionId, subagentId)),
    resolveRequest: (sessionId, requestId, resolution, idempotencyKey, options) =>
      guarded(() => runtime.resolveRequest(sessionId, requestId, resolution, idempotencyKey, options)),
    patchSession: (sessionId, patch, options) => guarded(() => runtime.patchSession(sessionId, patch, options)),
    fork: (sessionId, title) => guarded(() => runtime.fork(sessionId, title)),
    btw: (sessionId, requestedConfigOptions) => guarded(() => runtime.btw(sessionId, requestedConfigOptions)),
    handoff: (sessionId, target, options) => guarded(() => runtime.handoff(sessionId, target, options)),
    compact: (sessionId) => guarded(() => runtime.compact(sessionId)),
    sessionMcp: (sessionId) => guarded(() => runtime.sessionMcp(sessionId)),
    setSessionMcp: (sessionId, enabled) => guarded(() => runtime.setSessionMcpServers(sessionId, enabled)),
    regenerateTitle: (sessionId) => guarded(() => runtime.regenerateTitle(sessionId)),
    summarizeSession: (...args) => generation(() => runtime.summarizeSession(...args)),
    explainRequest: (...args) => generation(() => runtime.explainRequest(...args)),
    deleteSession: (sessionId) => guarded(() => runtime.deleteSession(sessionId)),
    handoffToTerminal: (sessionId) => guarded(() => runtime.handoffToTerminal(sessionId)),
    resumeManaged: (sessionId) => guarded(() => runtime.resumeManaged(sessionId)),
    exportSession: (sessionId, format, variant) => guarded(() => runtime.exportSession(sessionId, format, variant)),
    wait: (sessionId, afterSeq, until, timeoutMs, signal) =>
      guarded(() => runtime.wait(sessionId, afterSeq, until, timeoutMs, signal)),
    search: (query, filter) =>
      guarded(async () => (await runtime.store.searchSessions(query, filter)).map(sessionListRow)),
  }
}
