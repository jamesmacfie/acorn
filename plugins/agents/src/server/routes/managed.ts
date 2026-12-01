import { sessionListQuerySchema, type SessionListFilter } from '../../shared/sessionList'
import { ACCOUNT_NAME_PATTERN, isAccountName } from '../../shared/accounts'
import type { Context } from 'hono'
import type { RunRowInput } from '@acorn/protocol/runs.ts'
import type { AgentContextSnapshot } from '@acorn/protocol/agentContext.ts'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import {
  type AppEnv,
  isPhoneWithoutShell,
  isProviderOperationError,
  isTaskConfined,
  mayActOnTask,
  requireDevice,
  respondError,
  routeCapability,
  routeCapabilityFor,
  setRouteTestCapability,
  viaBridge,
} from '@acorn/plugin-api/node'
import type {
  AgentEventPage,
  AgentAttachment,
  AgentArtifact,
  AgentSpawnedTurn,
  AgentBackgroundCommand,
  AgentDeleteResult,
  AgentFootprint,
  AgentProviderDescriptor,
  AgentRequest,
  AgentSession,
  AgentOpenRequestList,
  AgentSessionList,
  AgentSessionSnapshot,
  AgentToolCallRead,
  AgentTurn,
} from '../../contract/wire.ts'
import {
  agentWaitQuerySchema,
  createAgentSessionSchema,
  enqueueAgentTurnSchema,
  importAgentTranscriptSchema,
  patchAgentSessionSchema,
  patchQueuedTurnSchema,
  resolveAgentRequestSchema,
  sessionGoalSchema,
  sessionHandoffSchema,
  type CreateAgentSessionInput,
  type EnqueueAgentTurnInput,
  type ImportAgentTranscriptInput,
  type SessionHandoffTarget,
} from '../../shared/schemas'
import { agentMcpSessionSelectionSchema, type AgentSessionMcp } from '../../shared/mcpServers'
import type { SessionSummary, SessionSummaryInput } from '../../shared/sessionSummary'
import type { RequestExplainInput, RequestExplanation } from '../../shared/requestExplain'

export type ManagedAgentsBridge = {
  // Ownership resolvers for the task-scope guard below. See docs/security/transport-and-auth.md § Transport and auth.
  // Three of them, because three opaque ids each reach another task's agent: a session id, an
  // attachment id, and an artifact id. `null` means no such row, and the guard treats that the same as
  // "not yours", so nobody can probe which ids exist.
  //
  // Narrow reads, not a resolve through `snapshot()`, which would load every turn, event, and request
  // for a session to read one column.
  taskIdForSession(sessionId: string): Promise<string | null>
  taskIdForAttachment(attachmentId: string): Promise<string | null>
  taskIdForArtifact(artifactId: string): Promise<string | null>
  // Settles once the Node's startup cleanup has run. Every write waits for it.
  reconciled(): Promise<void>
  providers(force?: boolean): Promise<AgentProviderDescriptor[]>
  // Settings > Agents > Accounts (docs/managed-agents/accounts.md). Each answers the fresh provider list.
  addAccount(providerId: string, name: string): Promise<AgentProviderDescriptor[]>
  removeAccount(providerId: string, name: string): Promise<AgentProviderDescriptor[]>
  setDefaultAccount(providerId: string, name: string | null): Promise<AgentProviderDescriptor[]>
  setAccountDetails(
    providerId: string,
    name: string,
    change: { label?: string | null; icon?: string | null },
  ): Promise<AgentProviderDescriptor[]>
  setAccountDisplay(show: 'name' | 'icon'): Promise<AgentProviderDescriptor[]>
  openAccountTerminal(
    taskId: string,
    providerId: string,
    name: string,
    signIn?: boolean,
  ): Promise<{ terminalSessionId: string }>
  // Settings > Storage and memory. Node-wide, like `runs`.
  footprint(): Promise<AgentFootprint>
  stopIdleNow(): Promise<{ stopped: number }>
  // The merged run list's source for this plugin. Node-wide by construction.
  runs(): Promise<{ runs: RunRowInput[] }>
  uploadAttachment(taskId: string, filename: string, mediaType: string, bytes: Uint8Array): Promise<AgentAttachment>
  attachment(attachmentId: string): Promise<AgentAttachment | null>
  removeAttachment(attachmentId: string): Promise<boolean>
  attachmentContent(attachmentId: string): Promise<{ attachment: AgentAttachment; bytes: Uint8Array } | null>
  artifacts(sessionId: string): Promise<AgentArtifact[]>
  spawnedTurns(sessionId: string): Promise<AgentSpawnedTurn[]>
  artifact(artifactId: string): Promise<AgentArtifact | null>
  artifactContent(artifactId: string): Promise<{ artifact: AgentArtifact; bytes: Uint8Array } | null>
  createSession(input: CreateAgentSessionInput, idempotencyKey?: string): Promise<AgentSession>
  importTranscript(input: ImportAgentTranscriptInput): Promise<AgentSession>
  verifyImportedResume(sessionId: string): Promise<AgentSession>
  listSessions(filter: SessionListFilter): Promise<AgentSessionList>
  // Every request still waiting on a person, Node-wide, oldest first and bounded.
  openRequests(): Promise<AgentOpenRequestList>
  snapshot(
    sessionId: string,
    afterSeq?: number,
    eventLimit?: number,
    foldTools?: boolean,
  ): Promise<AgentSessionSnapshot>
  referenceContext(sessionId: string): Promise<AgentContextSnapshot>
  setGoal(sessionId: string, objective: string | null): Promise<AgentSession>
  resumeGoal(sessionId: string): Promise<AgentSession>
  events(sessionId: string, afterSeq?: number, limit?: number, foldTools?: boolean): Promise<AgentEventPage>
  /** Rejects with a 404 for a call the session doesn't have. */
  toolCall(sessionId: string, toolId: string): Promise<AgentToolCallRead>
  runningBackgroundCommands(taskId: string): Promise<AgentBackgroundCommand[]>
  enqueueTurn(sessionId: string, input: EnqueueAgentTurnInput): Promise<AgentTurn>
  implementCodexPlan(sessionId: string, itemId: string): Promise<AgentTurn>
  patchQueuedTurn(
    sessionId: string,
    turnId: string,
    patch: { input?: AgentTurn['input']; ordinal?: number },
  ): Promise<AgentTurn>
  cancelTurn(sessionId: string, turnId?: string): Promise<void>
  steerTurn(sessionId: string, turnId: string): Promise<AgentTurn>
  cancelSubagent(sessionId: string, subagentId: string): Promise<void>
  resolveRequest(
    sessionId: string,
    requestId: string,
    resolution: unknown,
    idempotencyKey: string,
    // Set for a phone without shell access (plugins/agents/src/server/sessions/phoneTurns.ts).
    options?: { phoneWithoutShell?: boolean },
  ): Promise<AgentRequest>
  patchSession(
    sessionId: string,
    patch: { title?: string; archived?: boolean; lastReadSeq?: number; config?: Record<string, unknown> },
    options?: { phoneWithoutShell?: boolean },
  ): Promise<AgentSession>
  fork(sessionId: string, title?: string): Promise<AgentSession>
  btw(sessionId: string, requestedConfigOptions?: Record<string, string>): Promise<AgentSession>
  handoff(
    sessionId: string,
    target: SessionHandoffTarget,
    options?: { phoneWithoutShell?: boolean },
  ): Promise<AgentSession>
  compact(sessionId: string): Promise<void>
  sessionMcp(sessionId: string): Promise<AgentSessionMcp>
  setSessionMcp(sessionId: string, enabled: string[]): Promise<AgentSessionMcp>
  regenerateTitle(sessionId: string): Promise<AgentSession>
  summarizeSession(
    sessionId: string,
    userId: string,
    input: SessionSummaryInput,
    signal: AbortSignal,
  ): Promise<SessionSummary>
  explainRequest(
    sessionId: string,
    requestId: string,
    userId: string,
    input: RequestExplainInput,
    signal: AbortSignal,
  ): Promise<RequestExplanation>
  deleteSession(sessionId: string): Promise<AgentDeleteResult>
  handoffToTerminal(sessionId: string): Promise<AgentSession>
  resumeManaged(sessionId: string): Promise<AgentSession>
  exportSession(
    sessionId: string,
    format: 'json' | 'markdown',
    variant: 'original' | 'redacted',
  ): Promise<{ content: string; digest: string }>
  wait(
    sessionId: string,
    afterSeq: number,
    until: 'ready' | 'attention' | 'turn_completed' | 'stopped',
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<AgentSessionSnapshot>
  search(query: string, filter?: { taskId?: string; workspaceId?: string; limit?: number }): Promise<AgentSession[]>
}

export const MANAGED_AGENTS = routeCapability<ManagedAgentsBridge>('agents.managedRoute')
/** @internal test compatibility; production providers use CapabilityRegistry.provide. */
export const setManagedAgentsBridge = (bridge: ManagedAgentsBridge | null): void =>
  setRouteTestCapability(MANAGED_AGENTS, bridge)

const pageQuerySchema = z.object({
  afterSeq: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(2_000).default(500),
  // Asked for, not assumed. A reader that sends `fold=1` gets one record per tool call per page and
  // honours `foldedThroughSeq`; an older one would page from the wrong seq and apply streamed output
  // twice, so it keeps every row (`foldToolEvents`). Mixed-version path until 2026-12-24.
  fold: z.literal('1').optional(),
})

// `redacted` is a separate copy with each secret finding replaced by a fixed marker; the stored
// session is unchanged (docs/security/secret-publication.md § Agents).
const exportQuerySchema = z.object({
  format: z.enum(['json', 'markdown']).default('json'),
  variant: z.enum(['original', 'redacted']).default('original'),
})
const forkBodySchema = z.object({ title: z.string().trim().min(1).max(500).optional() })
const btwBodySchema = z.object({ requestedConfigOptions: z.record(z.string(), z.string()).optional() })
const cancelBodySchema = z.object({ turnId: z.string().uuid().optional() })
const implementPlanBodySchema = z.object({ itemId: z.string().min(1).max(2_000) })
const attachmentQuerySchema = z.object({ taskId: z.string().uuid() })
const referenceQuerySchema = z.object({ taskId: z.string().uuid() })
const idempotencyKey = (headers: Headers): string | null => {
  const key = headers.get('idempotency-key')?.trim()
  return key && key.length >= 8 && key.length <= 200 ? key : null
}

// Reaching another task's session is the hole `requireTaskScope` closes for core: read its transcript,
// enqueue a turn, fork it, hand it to a terminal. None of these paths carries a taskId, so the mount
// over /v1/p/:plugin/tasks/:id cannot see them and this router resolves the owner itself. See
// docs/security/transport-and-auth.md § Transport and auth. One factory over three id kinds, because only the resolver
// differs.
const owns = (param: string, resolve: (b: ManagedAgentsBridge, id: string) => Promise<string | null>) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const id = c.req.param(param)
    if (!id || !isTaskConfined(c)) return next()
    const bridge = routeCapabilityFor(c, MANAGED_AGENTS)
    if (!bridge) return next() // let viaBridge answer 503 — "no runtime" is not "not yours"
    const taskId = await resolve(bridge, id)
    if (!taskId || !mayActOnTask(c, taskId)) return respondError(c, 404, 'not_found')
    await next()
  })

const ownsSession = owns('sessionId', (b, id) => b.taskIdForSession(id))
// `/sessions/search` is a static sibling of `/sessions/:sessionId`, so the session guard skips it.
// Without the skip it resolves a session named "search", gets null, and 404s a legitimate query for
// every confined caller. The search handler confines its own filter below.
const ownsSessionUnlessSearch = createMiddleware<AppEnv>((c, next) =>
  c.req.param('sessionId') === 'search' ? next() : ownsSession(c, next),
)
const ownsAttachment = owns('attachmentId', (b, id) => b.taskIdForAttachment(id))
// The startup cleanup stops every session the last process left running. A prompt that arrived first
// would reach a session the cleanup is about to stop, so writes wait for it. Reads don't, and a
// session it hasn't reached yet reads as working until the row it changes is sent.
const writesAfterCleanup = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') await routeCapabilityFor(c, MANAGED_AGENTS)?.reconciled()
  await next()
})
const ownsArtifact = owns('artifactId', (b, id) => b.taskIdForArtifact(id))

// Pin a list or search filter to a confined caller's own task. Returns null when the caller asked for a
// different task, which the route turns into the same 404 as every other denial. Rewriting the request
// silently would answer a question nobody asked.
const confineFilter = <F extends { taskId?: string }>(c: Context<AppEnv>, filter: F): F | null => {
  const principal = c.get('principal')
  if (!isTaskConfined(c)) return filter
  const own = principal?.taskId
  if (!own) return null // a confined principal with no task can see nothing
  if (filter.taskId && filter.taskId !== own) return null
  return { ...filter, taskId: own }
}

/** A one-shot generation on the reader's chosen model, for the run summary and a request explanation.
 *  A provider's own refusal keeps its status, and anything else reads as the provider being unreachable. */
const generate = async <S extends z.ZodType>(
  c: Context<AppEnv>,
  schema: S,
  run: (bridge: ManagedAgentsBridge, input: z.output<S>, userId: string) => Promise<unknown>,
): Promise<Response> => {
  const parsed = schema.safeParse(await c.req.json().catch(() => null))
  if (!parsed.success) return respondError(c, 400, 'bad_request')
  try {
    return await viaBridge(c, MANAGED_AGENTS, (bridge) => run(bridge, parsed.data, c.get('principal')!.userId))
  } catch (error) {
    if (isProviderOperationError(error)) return respondError(c, error.status, error.code)
    return respondError(c, 502, 'provider_unavailable')
  }
}

export const managedAgents = new Hono<AppEnv>()
  .use(
    '*',
    bodyLimit({
      maxSize: 12 * 1024 * 1024,
      onError: (c) => respondError(c, 413, 'request_too_large'),
    }),
  )
  // Renderer execution controls require owner authority, independently of session ownership.
  // Register before the ownership resolvers so denied callers cannot reach any runtime operation.
  // Agent execution uses the guarded delegation/workflow capabilities, never these HTTP controls.
  .on('GET', ['/providers', '/sessions/:sessionId/mcp', '/sessions/:sessionId/reference-context'], requireDevice)
  .on('PUT', ['/sessions/:sessionId/mcp', '/sessions/:sessionId/goal'], requireDevice)
  .on(
    'POST',
    [
      '/sessions',
      '/transcript-imports',
      '/sessions/:sessionId/turns',
      '/sessions/:sessionId/turns/:turnId/steer',
      '/sessions/:sessionId/implement-plan',
      '/sessions/:sessionId/requests/:requestId/resolve',
      '/sessions/:sessionId/fork',
      '/sessions/:sessionId/btw',
      '/sessions/:sessionId/handoff',
      '/sessions/:sessionId/compact',
      '/sessions/:sessionId/regenerate-title',
      '/sessions/:sessionId/handoff-terminal',
      '/sessions/:sessionId/summarize',
      '/sessions/:sessionId/requests/:requestId/explain',
      '/sessions/:sessionId/resume-managed',
      '/sessions/:sessionId/verify-imported-resume',
      '/sessions/:sessionId/goal/resume',
    ],
    requireDevice,
  )
  .on('PATCH', ['/sessions/:sessionId', '/sessions/:sessionId/turns/:turnId'], requireDevice)
  .on('DELETE', ['/sessions/:sessionId'], requireDevice)
  // Both mount forms per id kind, so the bare `/sessions/:sessionId` doesn't depend on whether a Hono
  // version lets `/*` match it.
  .use('/sessions/:sessionId', ownsSessionUnlessSearch)
  .use('/sessions/:sessionId/*', ownsSessionUnlessSearch)
  .use('/attachments/:attachmentId', ownsAttachment)
  .use('/attachments/:attachmentId/*', ownsAttachment)
  .use('/artifacts/:artifactId', ownsArtifact)
  .use('/artifacts/:artifactId/*', ownsArtifact)
  .use('*', writesAfterCleanup)
  // This plugin's contribution to core's merged run list. Read by the node
  // with service authority, so it takes no params and answers node-wide. Task callers use core's
  // filtered merged run list and cannot read this unfiltered source directly.
  //
  // A session is a run: it starts, takes time, spends money, and ends. Cost is not on the row —
  // it lives per turn inside `usage_json`, and parsing every turn's JSON to draw a list is the wrong
  // trade. The field is optional in the run shape for exactly this case.
  .get('/runs', (c) =>
    isTaskConfined(c) ? respondError(c, 403, 'forbidden') : viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.runs()),
  )
  .get('/providers', (c) => viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.providers(c.req.query('force') === 'true')))
  // Device only: which logins the Node's agents run on is the owner's choice, never a task agent's.
  .post('/providers/:providerId/accounts', requireDevice, async (c) => {
    const parsed = z
      .object({ name: z.string().regex(ACCOUNT_NAME_PATTERN) })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.addAccount(c.req.param('providerId'), parsed.data.name))
  })
  .put('/providers/:providerId/default-account', requireDevice, async (c) => {
    const parsed = z
      .object({ name: z.string().regex(ACCOUNT_NAME_PATTERN).nullable() })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.setDefaultAccount(c.req.param('providerId'), parsed.data.name),
    )
  })
  .patch('/providers/:providerId/accounts/:name', requireDevice, async (c) => {
    const name = c.req.param('name')
    const parsed = z
      .object({
        label: z.string().trim().min(1).max(40).nullable().optional(),
        icon: z.string().trim().min(1).max(200).nullable().optional(),
      })
      .safeParse(await c.req.json().catch(() => null))
    if (!isAccountName(name) || !parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.setAccountDetails(c.req.param('providerId'), name, parsed.data),
    )
  })
  // Device only, like the terminal's own create: the shell it opens runs commands as the person.
  .post('/providers/:providerId/accounts/:name/terminal', requireDevice, async (c) => {
    const name = c.req.param('name')
    const parsed = z
      .object({ taskId: z.string().min(1), signIn: z.boolean().optional() })
      .safeParse(await c.req.json().catch(() => null))
    if (!isAccountName(name) || !parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.openAccountTerminal(parsed.data.taskId, c.req.param('providerId'), name, parsed.data.signIn),
    )
  })
  // One choice for every harness's accounts.
  .put('/account-display', requireDevice, async (c) => {
    const parsed = z.object({ show: z.enum(['name', 'icon']) }).safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.setAccountDisplay(parsed.data.show))
  })
  .delete('/providers/:providerId/accounts/:name', requireDevice, (c) => {
    const name = c.req.param('name')
    if (!isAccountName(name)) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.removeAccount(c.req.param('providerId'), name))
  })
  // Settings > Storage and memory (docs/managed-agents/operations.md § Operations and failure). Device only: the
  // numbers cover every task's agents, and the stop reaches every task's processes, so neither is
  // something a task-scoped agent may ask for.
  // Node-wide, so a task's agent may not read it; the browser extension's badge reads it with a device
  // credential (docs/browser-extension/notifications.md).
  .get('/requests', requireDevice, (c) => viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.openRequests()))
  .get('/footprint', requireDevice, (c) => viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.footprint()))
  .post('/stop-idle', requireDevice, (c) => viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.stopIdleNow()))
  .post('/attachments', async (c) => {
    const parsed = attachmentQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    // taskId is a query param here, so no mount and no resolver reaches it.
    if (!mayActOnTask(c, parsed.data.taskId)) return respondError(c, 404, 'not_found')
    const declaredSize = Number(c.req.header('content-length') ?? 0)
    if (!Number.isFinite(declaredSize) || declaredSize < 0) return respondError(c, 400, 'bad_content_length')
    if (declaredSize > 11 * 1024 * 1024)
      return respondError(c, 413, 'attachment_too_large', ['Attachments are limited to 10 MiB each.'])
    const form = await c.req.formData().catch(() => null)
    const file = form?.get('file')
    if (!(file instanceof File)) return respondError(c, 400, 'attachment_required')
    if (file.size > 10 * 1024 * 1024)
      return respondError(c, 413, 'attachment_too_large', ['Attachments are limited to 10 MiB each.'])
    const bytes = new Uint8Array(await file.arrayBuffer())
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.uploadAttachment(parsed.data.taskId, file.name, file.type, bytes),
    )
  })
  // The bytes behind an attachment, so a transcript can draw the picture the reader sent rather than a
  // line of text naming it. Same shape as the artifact download below, including the `nosniff` and the
  // `no-store`: the content is whatever somebody uploaded, so nothing here lets a browser decide what
  // it is or keep a copy on disk.
  .get('/attachments/:attachmentId/content', async (c) => {
    const bridge = routeCapabilityFor(c, MANAGED_AGENTS)
    if (!bridge) return respondError(c, 503, 'bridge-unavailable')
    const result = await bridge.attachmentContent(c.req.param('attachmentId'))
    if (!result) return respondError(c, 404, 'attachment_not_found')
    const filename = result.attachment.filename.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 180) || 'attachment'
    return c.body(Uint8Array.from(result.bytes), 200, {
      'content-type': result.attachment.mediaType,
      'content-disposition': `attachment; filename="${filename.replaceAll('"', '')}"`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    })
  })
  .get('/attachments/:attachmentId', (c) =>
    viaBridge(c, MANAGED_AGENTS, async (bridge) => {
      const attachment = await bridge.attachment(c.req.param('attachmentId'))
      if (!attachment) throw new Error('Attachment not found.')
      return attachment
    }),
  )
  .delete('/attachments/:attachmentId', (c) =>
    viaBridge(c, MANAGED_AGENTS, async (bridge) => ({
      removed: await bridge.removeAttachment(c.req.param('attachmentId')),
    })),
  )
  .get('/sessions/:sessionId/artifacts', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.artifacts(c.req.param('sessionId'))),
  )
  .get('/sessions/:sessionId/spawned-turns', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.spawnedTurns(c.req.param('sessionId'))),
  )
  .get('/artifacts/:artifactId', (c) =>
    viaBridge(c, MANAGED_AGENTS, async (bridge) => {
      const artifact = await bridge.artifact(c.req.param('artifactId'))
      if (!artifact) throw new Error('Artifact not found.')
      return artifact
    }),
  )
  .get('/artifacts/:artifactId/content', async (c) => {
    const bridge = routeCapabilityFor(c, MANAGED_AGENTS)
    if (!bridge) return respondError(c, 503, 'bridge-unavailable')
    const result = await bridge.artifactContent(c.req.param('artifactId'))
    if (!result) return respondError(c, 404, 'artifact_not_found')
    const filename = result.artifact.title.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 180) || 'artifact'
    return c.body(Uint8Array.from(result.bytes), 200, {
      'content-type': result.artifact.mediaType ?? 'application/octet-stream',
      'content-disposition': `attachment; filename="${filename.replaceAll('"', '')}"`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    })
  })
  // Both list surfaces take an optional taskId filter, so for a confined caller the filter is the
  // authorization: omit it, or name another task, and the answer spans the node. Overriding it is narrower
  // than 404ing the call, since an agent legitimately lists and searches its own task's sessions;
  // `workspaceId` is left alone because the taskId pin already bounds the result either way.
  .get('/sessions', (c) => {
    const parsed = sessionListQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    const filter = confineFilter(c, parsed.data)
    if (!filter) return respondError(c, 404, 'not_found')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.listSessions(filter))
  })
  .get('/sessions/search', (c) => {
    const parsed = z
      .object({
        q: z.string().trim().min(1).max(500),
        taskId: z.string().uuid().optional(),
        workspaceId: z.string().uuid().optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    const { q, ...rest } = parsed.data
    const filter = confineFilter(c, rest)
    if (!filter) return respondError(c, 404, 'not_found')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.search(q, filter))
  })
  // The task's running background commands, for the terminal drawer (docs/managed-agents/background-commands.md).
  .get('/background-commands', (c) => {
    const parsed = z.object({ taskId: z.string().uuid() }).safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    // taskId is a query param here, so no mount and no resolver reaches it.
    if (!mayActOnTask(c, parsed.data.taskId)) return respondError(c, 404, 'not_found')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.runningBackgroundCommands(parsed.data.taskId))
  })
  .post('/sessions', async (c) => {
    const key = idempotencyKey(c.req.raw.headers)
    if (!key) return respondError(c, 400, 'idempotency_key_required')
    const parsed = createAgentSessionSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    // Spawning a provider CLI in a worktree: the taskId is in the body, so this is the check no mount
    // can make. Without it a task-scoped agent starts sessions in any task.
    if (!mayActOnTask(c, parsed.data.taskId)) return respondError(c, 404, 'not_found')
    // A custom agent's snapshot is the node's to write, from `customAgentId`. One a client put in
    // `config` itself would reach the agent's system prompt unread, so it is dropped here, with the other
    // keys only the node writes.
    const {
      customAgent: _unread,
      standingContext: _standingContext,
      standingContextTold: _standingContextTold,
      skillIndex: _skillIndex,
      account: _account,
      ...config
    } = parsed.data.config
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.createSession({ ...parsed.data, config }, key))
  })
  .post('/transcript-imports', async (c) => {
    const parsed = importAgentTranscriptSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    if (!mayActOnTask(c, parsed.data.taskId)) return respondError(c, 404, 'not_found')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.importTranscript(parsed.data))
  })
  .get('/sessions/:sessionId', (c) => {
    const parsed = pageQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.snapshot(c.req.param('sessionId'), parsed.data.afterSeq, parsed.data.limit, parsed.data.fold === '1'),
    )
  })
  .get('/sessions/:sessionId/reference-context', async (c) => {
    const parsed = referenceQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    const bridge = routeCapabilityFor(c, MANAGED_AGENTS)
    if (!bridge) return viaBridge(c, MANAGED_AGENTS, (runtime) => runtime.referenceContext(c.req.param('sessionId')))
    const ownerTaskId = await bridge.taskIdForSession(c.req.param('sessionId'))
    if (ownerTaskId !== parsed.data.taskId) return respondError(c, 404, 'not_found')
    return viaBridge(c, MANAGED_AGENTS, (runtime) => runtime.referenceContext(c.req.param('sessionId')))
  })
  .get('/sessions/:sessionId/events', (c) => {
    const parsed = pageQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.events(c.req.param('sessionId'), parsed.data.afterSeq, parsed.data.limit, parsed.data.fold === '1'),
    )
  })
  // One tool call folded across the session, such as a `panel_show` call a client draws on its own.
  .get('/sessions/:sessionId/tools/:toolId', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.toolCall(c.req.param('sessionId'), c.req.param('toolId'))),
  )
  .patch('/sessions/:sessionId', async (c) => {
    const parsed = patchAgentSessionSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    const options = { phoneWithoutShell: isPhoneWithoutShell(c.get('principal')) }
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.patchSession(c.req.param('sessionId'), parsed.data, options))
  })
  .delete('/sessions/:sessionId', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.deleteSession(c.req.param('sessionId'))),
  )
  .post('/sessions/:sessionId/turns', async (c) => {
    const key = idempotencyKey(c.req.raw.headers)
    if (!key) return respondError(c, 400, 'idempotency_key_required')
    const body = await c.req.json().catch(() => null)
    if (typeof body === 'object' && body != null && ('attendance' in body || 'posture' in body)) {
      return respondError(c, 400, 'bad_request')
    }
    const parsed = enqueueAgentTurnSchema.safeParse(
      typeof body === 'object' && body != null ? { ...body, idempotencyKey: key } : body,
    )
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    // Read again before the turn is sent (plugins/agents/src/server/sessions/phoneTurns.ts).
    if (isPhoneWithoutShell(c.get('principal'))) parsed.data.effectivePolicy.fromPhoneWithoutShell = true
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.enqueueTurn(c.req.param('sessionId'), parsed.data))
  })
  .post('/sessions/:sessionId/implement-plan', async (c) => {
    const parsed = implementPlanBodySchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.implementCodexPlan(c.req.param('sessionId'), parsed.data.itemId),
    )
  })
  .patch('/sessions/:sessionId/turns/:turnId', async (c) => {
    const parsed = patchQueuedTurnSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    // A queued turn's text from such a phone would reach the agent unmarked.
    if (parsed.data.input && isPhoneWithoutShell(c.get('principal')))
      return respondError(c, 403, 'phone_refused', [
        'A phone without shell access can’t edit a queued message. Remove it and send a new one.',
      ])
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.patchQueuedTurn(c.req.param('sessionId'), c.req.param('turnId'), parsed.data),
    )
  })
  // Idempotent by the row's own state: a repeat answers the row the first request moved.
  .post('/sessions/:sessionId/turns/:turnId/steer', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.steerTurn(c.req.param('sessionId'), c.req.param('turnId'))),
  )
  .delete('/sessions/:sessionId/turns/:turnId', (c) =>
    viaBridge(c, MANAGED_AGENTS, async (bridge) => {
      await bridge.cancelTurn(c.req.param('sessionId'), c.req.param('turnId'))
      return { ok: true }
    }),
  )
  .post('/sessions/:sessionId/cancel', async (c) => {
    const parsed = cancelBodySchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, async (bridge) => {
      await bridge.cancelTurn(c.req.param('sessionId'), parsed.data.turnId)
      return { ok: true }
    })
  })
  .post('/sessions/:sessionId/subagents/:subagentId/cancel', (c) =>
    viaBridge(c, MANAGED_AGENTS, async (bridge) => {
      await bridge.cancelSubagent(c.req.param('sessionId'), c.req.param('subagentId'))
      return { ok: true }
    }),
  )
  .post('/sessions/:sessionId/requests/:requestId/resolve', async (c) => {
    const key = idempotencyKey(c.req.raw.headers)
    if (!key) return respondError(c, 400, 'idempotency_key_required')
    const body = await c.req.json().catch(() => null)
    const parsed = resolveAgentRequestSchema.safeParse(
      typeof body === 'object' && body != null ? { ...body, idempotencyKey: key } : body,
    )
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.resolveRequest(c.req.param('sessionId'), c.req.param('requestId'), parsed.data.resolution, key, {
        phoneWithoutShell: isPhoneWithoutShell(c.get('principal')),
      }),
    )
  })
  .post('/sessions/:sessionId/fork', async (c) => {
    const parsed = forkBodySchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.fork(c.req.param('sessionId'), parsed.data.title))
  })
  .post('/sessions/:sessionId/btw', async (c) => {
    const parsed = btwBodySchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.btw(c.req.param('sessionId'), parsed.data.requestedConfigOptions),
    )
  })
  .post('/sessions/:sessionId/handoff', async (c) => {
    const parsed = sessionHandoffSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.handoff(c.req.param('sessionId'), parsed.data, {
        phoneWithoutShell: isPhoneWithoutShell(c.get('principal')),
      }),
    )
  })
  .post('/sessions/:sessionId/compact', (c) =>
    viaBridge(c, MANAGED_AGENTS, async (bridge) => {
      await bridge.compact(c.req.param('sessionId'))
      return { ok: true }
    }),
  )
  // Device only, for the reason Settings → MCP servers is: the switches decide which
  // commands the session's next start runs, and an agent must not pick its own.
  .get('/sessions/:sessionId/mcp', requireDevice, (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.sessionMcp(c.req.param('sessionId'))),
  )
  .put('/sessions/:sessionId/mcp', requireDevice, async (c) => {
    const parsed = agentMcpSessionSelectionSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.setSessionMcp(c.req.param('sessionId'), parsed.data.enabled))
  })
  .post('/sessions/:sessionId/regenerate-title', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.regenerateTitle(c.req.param('sessionId'))),
  )
  .post('/sessions/:sessionId/summarize', async (c) =>
    generate(c, (await import('../../shared/sessionSummary')).sessionSummarySchema, (bridge, input, userId) =>
      bridge.summarizeSession(c.req.param('sessionId'), userId, input, c.req.raw.signal),
    ),
  )
  .post('/sessions/:sessionId/requests/:requestId/explain', async (c) =>
    generate(c, (await import('../../shared/sessionSummary')).modelChoiceSchema, (bridge, input, userId) =>
      bridge.explainRequest(c.req.param('sessionId'), c.req.param('requestId'), userId, input, c.req.raw.signal),
    ),
  )
  .put('/sessions/:sessionId/goal', async (c) => {
    const parsed = sessionGoalSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.setGoal(c.req.param('sessionId'), parsed.data.objective))
  })
  .post('/sessions/:sessionId/goal/resume', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.resumeGoal(c.req.param('sessionId'))),
  )
  .post('/sessions/:sessionId/handoff-terminal', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.handoffToTerminal(c.req.param('sessionId'))),
  )
  .post('/sessions/:sessionId/resume-managed', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.resumeManaged(c.req.param('sessionId'))),
  )
  .post('/sessions/:sessionId/verify-imported-resume', (c) =>
    viaBridge(c, MANAGED_AGENTS, (bridge) => bridge.verifyImportedResume(c.req.param('sessionId'))),
  )
  .get('/sessions/:sessionId/export', (c) => {
    const parsed = exportQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, async (bridge) => ({
      format: parsed.data.format,
      variant: parsed.data.variant,
      ...(await bridge.exportSession(c.req.param('sessionId'), parsed.data.format, parsed.data.variant)),
    }))
  })
  .get('/sessions/:sessionId/wait', (c) => {
    const parsed = agentWaitQuerySchema.safeParse(c.req.query())
    if (!parsed.success) return respondError(c, 400, 'bad_request')
    return viaBridge(c, MANAGED_AGENTS, (bridge) =>
      bridge.wait(
        c.req.param('sessionId'),
        parsed.data.afterSeq,
        parsed.data.until,
        parsed.data.timeoutMs,
        c.req.raw.signal,
      ),
    )
  })
