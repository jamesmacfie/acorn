import type {
  Agent,
  Client,
  ContentBlock,
  CreateElicitationResponse,
  McpServer,
  RequestPermissionResponse,
  SessionConfigOption,
} from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { brokerEnv, AGENT_TOOL_PASSTHROUGH, createLogger } from '@acorn/plugin-api/node'
import { spawnOwnedProcess } from '../processes/ownedProcess'
import type { AgentInputPart } from '../../contract/wire.ts'
import {
  acpPermissionSubject,
  type AcpToolCallFacts,
  normalizeAcpConfig,
  normalizeAcpElicitation,
  normalizeAcpPermission,
  normalizeAcpUpdate,
  acpElicitationResponse,
  claudeBashLaunch,
} from './acpNormalizer'
import { ClaudeBackgroundCommands, claudeSessionState, claudeTaskRoots } from './claudeBackgroundCommands'
import { providerStderrNotice } from './diagnostics'
import { measureAgentStartup } from './startupTelemetry'
import { contextBlock } from './contextBlock'
import { sessionCustomAgent } from '../../shared/customAgents'
import type { HarnessLaunchSpec } from './harness'
import type { AcpLaunch } from './acpDriver'
import { withAccountHome } from './accountEnv'
import type {
  AgentDriverEvent,
  AgentDriverMcpServer,
  AgentDriverSession,
  AgentDriverStartOptions,
  AgentDriverSteerOptions,
  AgentDriverTurnOptions,
} from './types'

const log = createLogger('agents:provider', 'agents')

// The two JSON-RPC codes that mean "the session this row points at is gone". The protocol reserves the
// first for a resource the agent cannot find, which is what `session/load` answers; the second is plain
// invalid params, which is how an agent that only has `session/resume` refuses a reference it never
// stored. Either one is worth recovering from, and nothing else is.
const ACP_RESOURCE_NOT_FOUND = -32002
const ACP_INVALID_PARAMS = -32602
// Covers the idle that lands a moment before the prompt's response, since notifications race it.
const UNANSWERED_IDLE_MS = 1000

// One parked question, whatever kind it was. Each entry carries its own way back to its own corner of
// the protocol, so the resolve path below does not have to know a permission from a form.
export type PendingRequest = {
  resolve(resolution: unknown): void
  drain(): void
}

// The one way a parked request is answered, whether by the person through the session handle or by a
// policy veto that may arrive before the handle exists.
const resolvePending = (
  pending: Map<string, PendingRequest>,
  requestId: string,
  resolution: unknown,
  label: string,
): void => {
  const request = pending.get(requestId)
  if (!request) throw new Error(`The ${label} request is no longer pending.`)
  pending.delete(requestId)
  request.resolve(resolution)
}

const drain = (pending: Map<string, PendingRequest>): void => {
  for (const request of pending.values()) request.drain()
  pending.clear()
}

// An attachment goes inline when the agent said at `initialize` it takes that kind of block, so the agent
// never has to open the file. A session under the read block can't: the store sits in the data root
// (docs/managed-agents/read-block.md). Anything else goes as a link to the stored file.
export async function acpPrompt(
  parts: AgentInputPart[],
  attachments: AgentDriverTurnOptions['attachments'],
  capabilities: { image?: boolean; embeddedContext?: boolean } = {},
): Promise<ContentBlock[]> {
  return Promise.all(
    parts.map(async (part): Promise<ContentBlock> => {
      switch (part.type) {
        case 'text':
          return { type: 'text', text: part.text }
        case 'context':
          return {
            type: 'text',
            text: contextBlock(part),
          }
        case 'file':
          return {
            type: 'text',
            text: `Please use the file @${part.path}${part.lineStart ? `:${part.lineStart}${part.lineEnd ? `-${part.lineEnd}` : ''}` : ''}.`,
          }
        case 'attachment':
        case 'image': {
          const attachment = attachments[part.attachmentId]
          if (!attachment) throw new Error(`Attachment is unavailable: ${part.attachmentId}`)
          const uri = pathToFileURL(attachment.localPath).href
          if (capabilities.image && attachment.mediaType.startsWith('image/')) {
            return {
              type: 'image',
              data: (await readFile(attachment.localPath)).toString('base64'),
              mimeType: attachment.mediaType,
            }
          }
          // The attachment store decodes every text attachment to UTF-8.
          if (capabilities.embeddedContext && attachment.mediaType.startsWith('text/')) {
            return {
              type: 'resource',
              resource: { uri, mimeType: attachment.mediaType, text: await readFile(attachment.localPath, 'utf8') },
            }
          }
          return {
            type: 'resource_link',
            uri,
            name: attachment.filename,
            mimeType: attachment.mediaType,
            size: attachment.byteSize,
          }
        }
      }
    }),
  )
}

// Parked before the session hears about it, deliberately: announcing runs as far as SQLite and the
// websocket, and a reader who answered inside that window would find an empty map. If the announcement
// fails the entry has to go, or it is a question nobody can ever answer.
const announce = async (
  pending: Map<string, PendingRequest>,
  requestId: string,
  options: AgentDriverStartOptions,
  event: AgentDriverEvent,
): Promise<void> => {
  try {
    await options.onEvent(event)
  } catch (error) {
    pending.get(requestId)?.drain()
    pending.delete(requestId)
    throw error
  }
}

// Exported for its own test: everything here is a pure function of `options` and `pending`, and driving
// it directly is how the parked-request path is covered without spawning a child.
export function clientFor(
  options: AgentDriverStartOptions,
  label: string,
  pending: Map<string, PendingRequest>,
  replaying: () => boolean,
  background?: ClaudeBackgroundCommands,
  agentState?: (state: 'running' | 'idle') => Promise<void>,
): Client {
  // What each tool call announced before it asked. DeepSeek's permission request carries only the call's
  // id and leaves the command on the earlier `tool_call` update, so the subject is read from both. Capped
  // to the most recent calls: one that asks does so while it is still current.
  const toolCalls = new Map<string, AcpToolCallFacts>()
  const remember = (update: AcpToolCallFacts): void => {
    const known = toolCalls.get(update.toolCallId)
    toolCalls.delete(update.toolCallId)
    toolCalls.set(update.toolCallId, {
      toolCallId: update.toolCallId,
      kind: update.kind ?? known?.kind,
      rawInput: update.rawInput ?? known?.rawInput,
      locations: update.locations ?? known?.locations,
    })
    if (toolCalls.size > 100) toolCalls.delete(toolCalls.keys().next().value!)
  }
  return {
    async requestPermission(params) {
      remember(params.toolCall)
      const requestId = randomUUID()
      const response = new Promise<RequestPermissionResponse>((resolve) =>
        pending.set(requestId, {
          resolve: (resolution) => {
            const row =
              typeof resolution === 'object' && resolution != null ? (resolution as Record<string, unknown>) : {}
            const optionId = typeof row.optionId === 'string' ? row.optionId : null
            resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
          },
          drain: () => resolve({ outcome: { outcome: 'cancelled' } }),
        }),
      )
      await announce(pending, requestId, options, {
        type: 'permission_request',
        request: normalizeAcpPermission(requestId, params),
        subject: acpPermissionSubject(toolCalls.get(params.toolCall.toolCallId)!),
        open: () => pending.has(requestId),
        respond: (resolution) => resolvePending(pending, requestId, resolution, label),
      })
      return response
    },
    // Claude Code's AskUserQuestion and any MCP server's own form both arrive here. A url-mode
    // elicitation cannot: we advertise `form` alone, and an agent honours what the client declared.
    async unstable_createElicitation(params) {
      // A form is the only mode acorn advertises, and a form with no fields has no card. Both are
      // declined here rather than parked, because a parked request nobody can answer is a "Needs you"
      // that never goes away.
      if (params.mode !== 'form') return { action: 'decline' }
      const event = normalizeAcpElicitation(randomUUID(), params)
      if (event.type !== 'request' || !event.questions?.length) return { action: 'decline' }
      const requestId = event.requestId
      const response = new Promise<CreateElicitationResponse>((resolve) =>
        pending.set(requestId, {
          resolve: (resolution) => resolve(acpElicitationResponse(params, resolution)),
          // Not `decline`. The turn is over, so the tool call that asked should end with it rather than
          // run on with an empty answer.
          drain: () => resolve({ action: 'cancel' }),
        }),
      )
      await announce(pending, requestId, options, {
        type: 'input_request',
        request: event,
        open: () => pending.has(requestId),
        respond: (resolution) => resolvePending(pending, requestId, resolution, label),
      })
      return response
    },
    async sessionUpdate(params) {
      if (replaying()) return
      const update = params.update
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') remember(update)
      for (const event of normalizeAcpUpdate(params.update, label)) await options.onEvent(event)
      const launch = claudeBashLaunch(update)
      if (launch && update.sessionUpdate === 'tool_call_update') background?.launched(update.toolCallId, launch)
    },
    // Claude Code's raw SDK messages, which the session asked for by type (claudeHarness.ts): a
    // background command's exit, and Claude starting or finishing work.
    async extNotification(method, params) {
      if (method !== '_claude/sdkMessage') return
      const state = claudeSessionState(params)
      if (!state) await background?.notified(params)
      else if (!replaying()) await agentState?.(state)
    },
  }
}

// ACP names an environment as an ordered list of pairs rather than a map, so that a server declaring
// the same name twice is a protocol error the agent can report instead of a silent last-wins.
//
// An HTTP server goes only to an agent that said at `initialize` it takes one. Every ACP agent takes
// stdio, so that is the only transport with no capability to check.
export const acpMcpServers = (
  servers: readonly AgentDriverMcpServer[],
  capabilities: { http?: boolean } = {},
): { servers: McpServer[]; unsupported: string[] } => {
  const pairs = (record: Record<string, string>) => Object.entries(record).map(([name, value]) => ({ name, value }))
  const out: McpServer[] = []
  const unsupported: string[] = []
  for (const server of servers) {
    if (server.transport === 'stdio') {
      out.push({ name: server.name, command: server.command, args: server.args, env: pairs(server.env) })
    } else if (capabilities.http) {
      out.push({ type: 'http', name: server.name, url: server.url, headers: pairs(server.headers) })
    } else {
      unsupported.push(server.name)
    }
  }
  return { servers: out, unsupported }
}

export async function startAcpSession(
  options: AgentDriverStartOptions,
  spec: HarnessLaunchSpec,
  launch: AcpLaunch,
  own: (stop: () => Promise<void>) => void,
): Promise<AgentDriverSession> {
  const executable = launch.executable
    ? {
        path: launch.executable,
        version: await measureAgentStartup(options, 'provider.probe', async () =>
          (await import('./authProbe')).probeExecutableVersion(launch.executable!),
        ),
      }
    : undefined
  // Read the spec here, not through `this` below. The returned literal's methods rebind `this` to
  // the literal.
  const { id, label, quirks, promptQueueing } = spec
  // The SDK loads here, not at the top of the file. Building its generated schemas is a startup cost
  // (measureAgentStartup records it), the node loads this module on every boot, and most launches never
  // start an ACP session.
  const { ClientSideConnection, ndJsonStream, RequestError } = await measureAgentStartup(
    options,
    'driver.load',
    () => import('@agentclientprotocol/sdk'),
  )
  await options.onEvent({
    type: 'session_state',
    state: options.session.providerSessionRef ? 'replaying' : 'connecting',
  })

  options.signal?.throwIfAborted()
  const { child, owner } = spawnOwnedProcess({
    command: launch.file,
    args: launch.args,
    cwd: options.cwd,
    // brokerEnv, not `{ ...process.env }`: spreading the parent environment would hand the session
    // SESSION_ENC_KEY, INTERNAL_TOKEN, and GITHUB_CLIENT_*. See docs/security/credentials.md § Credential
    // handling. A passthrough glob is for tool configuration, never for credentials, which is why
    // `ANTHROPIC_*` and `OPENAI_*` are absent from the base allowlist AGENT_TOOL_PASSTHROUGH names.
    env: withAccountHome(
      {
        ...brokerEnv({
          env: options.env,
          passthrough: [...AGENT_TOOL_PASSTHROUGH, ...(spec.envPassthrough ?? [])],
        }),
        ...launch.env,
      },
      spec.accounts,
      options.accountHome,
    ),
  })
  // The node's log, not the transcript: an adapter writes its startup banner here, which would put a
  // useless row in the reader's conversation on every spawn. The content stays unlogged
  // (docs/security.md, credential handling).
  child.stderr.on('data', (chunk: Buffer) => {
    if (chunk.byteLength) log.warn(providerStderrNotice(label, chunk.byteLength))
  })
  const pending = new Map<string, PendingRequest>()
  // Only Claude Code launches these, and another harness never sends what starts one.
  const background = new ClaudeBackgroundCommands(async (event) => {
    await options.onEvent(event)
  }, claudeTaskRoots(options.env))
  let replaying = options.session.providerSessionRef != null
  let agent!: Agent
  let stopped = false
  let active = false
  // Claude Code says `running` and `idle` for every prompt, and for work it starts itself, such as
  // reading a background command's result after a turn ended. Only the second kind is news. Its states
  // alternate, so a `running` after a prompt went out is that prompt's, and any other is Claude's own.
  // Read in that order rather than against `active`: notifications race the prompt's response.
  let promptSent = false
  let selfBusy = false
  // Held until a turn's end has reached the runtime, so the runtime has closed that turn when it hears.
  let turnSettled: Promise<void> = Promise.resolve()
  let reported: Promise<void> = Promise.resolve()
  // Set while a prompt waits for its answer. See `answered`.
  let heard: ((state: 'running' | 'idle') => void) | null = null
  const agentState = async (state: 'running' | 'idle'): Promise<void> => {
    heard?.(state)
    if (state === 'running') {
      if (promptSent || selfBusy) {
        promptSent = false
        return
      }
      selfBusy = true
    } else {
      promptSent = false
      if (!selfBusy) return
      selfBusy = false
    }
    const settled = turnSettled
    const report = reported
      .then(() => settled)
      .then(() => options.onEvent({ type: 'provider_activity', busy: state === 'running', acornTurnId: null }))
    reported = report.catch(() => undefined)
    await report
  }
  let providerSessionRef = options.session.providerSessionRef
  const stop = (): Promise<void> => {
    stopped = true
    drain(pending)
    background.stop()
    return owner
      .stop(async () => {
        if (providerSessionRef && agent?.closeSession) await agent.closeSession({ sessionId: providerSessionRef })
        child.stdin.end()
      })
      .finally(() => {
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      })
  }
  own(stop)
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  )
  const connection = new ClientSideConnection((remote) => {
    agent = remote
    return clientFor(options, label, pending, () => replaying, background, agentState)
  }, stream)

  let notified = false
  const closed = (error?: Error): void => {
    drain(pending)
    if (stopped || notified) return
    notified = true
    void stop()
      .then(() => options.onClosed(error))
      .catch(() => undefined)
  }
  child.on('error', closed)
  child.on('exit', (code) =>
    closed(code === 0 ? undefined : new Error(`${label} exited with code ${code ?? 'unknown'}.`)),
  )
  void connection.closed.then(() => closed(new Error(`${label} ACP connection closed.`)), closed)

  const initialized = await measureAgentStartup(options, 'provider.initialize', async () =>
    agent.initialize({
      protocolVersion: 1,
      clientInfo: { name: 'acorn', version: '1.0.0' },
      // acorn declines every client capability but one. See docs/managed-agents/harnesses.md § Harnesses for
      // what each buys and why it is parked.
      //
      // Form elicitation is the exception, and declaring it is what lets an agent ask a question at
      // all: Claude Code's adapter disallows its own AskUserQuestion tool outright when this is
      // absent, and auto-declines anything an MCP server asks. `{}` is how the protocol spells yes.
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: {} },
        elicitation: { form: {} },
      },
    }),
  )
  // Two ways back into a session the agent still holds, and they are different calls. `session/load`
  // replays the history the agent kept; `session/resume` restores the context and sends nothing back.
  // An agent advertises whichever one it implements, Claude Code the first and DeepSeek the second, and
  // acorn reads that off the wire rather than out of a manifest, because the protocol already says it.
  const supportsResume =
    initialized.agentCapabilities?.sessionCapabilities?.resume != null && typeof agent.resumeSession === 'function'
  const supportsLoad = initialized.agentCapabilities?.loadSession === true && typeof agent.loadSession === 'function'

  let configOptions: readonly SessionConfigOption[] = []
  // acorn's own tool server and the user's, named on every session call. The runtime decides which:
  // a harness that registers acorn's through its CLI's own config file gets only the user's here, so
  // nothing is offered twice (docs/mcp.md § Configuration).
  const declared = acpMcpServers(options.mcpServers, initialized.agentCapabilities?.mcpCapabilities ?? {})
  const mcpServers = declared.servers
  if (declared.unsupported.length) {
    await options.onEvent({
      type: 'diagnostic',
      level: 'warning',
      message: `${label} does not take HTTP MCP servers, so this session runs without ${declared.unsupported.join(', ')}.`,
    })
  }
  const sessionMeta = spec.acpSessionMeta?.(
    options.session,
    { folders: options.skillFolders ?? [], plugins: options.skillPlugins ?? [] },
    options.loopHooks,
    options.attendanceInstructions,
    options.readBlock,
    options.untrusted,
  )
  // A custom agent's instructions, for a harness with no system prompt acorn can reach. Owed to each
  // provider session this driver creates, and never to one it picks back up, which already has them.
  const customAgent = sessionCustomAgent(options.session.config)
  const standing = options.session.config.standingContext
  const fallbackInstructions = !spec.systemPromptInstructions
    ? [
        customAgent?.instructions
          ? contextBlock({
              source: 'context.agent.instructions',
              label: `${customAgent.name} instructions`,
              content: customAgent.instructions,
            })
          : null,
        typeof standing === 'string' && standing
          ? contextBlock({ source: 'context.memory', label: 'Memory at session start', content: standing })
          : null,
      ]
        .filter(Boolean)
        .join('\n\n') || null
    : null
  let instructionsOwed = false
  const restoreChoices = async (offered: readonly SessionConfigOption[]): Promise<readonly SessionConfigOption[]> => {
    const earlier = options.session.config.configOptions
    if (!Array.isArray(earlier) || !providerSessionRef || !agent.setSessionConfigOption) return offered
    let current = offered
    const lost: string[] = []
    for (const { id } of offered) {
      const wanted = (earlier as Array<{ id?: unknown; currentValue?: unknown }>).find(
        (item) => item.id === id,
      )?.currentValue
      // Read from the latest answer, because one choice can move another: a model has its own efforts.
      const option = normalizeAcpConfig(current).find((item) => item.id === id)
      if (typeof wanted !== 'string' || !option || option.currentValue === wanted) continue
      const value = option.values.find((item) => item.value === wanted)
      const boolean = current.find((item) => item.id === id)?.type === 'boolean'
      try {
        if (value) {
          current = (
            await agent.setSessionConfigOption({
              sessionId: providerSessionRef,
              configId: id,
              ...(boolean ? { type: 'boolean' as const, value: wanted === 'true' } : { value: wanted }),
            })
          ).configOptions
          continue
        }
      } catch {
        // Reported with the others below.
      }
      lost.push(`${option.label} ${value?.label ?? wanted}`)
    }
    if (lost.length) {
      await options.onEvent({
        type: 'diagnostic',
        level: 'warning',
        message: `${label} restarted and could not go back to ${lost.join(', ')}, so it uses its own default for ${lost.length === 1 ? 'that' : 'those'}.`,
      })
    }
    return current
  }
  const createSession = async (): Promise<void> => {
    const created = await measureAgentStartup(options, 'provider.session.create', async () =>
      agent.newSession({
        cwd: options.cwd,
        additionalDirectories: [],
        mcpServers,
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      }),
    )
    providerSessionRef = created.sessionId
    configOptions = created.configOptions ?? []
    instructionsOwed = fallbackInstructions != null
  }
  if (providerSessionRef && (supportsResume || supportsLoad)) {
    // The same four fields either way: neither call takes a prompt, and acorn names no extra roots on
    // any session call it makes.
    const reference = {
      sessionId: providerSessionRef,
      cwd: options.cwd,
      additionalDirectories: [],
      // Named again rather than remembered. An agent that keeps a session does not keep the servers
      // it was told about, because the token in one of them is minted per start and the old one is
      // already dead.
      mcpServers,
      ...(sessionMeta ? { _meta: sessionMeta } : {}),
    }
    try {
      const reconnected = supportsResume
        ? await measureAgentStartup(options, 'provider.session.resume', async () => agent.resumeSession!(reference))
        : await measureAgentStartup(options, 'provider.session.load', async () => agent.loadSession!(reference))
      configOptions = reconnected?.configOptions ?? []
    } catch (error) {
      // The agent doesn't hold the session this row points at. Claude Code, for one, keys its store
      // by working directory, so a checkout that moved or a pruned transcript both land here.
      // Without the fallback the row's dead reference is retried on every start, the queued turn
      // never dispatches, and the session is stuck reporting provider_start_failed.
      //
      // A transport failure still throws. The recovery is for an agent that answered and said no.
      const code = error instanceof RequestError ? error.code : null
      if (code !== ACP_RESOURCE_NOT_FOUND && code !== ACP_INVALID_PARAMS) throw error
      await createSession()
      // Say it out loud. The transcript on screen stays, but the fresh session has never seen it,
      // so a reader who is not told will read the next answer as if the agent remembered. Not when no
      // turn ever ran: Claude Code stores nothing before one, so a restart then (an MCP change, say)
      // lands here with nothing lost.
      if (!options.noProviderExecutionHistory) {
        await options.onEvent({
          type: 'diagnostic',
          level: 'warning',
          message: `${label} no longer has the earlier session, so it starts fresh and cannot see the conversation above.`,
        })
      }
    }
  } else {
    await createSession()
  }
  // A restarted agent reports its own defaults, not what this session ran. Claude Code comes back on
  // its default model and effort, so the row's earlier choices go back before the metadata records them.
  if (options.session.providerSessionRef) configOptions = await restoreChoices(configOptions)
  replaying = false
  await measureAgentStartup(options, 'provider.metadata', async () =>
    options.onEvent({
      type: 'session_metadata',
      providerSessionRef: providerSessionRef ?? undefined,
      executable,
      configOptions: normalizeAcpConfig(configOptions),
    }),
  )
  await measureAgentStartup(options, 'provider.ready', async () =>
    options.onEvent({ type: 'session_state', state: 'ready' }),
  )

  let currentConfig = normalizeAcpConfig(configOptions)
  // Prompts sent into the running turn, oldest first, for an adapter with `promptQueueing`. The adapter
  // settles the prompt ahead of each one when Claude Code takes it, so a prompt that settles with one
  // behind it marks that one taken (docs/testing/claude-steering-spike-2026-10-13.md).
  const steers: Array<{
    turnId: string
    response: Promise<string | undefined>
    settle(outcome: 'taken' | 'missed'): void
  }> = []
  // The ACP SDK answers anything an agent throws as `Internal error` and puts the agent's own message
  // in `data.details`. The generic message tells the reader nothing, so the details win.
  const turnFailureMessage = (error: unknown): string => {
    const details =
      error instanceof RequestError ? (error.data as { details?: unknown } | undefined)?.details : undefined
    return typeof details === 'string' && details
      ? details
      : error instanceof Error
        ? error.message
        : `${label} turn failed.`
  }
  const send = async (blocks: ContentBlock[]): Promise<string | undefined> => {
    promptSent = true
    return (await agent.prompt({ sessionId: providerSessionRef!, prompt: blocks })).stopReason
  }
  // A prompt sent while Claude works on something it started itself joins that work, and
  // claude-agent-acp 0.54.1 never answers it, because the work's result counts as Claude's own. So
  // Claude staying idle with the prompt unanswered ends the turn, or the session reads working forever.
  const answered = (response: Promise<string | undefined>): Promise<string | undefined> =>
    new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      heard = (state) => {
        clearTimeout(timer)
        if (state === 'idle')
          timer = setTimeout(() => {
            log.warn(`${label} went idle without answering the prompt, so its turn ends there.`)
            resolve('end_turn')
          }, UNANSWERED_IDLE_MS)
      }
      response.then(
        (stopReason) => {
          clearTimeout(timer)
          resolve(stopReason)
        },
        (error: unknown) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  // ACP has one call for everything the client sends the agent, so a turn and a compaction request
  // both go through here. It emits nothing itself, because only one of the two is a turn.
  const prompt = async (blocks: ContentBlock[]): Promise<string | undefined> => {
    if (!providerSessionRef) throw new Error(`${label} has no initialized ACP session.`)
    if (active) throw new Error(`${label} already has an active turn.`)
    active = true
    try {
      let response = send(blocks)
      for (;;) {
        let stopReason: string | undefined
        let failure: unknown = null
        try {
          stopReason = await answered(response)
        } catch (error) {
          failure = error
        }
        // Nothing awaits between this read and `active` going false below, so a steer either joins
        // this list in time or finds the turn over.
        const next = failure && (stopped || connection.signal.aborted) ? undefined : steers.shift()
        if (!next) {
          if (failure) throw failure
          return stopReason
        }
        // Claude Code already holds the steered message and runs it after this failure, so the turn
        // goes on with it, and the failure is told rather than ending the turn.
        try {
          if (failure)
            await options.onEvent({ type: 'diagnostic', level: 'warning', message: turnFailureMessage(failure) })
          await options.onEvent({ type: 'steer_taken', turnId: next.turnId })
        } finally {
          // Settled even when the session is retiring, so the runtime never waits on it.
          next.settle('taken')
        }
        response = next.response
      }
    } finally {
      active = false
      heard = null
      for (const steer of steers.splice(0)) steer.settle('missed')
      // Whatever is still parked here is dead. No cancellation signal reaches an elicitation handler,
      // so this is the only place that hears about a question the agent gave up on, and without it
      // the ACP request is never answered and the durable row sits in "Needs you" for good.
      for (const [requestId, request] of [...pending]) {
        request.drain()
        pending.delete(requestId)
        // Swallowed: a failed write must not replace the turn's own outcome on the way out.
        try {
          await options.onEvent({ type: 'request_resolved', requestId, resolution: { cancelled: true } })
        } catch {
          /* the turn's own result is the one worth reporting */
        }
      }
    }
  }
  return {
    get providerSessionRef() {
      return providerSessionRef
    },
    get ready() {
      return !active && !stopped && !connection.signal.aborted
    },
    pid: child.pid,
    async sendTurn(turnOptions: AgentDriverTurnOptions) {
      let settle!: () => void
      turnSettled = new Promise((resolve) => (settle = resolve))
      try {
        const blocks = await acpPrompt(
          turnOptions.input,
          turnOptions.attachments,
          initialized.agentCapabilities?.promptCapabilities,
        )
        if (instructionsOwed && fallbackInstructions) {
          blocks.unshift({ type: 'text', text: fallbackInstructions })
          instructionsOwed = false
        }
        background.turnId = turnOptions.turn.id
        const stopReason = await prompt(blocks).finally(() => {
          background.turnId = null
        })
        await options.onEvent({ type: 'turn_completed', ...(stopReason ? { stopReason } : {}) })
        return {}
      } catch (error) {
        await options.onEvent({
          type: 'error',
          code: `${id}_turn_failed`,
          message: turnFailureMessage(error),
          retryable: false,
        })
        throw error
      } finally {
        settle()
      }
    },
    ...(promptQueueing
      ? {
          steer: async (steered: AgentDriverSteerOptions): Promise<'taken' | 'missed'> => {
            if (!active || !providerSessionRef) return 'missed'
            const blocks = await acpPrompt(
              steered.input,
              steered.attachments,
              initialized.agentCapabilities?.promptCapabilities,
            )
            if (!active) return 'missed'
            const response = send(blocks)
            // Read by the turn's loop when its turn comes. A rejection before then isn't unhandled.
            response.catch(() => undefined)
            return new Promise((settle) => steers.push({ turnId: steered.turn.id, response, settle }))
          },
        }
      : {}),
    // ACP has no compaction call, so the `manualCompaction` quirk means the agent implements a
    // `/compact` command. Without the quirk this stays undefined and the runtime refuses the request
    // rather than sending a prompt the agent answers as prose. No `turn_completed` here: this is not
    // a turn, and one would end whatever the transcript thinks is in flight.
    ...(quirks?.manualCompaction
      ? {
          compact: async () => {
            await prompt([{ type: 'text', text: '/compact' }])
            await options.onEvent({
              type: 'diagnostic',
              level: 'info',
              message: `${label} compacted the conversation.`,
            })
          },
        }
      : {}),
    async cancel() {
      if (!providerSessionRef || (!active && !selfBusy)) return
      await agent.cancel({ sessionId: providerSessionRef })
      drain(pending)
    },
    async resolveRequest(providerRequestId, resolution) {
      resolvePending(pending, providerRequestId, resolution, label)
    },
    async setConfig(optionId, value) {
      if (!providerSessionRef || !agent.setSessionConfigOption) return
      const response = await agent.setSessionConfigOption({
        sessionId: providerSessionRef,
        configId: optionId,
        value,
      })
      currentConfig = normalizeAcpConfig(response.configOptions)
      await options.onEvent({ type: 'session_metadata', configOptions: currentConfig })
      return currentConfig
    },
    stop,
  }
}
