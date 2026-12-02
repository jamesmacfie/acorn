import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AgentNormalizedEvent, AgentSession } from '../../contract/wire.ts'
import type { AgentDriverEvent, AgentDriverPermissionRequest, AgentDriverStartOptions } from './types'
import { AcpDriver } from './acpDriver'
import { acpMcpServers, acpPrompt, clientFor, type PendingRequest } from './acpSession'
import { harnessCapabilities } from './harness'
import { makeTestNodeContext } from '@acorn/plugin-api/testkit'
import { sessionStartupTelemetry } from '../sessions/startupTelemetry'

const sessionWithRef = (providerSessionRef: string): AgentSession => ({
  id: 'session-1',
  taskId: 'task-1',
  providerId: 'stub',
  profileId: 'stub',
  kind: 'interactive',
  driverKind: 'acp',
  driverVersion: 'acp-1',
  providerSessionRef,
  controller: 'acorn',
  runtimeState: 'creating',
  attention: 'none',
  statusAuthority: 'protocol',
  title: 'Stub session',
  model: null,
  config: {},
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

// The generic driver's one branch worth pinning: resolving the two spawn forms into a descriptor
// without spawning anything. `probe()` never throws, so a harness that cannot start shows up as a row
// with a diagnostic rather than as a failed discovery.

describe('the generic ACP driver describes a harness before it starts one', () => {
  it('reports a command-form harness as uninstalled when its CLI is not on PATH', async () => {
    const descriptor = await new AcpDriver({
      id: 'nowhere',
      profileId: 'nowhere',
      label: 'Nowhere',
      spawn: { command: 'acorn-harness-that-does-not-exist', args: ['acp'] },
    }).probe()

    expect(descriptor.installed).toBe(false)
    expect(descriptor.diagnostics).toEqual(['acorn-harness-that-does-not-exist is not available on PATH.'])
    expect(descriptor.executable).toBeUndefined()
    // Never guessed from an id list: no probe was declared, so the health row shows installed-or-not.
    expect(descriptor.authenticated).toBeNull()
  })

  it('reports an entry-form harness as uninstalled when the adapter cannot be resolved', async () => {
    const descriptor = await new AcpDriver({
      id: 'adapterless',
      profileId: 'adapterless',
      label: 'Adapterless',
      spawn: {
        entry: () => {
          throw new Error('no such module')
        },
      },
    }).probe()

    expect(descriptor.installed).toBe(false)
    expect(descriptor.diagnostics).toEqual(['The Adapterless ACP adapter is unavailable.'])
  })

  it('finds a command-form harness on PATH and asks the declared auth probe about it', async () => {
    const asked: string[] = []
    const descriptor = await new AcpDriver({
      // `node` is the one executable this suite can rely on being on PATH.
      id: 'node-harness',
      profileId: 'node-harness',
      label: 'Node harness',
      spawn: { command: 'node' },
      probeAuth: async (executable) => {
        asked.push(executable)
        return true
      },
    }).probe()

    expect(descriptor.installed).toBe(true)
    expect(descriptor.diagnostics).toEqual([])
    expect(descriptor.executable).toMatch(/node$/)
    expect(descriptor.authenticated).toBe(true)
    // Asked about the resolved absolute path, not the bare name.
    expect(asked).toEqual([descriptor.executable])
  })

  // The recovery worth pinning, because the alternative is a session nobody can use: the agent's store
  // no longer holds the reference on the row, and every start retries it and fails.
  it('starts a fresh provider session when the agent no longer has the stored one', async () => {
    const ctx = makeTestNodeContext({ plugin: { name: 'agents' } })
    const session = sessionWithRef('d2c6edee-10be-460b-a636-083f68dcde6f')
    const startup = sessionStartupTelemetry(ctx.telemetry, session, false, new AbortController().signal)!
    const events: AgentNormalizedEvent[] = []
    const handle = await startup.provider((measureStartup) =>
      new AcpDriver({
        id: 'stub',
        profileId: 'stub',
        label: 'Stub',
        spawn: {
          entry: () => fileURLToPath(new URL('./__fixtures__/forgetfulAcpAgent.mjs', import.meta.url)),
        },
        quirks: { sessionPersistence: true },
      }).start({
        session,
        measureStartup,
        cwd: process.cwd(),
        env: {},
        mcpServers: [],
        noProviderExecutionHistory: false,
        onEvent: (event) => {
          if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
            events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
        },
        onClosed: () => {},
      }),
    )
    startup.end('ok')

    try {
      expect(handle.providerSessionRef).toBe('fresh-session-id')
      // The reader is told the agent cannot see the transcript above, and the row's dead reference is
      // replaced by the session_metadata projection.
      expect(events.filter((event) => event.type === 'diagnostic' && event.level === 'warning')).toHaveLength(1)
      expect(events).toContainEqual(expect.objectContaining({ type: 'session_state', state: 'ready' }))
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'session_metadata', providerSessionRef: 'fresh-session-id' }),
      )
      const phases = ctx.recorded.filter((record) => record.kind === 'span' && record.name === 'agent.session.phase')
      expect(phases.find((record) => record.attrs.phase === 'provider.session.load')).toMatchObject({ status: 'error' })
      expect(phases.find((record) => record.attrs.phase === 'provider.session.create')).toMatchObject({ status: 'ok' })
      const provider = ctx.recorded.find((record) => record.kind === 'span' && record.name === 'agent.session')!
      expect(
        phases.every(
          (record) =>
            record.kind === 'span' &&
            provider.kind === 'span' &&
            record.traceId === provider.traceId &&
            record.parentSpanId === provider.spanId,
        ),
      ).toBe(true)
    } finally {
      await handle.stop()
      ctx.cleanup()
    }
  })

  // The other half of the reconnect. An agent that keeps its sessions may offer `session/resume`
  // instead of `session/load`, as DeepSeek's ACP server does, and reading only `session/load` would
  // start a fresh agent under the old transcript every time.
  it('resumes a stored provider session when the agent offers resume rather than load', async () => {
    const events: AgentNormalizedEvent[] = []
    const handle = await new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: {
        entry: () => fileURLToPath(new URL('./__fixtures__/resumableAcpAgent.mjs', import.meta.url)),
      },
      // No quirks on purpose: which reconnect an agent supports is on the wire, so a harness declares
      // nothing to get this.
    }).start({
      session: sessionWithRef('d2c6edee-10be-460b-a636-083f68dcde6f'),
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
          events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
      },
      onClosed: () => {},
    })

    try {
      expect(handle.providerSessionRef).toBe('d2c6edee-10be-460b-a636-083f68dcde6f')
      // Nothing was lost, so the reader is told nothing.
      expect(events.filter((event) => event.type === 'diagnostic')).toHaveLength(0)
      expect(events).toContainEqual(expect.objectContaining({ type: 'session_state', state: 'ready' }))
    } finally {
      await handle.stop()
    }
  })

  // Claude Code resumes on its default model and effort, so a session the user had moved to another
  // model quietly ran its later turns on the default, with no line in the chat saying so.
  it.each([
    { earlier: 'fable', model: 'fable', warnings: 0 },
    { earlier: 'retired-model', model: 'opus', warnings: 1 },
  ])('puts the session back on its earlier $earlier model after a resume', async ({ earlier, model, warnings }) => {
    const events: AgentNormalizedEvent[] = []
    const handle = await new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: {
        entry: () => fileURLToPath(new URL('./__fixtures__/resumableAcpAgent.mjs', import.meta.url)),
      },
    }).start({
      session: {
        ...sessionWithRef('d2c6edee-10be-460b-a636-083f68dcde6f'),
        config: { configOptions: [{ id: 'model', currentValue: earlier }] },
      },
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
          events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
      },
      onClosed: () => {},
    })

    try {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'session_metadata',
          configOptions: [expect.objectContaining({ id: 'model', currentValue: model })],
        }),
      )
      expect(events.filter((event) => event.type === 'diagnostic' && event.level === 'warning')).toHaveLength(warnings)
    } finally {
      await handle.stop()
    }
  })

  // Warned only when a turn has run. Before one, Claude Code has stored nothing, so a restart (an MCP
  // change in the session panel, say) lands here with nothing to lose.
  it.each([
    { history: true, warnings: 1 },
    { history: false, warnings: 0 },
  ])(
    'starts a fresh provider session when a resuming agent refuses the stored one (turns ran: $history)',
    async ({ history, warnings }) => {
      const events: AgentNormalizedEvent[] = []
      const handle = await new AcpDriver({
        id: 'stub',
        profileId: 'stub',
        label: 'Stub',
        spawn: {
          entry: () => fileURLToPath(new URL('./__fixtures__/resumableAcpAgent.mjs', import.meta.url)),
        },
      }).start({
        session: sessionWithRef('unresumable-session-id'),
        cwd: process.cwd(),
        env: {},
        mcpServers: [],
        noProviderExecutionHistory: !history,
        onEvent: (event) => {
          if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
            events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
        },
        onClosed: () => {},
      })

      try {
        // Resume answers invalid params rather than resource-not-found, and it is the same dead reference.
        expect(handle.providerSessionRef).toBe('fresh-session-id')
        expect(events.filter((event) => event.type === 'diagnostic' && event.level === 'warning')).toHaveLength(
          warnings,
        )
      } finally {
        await handle.stop()
      }
    },
  )

  // A contributed harness has no system prompt acorn can reach, so a custom agent's instructions go in
  // front of the first prompt of each provider session the driver creates, and nowhere else.
  describe('a custom agent’s instructions on a harness with no system prompt', () => {
    const customAgent = { id: 'a1', name: 'Bug reviewer', instructions: 'Review for correctness only.' }
    const echoes = async (session: AgentSession, turns: number): Promise<string[]> => {
      const events: AgentNormalizedEvent[] = []
      const handle = await new AcpDriver({
        id: 'stub',
        profileId: 'stub',
        label: 'Stub',
        spawn: { entry: () => fileURLToPath(new URL('./__fixtures__/echoingAcpAgent.mjs', import.meta.url)) },
      }).start({
        session,
        cwd: process.cwd(),
        env: {},
        mcpServers: [],
        noProviderExecutionHistory: false,
        onEvent: (event) => {
          if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
            events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
        },
        onClosed: () => {},
      })
      try {
        for (let turn = 0; turn < turns; turn++) {
          await handle.sendTurn({ turn: {} as never, input: [{ type: 'text', text: `go ${turn}` }], attachments: {} })
        }
      } finally {
        await handle.stop()
      }
      return events.flatMap((event) => (event.type === 'assistant_message' ? [event.text] : []))
    }

    it('sends them once, ahead of the first prompt of a new session', async () => {
      const said = await echoes(
        { ...sessionWithRef(''), providerSessionRef: null, config: { customAgent, standingContext: 'Stored memory.' } },
        2,
      )
      expect(said).toEqual([
        'echo:<acorn-context source="context.agent.instructions" label="Bug reviewer instructions">\nReview for correctness only.\n</acorn-context>\n\n<acorn-context source="context.memory" label="Memory at session start">\nStored memory.\n</acorn-context>',
        'echo:go 1',
      ])
    })

    it('does not send them again to a session it picks back up', async () => {
      const said = await echoes(
        { ...sessionWithRef('kept-session'), config: { customAgent, standingContext: 'Stored memory.' } },
        1,
      )
      expect(said).toEqual(['echo:go 0'])
    })
  })

  // Every agent built on the ACP SDK reports a thrown error as `Internal error`, with its own words in
  // `data.details`. The transcript shows those words, or the reader learns nothing about the failure.
  it('shows the agent’s own reason when a turn fails with an internal error', async () => {
    const events: AgentNormalizedEvent[] = []
    const handle = await new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: { entry: () => fileURLToPath(new URL('./__fixtures__/failingAcpAgent.mjs', import.meta.url)) },
    }).start({
      session: { ...sessionWithRef(''), providerSessionRef: null },
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
          events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
      },
      onClosed: () => {},
    })
    try {
      await expect(
        handle.sendTurn({ turn: {} as never, input: [{ type: 'text', text: 'go' }], attachments: {} }),
      ).rejects.toThrow('Internal error')
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'error', code: 'stub_turn_failed', message: 'No model selected.' }),
      )
    } finally {
      await handle.stop()
    }
  })

  // ACP spells an environment as an ordered list of pairs, so a server naming the same variable twice
  // is a protocol error the agent reports rather than a silent last-wins.
  it('hands acorn\u2019s own tool server to the agent as ordered environment pairs', () => {
    expect(
      acpMcpServers([
        {
          transport: 'stdio',
          name: 'acorn-dev',
          command: '/opt/acorn/node',
          args: ['/opt/acorn/mcp.js'],
          env: { ACORN_MCP_NAME: 'acorn-dev', ACORN_API_TOKEN: 'signed' },
        },
      ]).servers,
    ).toEqual([
      {
        name: 'acorn-dev',
        command: '/opt/acorn/node',
        args: ['/opt/acorn/mcp.js'],
        env: [
          { name: 'ACORN_MCP_NAME', value: 'acorn-dev' },
          { name: 'ACORN_API_TOKEN', value: 'signed' },
        ],
      },
    ])
    expect(acpMcpServers([])).toEqual({ servers: [], unsupported: [] })
  })

  // A user's HTTP server reaches only an agent that said at initialize it takes one. The rest are named,
  // so the session can say which servers it is running without.
  it('declares an HTTP server only to an agent that takes HTTP', () => {
    const http = [
      {
        transport: 'http' as const,
        name: 'docs',
        url: 'https://docs.example/mcp',
        headers: { Authorization: 'Bearer t' },
      },
    ]
    expect(acpMcpServers(http, { http: true })).toEqual({
      servers: [
        {
          type: 'http',
          name: 'docs',
          url: 'https://docs.example/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer t' }],
        },
      ],
      unsupported: [],
    })
    expect(acpMcpServers(http, {})).toEqual({ servers: [], unsupported: ['docs'] })
  })

  it('derives capabilities from the protocol baseline plus the declared quirks', () => {
    expect(harnessCapabilities(undefined)).not.toContain('resume')
    expect(harnessCapabilities(undefined)).not.toContain('compact')
    expect(harnessCapabilities({ sessionPersistence: true })).toContain('resume')
    expect(harnessCapabilities({ manualCompaction: true })).toContain('compact')
    // The baseline is what the protocol defines and the shared normalizer maps, so it holds for every
    // ACP harness whether or not that harness declares anything.
    expect(harnessCapabilities(undefined)).toContain('permissions')
  })
})

// The parked-request path, driven without a child process. `clientFor` is everything the agent calls
// back into, and both kinds of question park in the same map and leave it by different doors.
describe('the generic ACP driver parks a question until somebody answers it', () => {
  const elicitation = {
    mode: 'form' as const,
    sessionId: 'acp-session',
    message: 'Which one?',
    requestedSchema: {
      type: 'object' as const,
      properties: { pick: { type: 'string', enum: ['first', 'second'] } },
    },
  }

  const parked = () => {
    const events: AgentDriverEvent[] = []
    const pending = new Map<string, PendingRequest>()
    const options = {
      onEvent: async (event: AgentDriverEvent) => {
        events.push(event)
      },
    }
    return { events, pending, client: clientFor(options as AgentDriverStartOptions, 'Stub', pending, () => false) }
  }

  it('asks the session, then answers the agent with the value behind the label', async () => {
    const { events, pending, client } = parked()
    const response = client.unstable_createElicitation!(elicitation)
    const [requestId] = [...pending.keys()]
    pending.get(requestId)!.resolve({ answers: { pick: 'second' } })
    expect(await response).toEqual({ action: 'accept', content: { pick: 'second' } })
    expect(events[0]).toMatchObject({
      type: 'input_request',
      request: { type: 'request', kind: 'question', requestId, title: 'Which one?' },
    })
  })

  it('cancels a question the turn left behind rather than answering it empty', async () => {
    const { pending, client } = parked()
    const response = client.unstable_createElicitation!(elicitation)
    for (const request of pending.values()) request.drain()
    expect(await response).toEqual({ action: 'cancel' })
  })

  it('still answers a permission in the permission protocol', async () => {
    const { pending, client } = parked()
    const response = client.requestPermission({
      sessionId: 'acp-session',
      toolCall: { toolCallId: 'tool-1', title: 'Run the tests' },
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    })
    const [requestId] = [...pending.keys()]
    pending.get(requestId)!.resolve({ optionId: 'allow' })
    expect(await response).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  // DeepSeek's shape: the request names only the call, and the command arrived on the call's update.
  it('reads a permission subject from the tool call the agent announced before asking', async () => {
    const { events, pending, client } = parked()
    await client.sessionUpdate({
      sessionId: 'acp-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        title: 'bash',
        kind: 'other',
        rawInput: { command: 'ls -la' },
      },
    })
    const response = client.requestPermission({
      sessionId: 'acp-session',
      toolCall: { toolCallId: 'call_1' },
      options: [{ optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }],
    })
    const asked = events.at(-1) as unknown as AgentDriverPermissionRequest
    expect(asked).toMatchObject({
      type: 'permission_request',
      request: { type: 'request', kind: 'permission', requestId: [...pending.keys()][0] },
      subject: { toolCallId: 'call_1', kind: 'other', command: 'ls -la', paths: [] },
    })
    expect(asked.open()).toBe(true)
    asked.respond({ optionId: 'reject-once' })
    expect(asked.open()).toBe(false)
    expect(() => asked.respond({ optionId: 'reject-once' })).toThrow('no longer pending')
    expect(await response).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
  })
})

// The failure this prevents is a session nobody can use: the ACP request is never answered, so the
// agent's own promise never settles, and the durable row sits in "Needs you" with nothing behind it.
describe('a question the agent stopped waiting for is released with the turn', () => {
  it('answers it and tells the session, rather than leaving it parked', async () => {
    const events: AgentNormalizedEvent[] = []
    const handle = await new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: {
        entry: () => fileURLToPath(new URL('./__fixtures__/inquisitiveAcpAgent.mjs', import.meta.url)),
      },
    }).start({
      session: sessionWithRef(''),
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        if (event.type !== 'generated_artifact' && event.type !== 'steer_taken' && event.type !== 'provider_activity')
          events.push(event.type === 'permission_request' || event.type === 'input_request' ? event.request : event)
      },
      onClosed: () => {},
    })

    try {
      await handle.sendTurn({ turn: {} as never, input: [{ type: 'text', text: 'go' }], attachments: {} })
      const asked = events.filter((event) => event.type === 'request')
      expect(asked).toHaveLength(1)
      expect(events).toContainEqual({
        type: 'request_resolved',
        requestId: asked[0].type === 'request' ? asked[0].requestId : '',
        resolution: { cancelled: true },
      })
      // And the session can take another turn.
      expect(handle.ready).toBe(true)
    } finally {
      await handle.stop()
    }
  })
})

// A session under the read block can't open the attachment store, so whatever the agent takes inline
// has to arrive with the turn.
describe('the generic ACP driver sends attachments inline when the agent takes them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-prompt-'))
  const stored = (id: string, filename: string, mediaType: string, body: string | Buffer) => {
    const localPath = join(dir, id)
    writeFileSync(localPath, body)
    return { id, filename, mediaType, byteSize: Buffer.byteLength(body), localPath }
  }
  const attachments = {
    png: stored('png', 'shot.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    txt: stored('txt', 'notes.txt', 'text/plain', 'hello'),
    pdf: stored('pdf', 'spec.pdf', 'application/pdf', '%PDF-1.7'),
  }
  const input = ['png', 'txt', 'pdf'].map((attachmentId) => ({ type: 'attachment' as const, attachmentId }))

  it('inlines images and text, and links what it has no inline block for', async () => {
    expect(await acpPrompt(input, attachments, { image: true, embeddedContext: true })).toEqual([
      { type: 'image', data: 'iVBORw==', mimeType: 'image/png' },
      {
        type: 'resource',
        resource: { uri: pathToFileURL(attachments.txt.localPath).href, mimeType: 'text/plain', text: 'hello' },
      },
      {
        type: 'resource_link',
        uri: pathToFileURL(attachments.pdf.localPath).href,
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        size: 8,
      },
    ])
  })

  it('links every attachment for an agent that declared neither', async () => {
    expect((await acpPrompt(input, attachments)).map((block) => block.type)).toEqual([
      'resource_link',
      'resource_link',
      'resource_link',
    ])
  })
})

// claude-agent-acp's hand-off, as docs/testing/claude-steering-spike-2026-10-13.md records it, played by
// a fixture: the running prompt settles when the agent takes the steered one, and the steered one ends
// the turn.
describe('steering through an adapter that queues prompts', () => {
  const queueing = (promptQueueing: boolean) =>
    new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: { entry: () => fileURLToPath(new URL('./__fixtures__/queueingAcpAgent.mjs', import.meta.url)) },
      promptQueueing,
    })
  const start = async (driver: AcpDriver) => {
    const events: AgentDriverEvent[] = []
    const handle = await driver.start({
      session: { ...sessionWithRef(''), providerSessionRef: null },
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        events.push(event)
      },
      onClosed: () => {},
    })
    return { events, handle }
  }
  const text = (value: string) => [{ type: 'text' as const, text: value }]
  const steered = {
    turn: { id: 'steer-1' } as never,
    input: text('change course'),
    attachments: {},
    activeTurnId: 'turn-1',
  }
  const transcript = (events: AgentDriverEvent[]) =>
    events.flatMap((event) =>
      event.type === 'assistant_message'
        ? [event.text]
        : event.type === 'steer_taken'
          ? [`steer_taken:${event.turnId}`]
          : event.type === 'turn_completed'
            ? ['turn_completed']
            : [],
    )

  it('advertises steering only for an adapter that queues prompts', async () => {
    expect((await queueing(true).probe()).capabilities).toContain('steering')
    expect((await queueing(false).probe()).capabilities).not.toContain('steering')
    const { handle } = await start(queueing(false))
    try {
      expect(handle.steer).toBeUndefined()
    } finally {
      await handle.stop()
    }
  })

  it('takes a steered prompt into the running turn and ends the turn with it', async () => {
    const { events, handle } = await start(queueing(true))
    try {
      const running = handle.sendTurn({ turn: { id: 'turn-1' } as never, input: text('hold'), attachments: {} })
      await vi.waitFor(() => expect(transcript(events)).toEqual(['working:hold']))
      await expect(handle.steer!(steered)).resolves.toBe('taken')
      await running
      expect(transcript(events)).toEqual([
        'working:hold',
        'steer_taken:steer-1',
        'took:change course',
        'turn_completed',
      ])
    } finally {
      await handle.stop()
    }
  })

  it('misses once the turn has ended', async () => {
    const { events, handle } = await start(queueing(true))
    try {
      await handle.sendTurn({ turn: { id: 'turn-1' } as never, input: text('quick'), attachments: {} })
      await expect(handle.steer!(steered)).resolves.toBe('missed')
      expect(transcript(events)).toEqual(['working:quick', 'turn_completed'])
    } finally {
      await handle.stop()
    }
  })
})

// Claude Code starts work of its own after a turn ends, when a background command finishes. Its
// `running` and `idle` are the only sign of that work, so the driver passes them on outside a prompt.
describe('work the agent starts itself after a turn', () => {
  it('reports it busy and then idle, and a cancel reaches it', async () => {
    const events: AgentDriverEvent[] = []
    const handle = await new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: { entry: () => fileURLToPath(new URL('./__fixtures__/selfWakingAcpAgent.mjs', import.meta.url)) },
    }).start({
      session: sessionWithRef(''),
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        events.push(event)
      },
      onClosed: () => {},
    })
    const seen = () =>
      events.flatMap((event) =>
        event.type === 'provider_activity'
          ? [`busy:${event.busy}:${event.acornTurnId}`]
          : event.type === 'assistant_message' || event.type === 'turn_completed'
            ? [event.type === 'turn_completed' ? 'turn_completed' : event.text]
            : [],
      )

    try {
      await handle.sendTurn({ turn: { id: 'turn-1' } as never, input: [{ type: 'text', text: 'go' }], attachments: {} })
      await vi.waitFor(() => expect(seen()).toContain('woke'))
      await handle.cancel()
      await vi.waitFor(() => expect(seen()).toContain('busy:false:null'))
      // The prompt's own running and idle say nothing: its turn already covers them. Busy follows the
      // turn's end, though the agent's first words may land before it.
      const said = seen()
      expect(said.filter((entry) => entry.startsWith('busy'))).toEqual(['busy:true:null', 'busy:false:null'])
      expect(said.indexOf('busy:true:null')).toBeGreaterThan(said.indexOf('turn_completed'))
    } finally {
      await handle.stop()
    }
  })

  it('ends a prompt the agent folded into that work once it goes idle without answering', async () => {
    const events: AgentDriverEvent[] = []
    const handle = await new AcpDriver({
      id: 'stub',
      profileId: 'stub',
      label: 'Stub',
      spawn: { entry: () => fileURLToPath(new URL('./__fixtures__/selfWakingAcpAgent.mjs', import.meta.url)) },
    }).start({
      session: sessionWithRef(''),
      cwd: process.cwd(),
      env: {},
      mcpServers: [],
      noProviderExecutionHistory: false,
      onEvent: (event) => {
        events.push(event)
      },
      onClosed: () => {},
    })
    const ends = () => events.filter((event) => event.type === 'turn_completed')

    try {
      await handle.sendTurn({ turn: { id: 'turn-1' } as never, input: [{ type: 'text', text: 'go' }], attachments: {} })
      await vi.waitFor(() =>
        expect(events).toContainEqual(expect.objectContaining({ type: 'provider_activity', busy: true })),
      )
      await handle.sendTurn({
        turn: { id: 'turn-2' } as never,
        input: [{ type: 'text', text: 'again' }],
        attachments: {},
      })
      expect(ends()).toEqual([
        { type: 'turn_completed', stopReason: 'end_turn' },
        { type: 'turn_completed', stopReason: 'end_turn' },
      ])
      // The idle is passed on once the turn has ended, so the session reads ready.
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'provider_activity', busy: false }))
    } finally {
      await handle.stop()
    }
  })
})
