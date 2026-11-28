import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentNormalizedEvent, AgentSession, AgentTurn } from '../../contract/wire.ts'
import type { AgentDriverEvent, AgentDriverMcpServer } from './types'
import type { MeasureAgentStartup } from './startupTelemetry'
import { sessionStartupTelemetry } from '../sessions/startupTelemetry'
import { makeTestNodeContext } from '@acorn/plugin-api/testkit'

const wire = vi.hoisted(() => ({
  threadReadResponse: {} as unknown,
  interruptError: undefined as Error | undefined,
  steerError: undefined as Error | undefined,
  modelsWait: undefined as Promise<void> | undefined,
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
  responses: [] as Array<{ id: string | number; result: unknown }>,
  modeResponse: {
    data: [
      { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' },
      { name: 'Default', mode: 'default', model: null, reasoning_effort: null },
    ],
  } as unknown,
  onNotification: undefined as
    | undefined
    | ((notification: { method: string; params: Record<string, unknown> }) => void),
  onRequest: undefined as
    | undefined
    | ((request: { id: string | number; method: string; params: Record<string, unknown> }) => void),
}))

vi.mock('../usage/processRunner', () => ({
  resolveUsageCommand: () => '/tmp/codex-test',
  usageProcessEnv: () => ({}),
}))
vi.mock('./authProbe', () => ({
  probeCodexAuthentication: async () => true,
  probeExecutableVersion: async () => 'codex-cli test',
}))
vi.mock('./jsonRpcProcess', () => ({
  JsonRpcProcess: class {
    closed = false

    constructor(options: {
      onNotification?(notification: { method: string; params: Record<string, unknown> }): void
      onRequest?(request: { id: string | number; method: string; params: Record<string, unknown> }): void
    }) {
      wire.onNotification = options.onNotification
      wire.onRequest = options.onRequest
    }

    async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
      wire.requests.push({ method, params })
      if (method === 'thread/start' || method === 'thread/resume') {
        return {
          thread: { id: 'thread-1' },
          model: 'gpt-codex',
          reasoningEffort: 'high',
          activePermissionProfile: null,
        }
      }
      if (method === 'model/list') {
        await wire.modelsWait
        return {
          data: [
            {
              id: 'gpt-codex',
              displayName: 'Codex',
              isDefault: true,
              defaultReasoningEffort: 'high',
              supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
            },
          ],
        }
      }
      if (method === 'permissionProfile/list' || method === 'skills/list') return { data: [] }
      if (method === 'collaborationMode/list') {
        if (wire.modeResponse instanceof Error) throw wire.modeResponse
        return wire.modeResponse
      }
      if (method === 'turn/start') return { turn: { id: 'turn-provider-1' } }
      if (method === 'thread/read') return wire.threadReadResponse
      if (method === 'turn/interrupt' && wire.interruptError) throw wire.interruptError
      if (method === 'turn/steer') {
        if (wire.steerError) throw wire.steerError
        return { turnId: params.expectedTurnId }
      }
      return {}
    }

    notify(): void {}
    respond(id: string | number, result: unknown): void {
      wire.responses.push({ id, result })
    }
    respondError(): void {}
    async stop(): Promise<void> {
      this.closed = true
    }
  },
}))

const session = (mode: string | null = null, resumed = false): AgentSession => ({
  id: 'session-1',
  taskId: 'task-1',
  providerId: 'codex',
  profileId: 'codex',
  kind: 'interactive',
  driverKind: 'codex-app-server',
  driverVersion: 'test',
  providerSessionRef: resumed ? 'thread-1' : null,
  controller: 'acorn',
  runtimeState: 'creating',
  attention: 'none',
  statusAuthority: 'protocol',
  title: 'Codex',
  model: null,
  config: mode
    ? {
        configOptions: [
          {
            id: 'mode',
            label: 'Mode',
            category: 'mode',
            currentValue: mode,
            values: [
              { value: 'default', label: 'Default' },
              { value: 'plan', label: 'Plan' },
            ],
          },
        ],
      }
    : {},
  parentSessionId: null,
  parentTurnId: null,
  subagents: [],
  queuedTurns: 0,
  lastEventSeq: 0,
  lastReadSeq: 0,
  archivedAt: null,
  createdAt: 0,
  updatedAt: 0,
})

const turn = (mode: string): AgentTurn => ({
  id: 'turn-1',
  sessionId: 'session-1',
  ordinal: 1,
  source: 'interactive',
  status: 'active',
  input: [{ type: 'text', text: 'Hello' }],
  effectivePolicy: { mode, model: 'gpt-codex', effort: 'high' },
  providerTurnRef: null,
  stopReason: null,
  usage: null,
  error: null,
  attempt: 1,
  createdAt: 0,
  startedAt: 0,
  completedAt: null,
})

async function start(
  mode: string | null = null,
  resumed = false,
  config: Record<string, unknown> = {},
  mcpServers: readonly AgentDriverMcpServer[] = [],
  measureStartup?: MeasureAgentStartup,
  skillPlugins?: readonly string[],
  attendanceInstructions?: string,
) {
  const events: AgentNormalizedEvent[] = []
  const driverEvents: AgentDriverEvent[] = []
  const { CodexAgentDriver } = await import('./codexDriver')
  const base = session(mode, resumed)
  const handle = await new CodexAgentDriver().start({
    session: { ...base, config: { ...base.config, ...config } },
    cwd: '/tmp',
    env: {},
    mcpServers,
    noProviderExecutionHistory: false,
    measureStartup,
    skillPlugins,
    attendanceInstructions,
    onEvent: (event) => {
      driverEvents.push(event)
      if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
        events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
    },
    onClosed: () => {},
  })
  return { driverEvents, events, handle }
}

const requestIds = (events: AgentNormalizedEvent[]): string[] =>
  events.flatMap((event) => (event.type === 'request' ? [event.requestId] : []))

describe('Codex collaboration modes', () => {
  beforeEach(() => {
    wire.threadReadResponse = {}
    wire.interruptError = undefined
    wire.steerError = undefined
    wire.modelsWait = undefined
    wire.requests.length = 0
    wire.responses.length = 0
    wire.modeResponse = {
      data: [
        { name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium' },
        { name: 'Default', mode: 'default', model: null, reasoning_effort: null },
      ],
    }
    wire.onRequest = undefined
    wire.onNotification = undefined
  })

  it('interrupts the selected child while its parent has no active turn', async () => {
    const { handle, events } = await start()
    wire.onNotification!({ method: 'turn/started', params: { threadId: 'child-1', turn: { id: 'child-turn-1' } } })
    await handle.cancelSubagent!('child-1')
    expect(wire.requests.filter((request) => request.method === 'turn/interrupt')).toEqual([
      { method: 'turn/interrupt', params: { threadId: 'child-1', turnId: 'child-turn-1' } },
    ])
    expect(handle.ready).toBe(true)
    wire.onNotification!({
      method: 'turn/completed',
      params: { threadId: 'child-1', turn: { id: 'child-turn-1', status: 'interrupted' } },
    })
    expect(events.filter((event) => event.type === 'subagent').at(-1)).toMatchObject({
      subagent: { id: 'child-1', status: 'idle' },
    })
  })

  it('reads a resumed child turn and leaves the parent turn available to cancel', async () => {
    const { handle } = await start(null, true)
    await handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    wire.threadReadResponse = {
      thread: {
        turns: [
          { id: 'old-turn', status: 'completed' },
          { id: 'resumed-child-turn', status: 'inProgress' },
        ],
      },
    }
    await handle.cancelSubagent!('child-1')
    await handle.cancel()
    expect(
      wire.requests.filter((request) => request.method === 'turn/interrupt').map((request) => request.params),
    ).toEqual([
      { threadId: 'child-1', turnId: 'resumed-child-turn' },
      { threadId: 'thread-1', turnId: 'turn-provider-1' },
    ])
  })

  it('does not interrupt a settled child or hide a provider cancellation failure', async () => {
    const { handle } = await start()
    wire.threadReadResponse = { thread: { turns: [{ id: 'settled', status: 'completed' }] } }
    await handle.cancelSubagent!('child-1')
    expect(wire.requests.some((request) => request.method === 'turn/interrupt')).toBe(false)
    wire.onNotification!({ method: 'turn/started', params: { threadId: 'child-1', turn: { id: 'child-turn-2' } } })
    wire.interruptError = new Error('Provider refused the interrupt')
    await expect(handle.cancelSubagent!('child-1')).rejects.toThrow('Provider refused the interrupt')
  })

  it('keeps a late command on its dispatched turn while another turn is active', async () => {
    const { handle, driverEvents } = await start()
    const first = { ...turn('default'), id: 'managed-first' }
    await handle.sendTurn({ turn: first, input: first.input, attachments: {} })
    wire.onNotification?.({
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-provider-1',
        item: { id: 'cmd', type: 'commandExecution', command: 'sleep 30' },
      },
    })
    wire.onNotification?.({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-provider-1', status: 'completed' } },
    })
    wire.onNotification?.({
      method: 'thread/status/changed',
      params: { threadId: 'thread-1', status: { type: 'idle' } },
    })
    const second = { ...turn('default'), id: 'managed-second' }
    await handle.sendTurn({ turn: second, input: second.input, attachments: {} })
    wire.onNotification?.({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-provider-1',
        item: { id: 'cmd', type: 'commandExecution', status: 'completed', aggregatedOutput: 'done' },
      },
    })
    wire.onNotification?.({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 'thread-1', turnId: 'turn-provider-1', itemId: 'cmd', delta: 'late' },
    })
    const commands = driverEvents.filter((event) => event.type === 'tool')
    expect(commands).toMatchObject([
      { acornTurnId: 'managed-first', tool: { status: 'running' } },
      { acornTurnId: 'managed-first', tool: { background: true } },
      { acornTurnId: 'managed-first', tool: { status: 'completed' } },
      { acornTurnId: 'managed-first', tool: { output: 'late' } },
    ])
    expect(commands[3]?.type === 'tool' && commands[3].tool.status).toBeUndefined()
    await handle.stop()
  })

  it('marks a command still running at the end of its turn as a background command, from a live capture', async () => {
    const capture = JSON.parse(
      readFileSync(new URL('./__fixtures__/codexBackgroundCommandWire.json', import.meta.url), 'utf8')
        .replaceAll('01a12d00-50e3-7e20-90b4-9240399277ff', 'thread-1')
        .replaceAll('01a12d00-52a2-76a0-8ec9-2e23bdb54886', 'turn-provider-1'),
    ) as {
      notifications: Array<{ method: string; params: Record<string, unknown> }>
    }
    const { handle, driverEvents } = await start()
    const sent = { ...turn('default'), id: 'managed-turn' }
    await handle.sendTurn({ turn: sent, input: sent.input, attachments: {} })
    for (const notification of capture.notifications) wire.onNotification?.(notification)
    const seen = driverEvents.flatMap((event): unknown[] =>
      event.type === 'tool'
        ? [{ turn: event.acornTurnId, ...event.tool }]
        : event.type === 'turn_completed'
          ? ['turn_completed']
          : [],
    )
    // The mark lands before the turn's end, so the runtime never reads the end of the turn as the end
    // of the command. Output after the turn and the exit stay on the card the turn opened.
    expect(seen).toMatchObject([
      { turn: 'managed-turn', status: 'running' },
      { turn: 'managed-turn', background: true },
      'turn_completed',
      { turn: 'managed-turn', output: 'done\n', outputAppend: true },
      { turn: 'managed-turn', status: 'completed', exitCode: 0 },
    ])
    await handle.stop()
  })

  it('supplies host attendance in the developer channel on creation and resume', async () => {
    for (const resumed of [false, true]) {
      const { handle } = await start(null, resumed, {}, [], undefined, undefined, 'Nobody is waiting to answer.')
      expect(
        wire.requests.find((request) => request.method === (resumed ? 'thread/resume' : 'thread/start'))?.params,
      ).toMatchObject({ developerInstructions: 'Nobody is waiting to answer.' })
      await handle.stop()
    }
  })

  it('separates a slow metadata request from initialization and records an optional failure', async () => {
    const ctx = makeTestNodeContext({ plugin: { name: 'agents' } })
    const startup = sessionStartupTelemetry(ctx.telemetry, session(), false, new AbortController().signal)!
    let release!: () => void
    wire.modelsWait = new Promise<void>((resolve) => {
      release = resolve
    })
    wire.modeResponse = new Error('private provider payload')
    const pending = startup.provider((measure) => start(null, false, {}, [], measure))
    const phases = () =>
      ctx.recorded.filter((record) => record.kind === 'span' && record.name === 'agent.session.phase')
    try {
      await vi.waitFor(() => expect(phases().some((record) => record.attrs.phase === 'provider.modes')).toBe(true))
      expect(phases().some((record) => record.attrs.phase === 'provider.initialize')).toBe(true)
      expect(phases().some((record) => record.attrs.phase === 'provider.models')).toBe(false)
      release()
      const { handle } = await pending
      startup.end('ok')
      expect(handle.ready).toBe(true)
      const provider = ctx.recorded.find((record) => record.kind === 'span' && record.name === 'agent.session')!
      expect(
        phases().every(
          (record) =>
            record.kind === 'span' &&
            provider.kind === 'span' &&
            record.traceId === provider.traceId &&
            record.parentSpanId === provider.spanId,
        ),
      ).toBe(true)
      expect(phases().find((record) => record.attrs.phase === 'provider.modes')).toMatchObject({
        status: 'error',
        attrs: { outcome: 'error' },
      })
      expect(phases().find((record) => record.attrs.phase === 'provider.models')).toMatchObject({ status: 'ok' })
      expect(JSON.stringify(ctx.recorded)).not.toContain('private provider payload')
      await handle.stop()
    } finally {
      release()
      await pending.then(({ handle }) => handle.stop()).catch(() => undefined)
      ctx.cleanup()
    }
  })

  // The same text on start and on resume, from the snapshot the session was created with.
  it('sends identical custom instructions and standing memory on thread start and resume', async () => {
    const customAgent = { id: 'a1', name: 'Bug reviewer', instructions: 'Review for correctness only.' }
    await (await start(null, false, { customAgent, standingContext: 'Stored memory.' })).handle.stop()
    expect(wire.requests.find((request) => request.method === 'thread/start')?.params).toMatchObject({
      developerInstructions: 'Review for correctness only.\n\nStored memory.',
    })
    await (await start(null, true, { customAgent, standingContext: 'Stored memory.' })).handle.stop()
    expect(wire.requests.find((request) => request.method === 'thread/resume')?.params).toMatchObject({
      developerInstructions: 'Review for correctness only.\n\nStored memory.',
    })
    wire.requests.length = 0
    await (await start()).handle.stop()
    expect(wire.requests.find((request) => request.method === 'thread/start')?.params).not.toHaveProperty(
      'developerInstructions',
    )
  })

  // Per process, beside the person's own skills, and before the thread, so its first turn lists them.
  // See docs/managed-agents/native-skills.md § Native skills.
  it.each([false, true])(
    'adds acorn skill roots before the thread with resumed=%s, and only when there are skills',
    async (resumed) => {
      await (await start(null, resumed, {}, [], undefined, ['/data/agent-skills/s1/1/acme'])).handle.stop()
      const methods = wire.requests.map((request) => request.method)
      expect(wire.requests.find((request) => request.method === 'skills/extraRoots/set')?.params).toEqual({
        extraRoots: ['/data/agent-skills/s1/1/acme/skills'],
      })
      expect(methods.indexOf('skills/extraRoots/set')).toBeLessThan(
        methods.indexOf(resumed ? 'thread/resume' : 'thread/start'),
      )
      wire.requests.length = 0
      await (await start(null, resumed)).handle.stop()
      expect(wire.requests.map((request) => request.method)).not.toContain('skills/extraRoots/set')
    },
  )

  it.each([false, true])('passes explicit MCP credentials for a custom agent with resumed=%s', async (resumed) => {
    const { handle } = await start(
      null,
      resumed,
      {
        customAgent: { id: 'a1', name: 'Phase delegator', instructions: 'Use Acorn delegation tools.' },
      },
      [
        {
          transport: 'stdio',
          name: 'acorn-dev',
          command: '/opt/acorn/node',
          args: ['/opt/acorn/mcp.js'],
          env: { ACORN_API_TOKEN: 'signed', ACORN_TASK_ID: 'task-1', ACORN_SESSION_ID: 'session-1' },
        },
      ],
    )
    await handle.stop()

    expect(
      wire.requests.find((request) => request.method === (resumed ? 'thread/resume' : 'thread/start'))?.params,
    ).toMatchObject({
      developerInstructions: 'Use Acorn delegation tools.',
      config: {
        mcp_servers: {
          'acorn-dev': {
            command: '/opt/acorn/node',
            args: ['/opt/acorn/mcp.js'],
            env: { ACORN_API_TOKEN: 'signed', ACORN_TASK_ID: 'task-1', ACORN_SESSION_ID: 'session-1' },
          },
        },
      },
    })
  })

  it('advertises the modes provider capability', async () => {
    const { CodexAgentDriver } = await import('./codexDriver')
    expect((await new CodexAgentDriver().probe()).capabilities).toEqual(
      expect.arrayContaining(['modes', 'generated_artifacts']),
    )
  })

  it('emits image generation output through the generated-artifact seam', async () => {
    const { driverEvents } = await start()
    wire.onNotification?.({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        item: {
          type: 'imageGeneration',
          id: 'image-1',
          status: 'completed',
          result: 'iVBORw0KGgo=',
        },
      },
    })
    await Promise.resolve()

    expect(driverEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'generated_artifact',
          kind: 'file',
          title: 'Generated image.png',
          mediaType: 'image/png',
        }),
      ]),
    )
  })

  it('advertises modes and sends each selected preset with complete settings', async () => {
    const { events, handle } = await start()
    const metadata = events.find((event) => event.type === 'session_metadata')
    expect(metadata).toMatchObject({ executable: { path: '/tmp/codex-test', version: 'codex-cli test' } })
    expect(
      metadata?.type === 'session_metadata' ? metadata.configOptions?.find((option) => option.id === 'mode') : null,
    ).toMatchObject({
      currentValue: 'default',
      values: [
        { value: 'default', label: 'Default' },
        { value: 'plan', label: 'Plan' },
      ],
    })

    await handle.sendTurn({ turn: turn('plan'), input: turn('plan').input, attachments: {} })
    expect(wire.requests.findLast((request) => request.method === 'turn/start')?.params).toMatchObject({
      collaborationMode: {
        mode: 'plan',
        settings: { model: 'gpt-codex', reasoning_effort: 'medium', developer_instructions: null },
      },
    })
    expect(wire.requests.findLast((request) => request.method === 'turn/start')?.params).not.toHaveProperty('model')
    expect(wire.requests.findLast((request) => request.method === 'turn/start')?.params).not.toHaveProperty('effort')

    const defaultSession = await start()
    await defaultSession.handle.setConfig?.('mode', 'default')
    await defaultSession.handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    expect(wire.requests.findLast((request) => request.method === 'turn/start')?.params).toMatchObject({
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-codex', reasoning_effort: 'high', developer_instructions: null },
      },
    })
  })

  it('omits the picker when mode discovery is unsupported', async () => {
    wire.modeResponse = new Error('Method not found')
    const { events } = await start()
    const metadata = events.find((event) => event.type === 'session_metadata')
    expect(
      metadata?.type === 'session_metadata' ? metadata.configOptions?.some((option) => option.id === 'mode') : true,
    ).toBe(false)
    expect(events).toContainEqual({ type: 'session_state', state: 'ready' })
  })

  it('preserves a stored Plan selection when resuming', async () => {
    const { events } = await start('plan', true)
    const metadata = events.find((event) => event.type === 'session_metadata')
    expect(
      metadata?.type === 'session_metadata'
        ? metadata.configOptions?.find((option) => option.id === 'mode')?.currentValue
        : null,
    ).toBe('plan')
  })

  it('synchronizes effective settings reported by Codex', async () => {
    const { events } = await start()
    wire.onNotification?.({
      method: 'thread/settings/updated',
      params: {
        threadId: 'thread-1',
        threadSettings: {
          model: 'gpt-codex',
          effort: 'medium',
          collaborationMode: {
            mode: 'plan',
            settings: { model: 'gpt-codex', reasoning_effort: 'medium', developer_instructions: null },
          },
        },
      },
    })
    await Promise.resolve()

    const metadata = events.findLast((event) => event.type === 'session_metadata')
    expect(
      metadata?.type === 'session_metadata'
        ? metadata.configOptions?.map((option) => [option.id, option.currentValue])
        : [],
    ).toEqual(
      expect.arrayContaining([
        ['mode', 'plan'],
        ['model', 'gpt-codex'],
        ['reasoning', 'medium'],
      ]),
    )
    expect(events).toContainEqual({ type: 'diagnostic', level: 'info', message: 'Mode changed to Plan' })
  })

  it('completes the request_user_input response on the app-server wire', async () => {
    const { events, handle } = await start('plan')
    wire.onRequest?.({
      id: 42,
      method: 'item/tool/requestUserInput',
      params: {
        questions: [{ id: 'scope', header: 'Scope', question: 'Which scope?', options: null }],
      },
    })
    await handle.resolveRequest(requestIds(events)[0]!, { answers: { scope: 'All files' } })
    expect(wire.responses).toEqual([
      {
        id: 42,
        result: { answers: { scope: { answers: ['All files'] } } },
      },
    ])
  })

  // Codex sends the failure as an `error` notification, then again on `turn/completed`, and puts the
  // provider's raw JSON body in the message.
  it('shows a failed turn once, with the provider message, and again on the next turn', async () => {
    const body = JSON.stringify({
      type: 'error',
      error: { message: "model 'gpt-6.1-sol' is not enabled in rustponsesapi", type: 'invalid_request_error' },
      status: 400,
    })
    const fail = async () => {
      const error = { message: body, codexErrorInfo: 'other' }
      wire.onNotification?.({ method: 'error', params: { error, willRetry: false } })
      wire.onNotification?.({
        method: 'turn/completed',
        params: { turn: { id: 'turn-provider-1', status: 'failed', error } },
      })
      await Promise.resolve()
    }
    const { events, handle } = await start()
    const errors = () => events.filter((event) => event.type === 'error')

    await handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    await fail()
    expect(errors()).toEqual([
      {
        type: 'error',
        code: 'other',
        message: "model 'gpt-6.1-sol' is not enabled in rustponsesapi",
        retryable: false,
      },
    ])

    wire.onNotification?.({ method: 'thread/status/changed', params: { status: { type: 'idle' } } })
    await handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    await fail()
    expect(errors()).toHaveLength(2)
  })

  // Each app-server process numbers its requests from 0, so a resumed session asks a second
  // request 0. Reusing that number would attach the new question to the one already answered.
  it('gives a request Codex numbered again after a restart its own id', async () => {
    const ask = () =>
      wire.onRequest?.({
        id: 0,
        method: 'item/tool/requestUserInput',
        params: { questions: [{ id: 'scope', header: 'Scope', question: 'Which scope?', options: null }] },
      })
    const first = await start('plan')
    ask()
    const second = await start('plan', true)
    ask()
    const [before] = requestIds(first.events)
    const [after] = requestIds(second.events)
    expect(before).not.toBe('0')
    expect(after).not.toBe(before)
    await second.handle.resolveRequest(after!, { answers: { scope: 'All files' } })
    expect(wire.responses).toEqual([{ id: 0, result: { answers: { scope: { answers: ['All files'] } } } }])
  })
})

describe('Codex steering', () => {
  const steered = { ...turn('default'), id: 'steer-1', status: 'steering' as const }
  const steerOptions = { turn: steered, input: [{ type: 'text' as const, text: 'Stop' }], attachments: {} }
  const agentText = (text: string) =>
    wire.onNotification?.({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-provider-1', itemId: 'reply', delta: text },
    })
  const order = (events: AgentDriverEvent[]) =>
    events.flatMap((event) =>
      event.type === 'steer_taken' ? ['steer'] : event.type === 'turn_completed' ? ['completed'] : [],
    )

  beforeEach(() => {
    wire.requests.length = 0
    wire.steerError = undefined
  })

  it('sends the message into the running turn and takes it when its user item joins', async () => {
    const { handle, driverEvents } = await start()
    await handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    const outcome = handle.steer!({ ...steerOptions, activeTurnId: 'turn-1' })
    await Promise.resolve()
    expect(wire.requests.findLast((request) => request.method === 'turn/steer')?.params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-provider-1',
      clientUserMessageId: 'steer-1',
      input: [{ type: 'text', text: 'Stop', text_elements: [] }],
    })
    agentText('Still streaming')
    expect(order(driverEvents)).toEqual([])
    wire.onNotification?.({
      method: 'item/started',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-provider-1',
        item: { id: 'user-2', type: 'userMessage', clientId: 'steer-1', content: [] },
      },
    })
    await expect(outcome).resolves.toBe('taken')
    expect(driverEvents.filter((event) => event.type === 'steer_taken')).toEqual([
      { type: 'steer_taken', turnId: 'steer-1' },
    ])
  })

  it('takes an accepted steer before the turn ends when its item never came', async () => {
    const { handle, driverEvents } = await start()
    await handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    const outcome = handle.steer!({ ...steerOptions, activeTurnId: 'turn-1' })
    await Promise.resolve()
    wire.onNotification?.({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-provider-1', status: 'interrupted' } },
    })
    await expect(outcome).resolves.toBe('taken')
    expect(order(driverEvents)).toEqual(['steer', 'completed'])
  })

  it('misses when Codex refuses because the turn already ended', async () => {
    const { handle, driverEvents } = await start()
    await handle.sendTurn({ turn: turn('default'), input: turn('default').input, attachments: {} })
    wire.steerError = new Error('expected active turn id `turn-provider-1` but found `none`')
    await expect(handle.steer!({ ...steerOptions, activeTurnId: 'turn-1' })).resolves.toBe('missed')
    wire.onNotification?.({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-provider-1', status: 'completed' } },
    })
    expect(order(driverEvents)).toEqual(['completed'])
  })

  it('misses without a request when no turn is running', async () => {
    const { handle } = await start()
    await expect(handle.steer!({ ...steerOptions, activeTurnId: 'turn-1' })).resolves.toBe('missed')
    expect(wire.requests.some((request) => request.method === 'turn/steer')).toBe(false)
  })
})
