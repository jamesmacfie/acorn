import type { SessionListFilter } from '../../shared/sessionList'
import type { AgentContextSnapshot } from '@acorn/protocol/agentContext.ts'
import { activeNodeId, readBytes, readJson, sendForm, writeJson } from '@acorn/plugin-api/client'
import type {
  AgentAttachment,
  AgentArtifact,
  AgentBackgroundCommand,
  AgentDeleteResult,
  AgentEventPage,
  AgentFootprint,
  AgentProviderDescriptor,
  AgentRequest,
  AgentSession,
  AgentSessionList,
  AgentSessionSnapshot,
  AgentSpawnedTurn,
  AgentToolCallRead,
  AgentTurn,
} from '../../contract/wire.ts'
import type {
  CreateAgentSessionInput,
  EnqueueAgentTurnInput,
  ImportAgentTranscriptInput,
  SessionHandoffTarget,
} from '../../shared/schemas'
import type { AgentSessionMcp } from '../../shared/mcpServers'
import { MAX_INLINE_IMAGE_BYTES } from './inlineImage'
import { SUMMARY_TIMEOUT_MS, type SessionSummary, type SessionSummaryInput } from '../../shared/sessionSummary'
import { EXPLAIN_TIMEOUT_MS, type RequestExplainInput, type RequestExplanation } from '../../shared/requestExplain'

export type AgentOrigin = { nodeId?: string | null; signal?: AbortSignal }

const ROOT = '/v1/p/agents'
const sessionRoute = (sessionId: string, suffix = '') => `${ROOT}/sessions/${encodeURIComponent(sessionId)}${suffix}`

const jsonWrite = <T>(
  url: string,
  method: string,
  body?: unknown,
  idempotent: boolean | string = false,
  options: AgentOrigin = {},
): Promise<T> =>
  writeJson<T>(url, {
    ...options,
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(idempotent ? { 'idempotency-key': typeof idempotent === 'string' ? idempotent : crypto.randomUUID() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

export const managedAgentApi = {
  providers: (force = false, options: AgentOrigin = {}) =>
    readJson<AgentProviderDescriptor[]>(`${ROOT}/providers${force ? '?force=true' : ''}`, options),
  // Settings > Agents > Accounts. Each answers the fresh provider list.
  addAccount: (providerId: string, name: string) =>
    jsonWrite<AgentProviderDescriptor[]>(`${ROOT}/providers/${encodeURIComponent(providerId)}/accounts`, 'POST', {
      name,
    }),
  setDefaultAccount: (providerId: string, name: string | null) =>
    jsonWrite<AgentProviderDescriptor[]>(`${ROOT}/providers/${encodeURIComponent(providerId)}/default-account`, 'PUT', {
      name,
    }),
  setAccountDetails: (providerId: string, name: string, change: { label?: string | null; icon?: string | null }) =>
    jsonWrite<AgentProviderDescriptor[]>(
      `${ROOT}/providers/${encodeURIComponent(providerId)}/accounts/${encodeURIComponent(name)}`,
      'PATCH',
      change,
    ),
  setAccountDisplay: (show: 'name' | 'icon') =>
    jsonWrite<AgentProviderDescriptor[]>(`${ROOT}/account-display`, 'PUT', { show }),
  removeAccount: (providerId: string, name: string) =>
    jsonWrite<AgentProviderDescriptor[]>(
      `${ROOT}/providers/${encodeURIComponent(providerId)}/accounts/${encodeURIComponent(name)}`,
      'DELETE',
    ),
  // The Agent pane's terminal menu: a task terminal on one account, for the CLI's own setup. The
  // error card's sign-in button passes `signIn`, so the terminal runs the CLI's sign-in command.
  openAccountTerminal: (taskId: string, providerId: string, name: string, signIn?: boolean) =>
    jsonWrite<{ terminalSessionId: string }>(
      `${ROOT}/providers/${encodeURIComponent(providerId)}/accounts/${encodeURIComponent(name)}/terminal`,
      'POST',
      { taskId, ...(signIn ? { signIn } : {}) },
    ),
  // Settings > Storage and memory. At a named node, because the page says which node it shows.
  footprint: (options: { nodeId?: string } = {}) => readJson<AgentFootprint>(`${ROOT}/footprint`, options),
  stopIdle: (options: { nodeId?: string } = {}) =>
    writeJson<{ stopped: number }>(`${ROOT}/stop-idle`, { method: 'POST', ...options }),
  async uploadAttachment(taskId: string, file: File, options: AgentOrigin = {}): Promise<AgentAttachment> {
    const origin = { ...options, nodeId: options.nodeId === undefined ? activeNodeId() : options.nodeId }
    // The parts are described rather than encoded: main builds the real multipart body, so nothing here
    // hand-rolls a boundary and the upload rides the same pinned connection as every other request.
    return sendForm<AgentAttachment>(
      `${ROOT}/attachments?taskId=${encodeURIComponent(taskId)}`,
      [
        {
          name: 'file',
          filename: file.name,
          type: file.type || 'application/octet-stream',
          bytes: new Uint8Array(await file.arrayBuffer()),
        },
      ],
      'Unable to upload attachment.',
      origin,
    )
  },
  attachment: (attachmentId: string, options: AgentOrigin = {}) =>
    readJson<AgentAttachment>(`${ROOT}/attachments/${encodeURIComponent(attachmentId)}`, options),
  removeAttachment: (attachmentId: string, options: AgentOrigin = {}) =>
    jsonWrite<{ removed: boolean }>(
      `${ROOT}/attachments/${encodeURIComponent(attachmentId)}`,
      'DELETE',
      undefined,
      false,
      options,
    ),
  // Bytes, not a URL, for the reason artifactContent gives below.
  attachmentContent: (attachmentId: string, options: AgentOrigin = {}) =>
    readBytes(`${ROOT}/attachments/${encodeURIComponent(attachmentId)}/content`, 'Unable to read attachment.', options),
  attachmentPreview: (attachmentId: string, options: AgentOrigin = {}) =>
    readBytes(`${ROOT}/attachments/${encodeURIComponent(attachmentId)}/content`, 'Unable to read attachment preview.', {
      ...options,
      maxResponseBytes: MAX_INLINE_IMAGE_BYTES,
    }),
  artifacts: (sessionId: string) => readJson<AgentArtifact[]>(sessionRoute(sessionId, '/artifacts')),
  spawnedTurns: (sessionId: string, signal?: AbortSignal) =>
    readJson<AgentSpawnedTurn[]>(sessionRoute(sessionId, '/spawned-turns'), { signal }),
  artifact: (artifactId: string, options: AgentOrigin = {}) =>
    readJson<AgentArtifact>(`${ROOT}/artifacts/${encodeURIComponent(artifactId)}`, options),
  // Bytes, not a URL. There's no origin the browser could fetch an artifact from: under app:// a
  // route-builder path resolves against the client's own protocol handler, and only the broker holds
  // the device bearer. The caller turns this into a blob URL for the download.
  artifactContent: (artifactId: string, options: AgentOrigin = {}) =>
    readBytes(`${ROOT}/artifacts/${encodeURIComponent(artifactId)}/content`, 'Unable to download artifact.', options),
  artifactPreview: (artifactId: string, options: AgentOrigin = {}) =>
    readBytes(`${ROOT}/artifacts/${encodeURIComponent(artifactId)}/content`, 'Unable to read artifact preview.', {
      ...options,
      maxResponseBytes: MAX_INLINE_IMAGE_BYTES,
    }),
  // Explicit origin options bind continuation reads and delayed draft/media work to their Node.
  // Omitting the origin retains the active-Node behavior for synchronous surface actions.
  sessions: (filter: SessionListFilter = {}, options: AgentOrigin = {}) => {
    const query = new URLSearchParams({ cursorFormat: 'tuple-v1' })
    if (filter.cursor != null) query.set('cursor', String(filter.cursor))
    if (filter.limit != null) query.set('limit', String(filter.limit))
    if (filter.search) query.set('search', filter.search)
    if (filter.taskId) query.set('taskId', filter.taskId)
    if (filter.workspaceId) query.set('workspaceId', filter.workspaceId)
    if (filter.attention != null) query.set('attention', String(filter.attention))
    if (filter.archived != null) query.set('archived', String(filter.archived))
    return readJson<AgentSessionList>(`${ROOT}/sessions?${query}`, options)
  },
  search: (
    query: string,
    filter: { taskId?: string; workspaceId?: string; limit?: number } = {},
    options: AgentOrigin = {},
  ) => {
    const params = new URLSearchParams({ q: query, limit: String(filter.limit ?? 100) })
    if (filter.taskId) params.set('taskId', filter.taskId)
    if (filter.workspaceId) params.set('workspaceId', filter.workspaceId)
    return readJson<AgentSession[]>(`${ROOT}/sessions/search?${params}`, options)
  },
  createSession: (input: CreateAgentSessionInput, idempotencyKey?: string, options: AgentOrigin = {}) =>
    jsonWrite<AgentSession>(`${ROOT}/sessions`, 'POST', input, idempotencyKey ?? true, options),
  importTranscript: (input: ImportAgentTranscriptInput) =>
    jsonWrite<AgentSession>(`${ROOT}/transcript-imports`, 'POST', input),
  // `fold=1`: this reader takes one record per tool call and pages on from `foldedThroughSeq`
  // (`foldToolEvents`). A node that predates it ignores the flag and sends every row.
  // Mixed-version path until 2026-12-24.
  snapshot: (sessionId: string, afterSeq = 0, limit = 2_000, options: AgentOrigin = {}) =>
    readJson<AgentSessionSnapshot>(sessionRoute(sessionId, `?afterSeq=${afterSeq}&limit=${limit}&fold=1`), options),
  referenceContext: (sessionId: string, taskId: string, options: AgentOrigin = {}) =>
    readJson<AgentContextSnapshot>(
      sessionRoute(sessionId, `/reference-context?taskId=${encodeURIComponent(taskId)}`),
      options,
    ),
  events: (sessionId: string, afterSeq: number, limit = 2_000, options: AgentOrigin = {}) =>
    readJson<AgentEventPage>(sessionRoute(sessionId, `/events?afterSeq=${afterSeq}&limit=${limit}&fold=1`), options),
  toolCall: (sessionId: string, toolId: string, options: AgentOrigin = {}) =>
    readJson<AgentToolCallRead>(sessionRoute(sessionId, `/tools/${encodeURIComponent(toolId)}`), options),
  backgroundCommands: (taskId: string, options: AgentOrigin = {}) =>
    readJson<AgentBackgroundCommand[]>(`${ROOT}/background-commands?taskId=${encodeURIComponent(taskId)}`, options),
  enqueue: (
    sessionId: string,
    input: Omit<EnqueueAgentTurnInput, 'idempotencyKey'>,
    idempotencyKey?: string,
    options: AgentOrigin = {},
  ) => jsonWrite<AgentTurn>(sessionRoute(sessionId, '/turns'), 'POST', input, idempotencyKey ?? true, options),
  implementPlan: (sessionId: string, itemId: string) =>
    jsonWrite<AgentTurn>(sessionRoute(sessionId, '/implement-plan'), 'POST', { itemId }),
  patchQueuedTurn: (sessionId: string, turnId: string, patch: { input?: AgentTurn['input']; ordinal?: number }) =>
    jsonWrite<AgentTurn>(sessionRoute(sessionId, `/turns/${encodeURIComponent(turnId)}`), 'PATCH', patch),
  steerQueuedTurn: (sessionId: string, turnId: string, options: AgentOrigin = {}) =>
    jsonWrite<AgentTurn>(
      sessionRoute(sessionId, `/turns/${encodeURIComponent(turnId)}/steer`),
      'POST',
      undefined,
      false,
      options,
    ),
  removeQueuedTurn: (sessionId: string, turnId: string) =>
    jsonWrite<{ ok: true }>(sessionRoute(sessionId, `/turns/${encodeURIComponent(turnId)}`), 'DELETE'),
  cancel: (sessionId: string, turnId?: string) =>
    jsonWrite<{ ok: true }>(sessionRoute(sessionId, '/cancel'), 'POST', turnId ? { turnId } : {}),
  cancelSubagent: (sessionId: string, subagentId: string) =>
    jsonWrite<{ ok: true }>(sessionRoute(sessionId, `/subagents/${encodeURIComponent(subagentId)}/cancel`), 'POST', {}),
  resolve: (sessionId: string, requestId: string, resolution: unknown) =>
    jsonWrite<AgentRequest>(
      sessionRoute(sessionId, `/requests/${encodeURIComponent(requestId)}/resolve`),
      'POST',
      { resolution },
      true,
    ),
  patch: (
    sessionId: string,
    patch: { title?: string; archived?: boolean; lastReadSeq?: number; config?: Record<string, unknown> },
    options: AgentOrigin = {},
  ) => jsonWrite<AgentSession>(sessionRoute(sessionId), 'PATCH', patch, false, options),
  remove: (sessionId: string) => jsonWrite<AgentDeleteResult>(sessionRoute(sessionId), 'DELETE'),
  fork: (sessionId: string, title?: string) =>
    jsonWrite<AgentSession>(sessionRoute(sessionId, '/fork'), 'POST', title ? { title } : {}),
  btw: (sessionId: string, requestedConfigOptions?: Record<string, string>) =>
    jsonWrite<AgentSession>(sessionRoute(sessionId, '/btw'), 'POST', { requestedConfigOptions }),
  handoffTo: (sessionId: string, target: SessionHandoffTarget) =>
    jsonWrite<AgentSession>(sessionRoute(sessionId, '/handoff'), 'POST', target),
  compact: (sessionId: string) => jsonWrite<{ ok: true }>(sessionRoute(sessionId, '/compact'), 'POST'),
  mcp: (sessionId: string) => readJson<AgentSessionMcp>(sessionRoute(sessionId, '/mcp')),
  setMcp: (sessionId: string, enabled: string[]) =>
    jsonWrite<AgentSessionMcp>(sessionRoute(sessionId, '/mcp'), 'PUT', { enabled }),
  regenerateTitle: (sessionId: string) => jsonWrite<AgentSession>(sessionRoute(sessionId, '/regenerate-title'), 'POST'),
  summarize: (sessionId: string, input: SessionSummaryInput, options: AgentOrigin = {}) =>
    writeJson<SessionSummary>(sessionRoute(sessionId, '/summarize'), {
      ...options,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      timeoutMs: SUMMARY_TIMEOUT_MS + 10_000,
    }),
  explainRequest: (sessionId: string, requestId: string, input: RequestExplainInput, options: AgentOrigin = {}) =>
    writeJson<RequestExplanation>(sessionRoute(sessionId, `/requests/${encodeURIComponent(requestId)}/explain`), {
      ...options,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      timeoutMs: EXPLAIN_TIMEOUT_MS + 10_000,
    }),
  setGoal: (sessionId: string, objective: string | null, options: AgentOrigin = {}) =>
    jsonWrite<AgentSession>(sessionRoute(sessionId, '/goal'), 'PUT', { objective }, false, options),
  resumeGoal: (sessionId: string, options: AgentOrigin = {}) =>
    jsonWrite<AgentSession>(sessionRoute(sessionId, '/goal/resume'), 'POST', undefined, false, options),
  handoff: (sessionId: string) => jsonWrite<AgentSession>(sessionRoute(sessionId, '/handoff-terminal'), 'POST'),
  resumeManaged: (sessionId: string) => jsonWrite<AgentSession>(sessionRoute(sessionId, '/resume-managed'), 'POST'),
  verifyImportedResume: (sessionId: string) =>
    jsonWrite<AgentSession>(sessionRoute(sessionId, '/verify-imported-resume'), 'POST'),
  export: (sessionId: string, format: 'json' | 'markdown', variant: 'original' | 'redacted' = 'original') =>
    readJson<{ format: 'json' | 'markdown'; variant: 'original' | 'redacted'; content: string; digest: string }>(
      sessionRoute(sessionId, `/export?format=${format}&variant=${variant}`),
    ),
}
