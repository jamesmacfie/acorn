// The pane's read mark while its session streams, and which session it opens first.
//
// A `.tsx` for the reason ./managedStore.test.tsx gives: the mark is an effect, and only the `hosts`
// project runs Solid's browser build, where an effect runs at all.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEffect, createRoot, Suspense } from 'solid-js'
import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { withQueryClient } from './queryClient.helper'
import type {
  AgentEventRecord,
  AgentProviderDescriptor,
  AgentSession,
  AgentTurn,
  AgentWsFrame,
} from '../../contract/wire.ts'

// Every subscriber hears every frame, as on the real channel: the store and the providers query both listen.
const listeners = new Set<(frame: AgentWsFrame) => void>()
const deliver = (frame: AgentWsFrame) => listeners.forEach((listener) => listener(frame))
vi.mock('./wsChannel', () => ({
  wsOnAgentFrame: (cb: (frame: AgentWsFrame) => void) => {
    listeners.add(cb)
    return () => void listeners.delete(cb)
  },
}))

const session = {
  id: 's1',
  taskId: 't1',
  title: 's1',
  providerId: 'claude',
  config: {},
  createdAt: 1,
  updatedAt: 1,
  lastEventSeq: 4,
  lastReadSeq: 4,
  attention: 'none',
  controller: 'acorn',
  runtimeState: 'working',
  subagents: [],
  queuedTurns: 0,
  kind: 'interactive',
  archivedAt: null,
} as unknown as AgentSession

const sessions = vi.fn(async () => ({ sessions: [session], delegations: [], nextCursor: null }))
const patch = vi.fn(async (_id: string, body: { lastReadSeq: number }) => ({
  ...session,
  lastEventSeq: body.lastReadSeq,
  ...body,
}))
const enqueue = vi.fn(async (_id: string, _body: unknown) => ({}))
const snapshot = vi.fn(async () => ({ session, turns: [] as AgentTurn[], events: [], requests: [] }))
const providers = vi.fn(async (_force?: boolean): Promise<AgentProviderDescriptor[]> => [])
const btw = vi.fn(async (_id: string, _options?: Record<string, string>) => ({
  ...session,
  id: 'side',
  title: 'Side question: s1',
  runtimeState: 'starting',
  origin: { kind: 'btw', sourceSessionId: 's1' },
  createdAt: 2,
  updatedAt: 2,
}))
vi.mock('./managedClient', () => ({
  managedAgentApi: {
    btw: (id: string, options?: Record<string, string>) => btw(id, options),
    enqueue: (id: string, body: unknown) => enqueue(id, body),
    snapshot: () => snapshot(),
    events: async () => ({ events: [] }),
    providers: (force?: boolean) => providers(force),
    sessions: () => sessions(),
    patch: (id: string, body: { lastReadSeq: number }) => patch(id, body),
  },
}))

const copyText = vi.fn(async (_text: string) => true)
const toast = vi.fn()
let form: 'desktop' | 'narrow' | 'tui' = 'desktop'
vi.mock('@acorn/plugin-api/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  copyText: (text: string) => copyText(text),
}))
vi.mock('@acorn/plugin-api/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: (...args: unknown[]) => toast(...args),
  formFactor: () => form,
}))

// The custom agents never answer, so a case that turns queries on sees them as a cold cache too, and
// nothing reaches for a node.
vi.mock('../settings/customAgentsClient', () => ({
  customAgentsOptions: () => ({ queryKey: ['agents', 'custom-agents'], queryFn: () => new Promise(() => {}) }),
}))

const { managedAgentStore } = await import('./managedStore')
const { createAgentPaneModel, sessionIsBlank } = await import('./agentPaneModel')
const { agentTelemetry, claimAgentSelection } = await import('./agentTelemetry')
const { clearManagedSession, showSideSession } = await import('./managedSelection')
const { agentProvidersQueryKey } = await import('../providersClient')

const event = (seq: number): AgentEventRecord =>
  ({
    id: `e${seq}`,
    sessionId: 's1',
    turnId: 'turn',
    seq,
    schemaVersion: 1,
    searchText: null,
    createdAt: 100 + seq,
    event: { type: 'assistant_message', text: 'more' },
  }) as unknown as AgentEventRecord

afterEach(() => {
  clearManagedSession('t1')
  clearManagedSession('t2')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  enqueue.mockClear()
  snapshot.mockReset()
  snapshot.mockImplementation(async () => ({ session, turns: [], events: [], requests: [] }))
  managedAgentStore.clear()
  providers.mockReset()
  providers.mockImplementation(async () => [])
})

const claude = {
  id: 'claude',
  label: 'Claude',
  installed: true,
  capabilities: [],
  diagnostics: [],
} as unknown as AgentProviderDescriptor
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

it('marks read up to the newest event frame, which the row no longer carries', async () => {
  managedAgentStore.upsertSession(session)
  const dispose = createRoot((dispose) => {
    withQueryClient(() => createAgentPaneModel({ id: 't1' } as never, { shown: () => true }))
    return dispose
  })
  vi.useFakeTimers()
  for (let seq = 5; seq <= 9; seq++) deliver({ channel: 'agent:event', event: event(seq) })
  // The row stays as the node last sent it: rewriting it per event would wake every roster reader.
  expect(managedAgentStore.sessions()[0]).toBe(session)
  await vi.advanceTimersByTimeAsync(350)
  expect(patch).toHaveBeenCalledTimes(1)
  expect(patch).toHaveBeenCalledWith('s1', { lastReadSeq: 9 })
  dispose()
})

it('reads the harnesses again when the node says their sign-in changed', async () => {
  providers.mockClear()
  const { model, dispose } = createRoot((dispose) => ({
    model: withQueryClient(() => createAgentPaneModel({ id: 't1' } as never, { shown: () => true })),
    dispose,
  }))
  // A read still in flight would be joined rather than repeated, so the first one lands first.
  await vi.waitFor(() => expect(model.providersLoading()).toBe(false))
  expect(providers).toHaveBeenCalledTimes(1)
  deliver({ channel: 'agent:providers-changed' } as never)
  await vi.waitFor(() => expect(providers).toHaveBeenCalledTimes(2))
  dispose()
})

it('opens the session the list will select, so a first visit reads one snapshot', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', undefined)
  const end = vi.fn()
  const opening = vi.spyOn(agentTelemetry, 'startOperation').mockReturnValue({ traceId: 'trace', spanId: 'span', end })
  // `older` was started first and has been working since; `newer` was started later and left alone.
  const older = { ...session, id: 'older', createdAt: 1, updatedAt: 50 }
  const newer = { ...session, id: 'newer', createdAt: 10, updatedAt: 20 }
  // The node lists a task's sessions most recently updated first.
  sessions.mockResolvedValueOnce({ sessions: [older, newer], delegations: [], nextCursor: null })
  // The rows are already in the store, from the roster read at launch, before the task list answers.
  managedAgentStore.upsertSession(newer)
  managedAgentStore.upsertSession(older)
  const opened: (string | undefined)[] = []
  const { model, dispose } = createRoot((dispose) => {
    const model = withQueryClient(() => createAgentPaneModel({ id: 't1' } as never, { shown: () => false }))
    createEffect(() => {
      const id = model.selectedSessionId()
      opened.push(id)
      if (id) claimAgentSelection(id).ready()
    })
    return { model, dispose }
  })
  await model.sessionsLoaded
  await Promise.resolve()
  expect(opened).toEqual(['older'])
  // Restoring the already-mounted fallback must not leave a second span waiting for a remount.
  expect(opening).toHaveBeenCalledOnce()
  expect(end).toHaveBeenCalledExactlyOnceWith('ok', { outcome: 'ready' }, undefined)
  vi.advanceTimersByTime(30_000)
  expect(end).toHaveBeenCalledOnce()
  dispose()
})

it('archives without asking only when nothing would be lost', () => {
  const empty = { text: ' ', attachments: [], contexts: [] }
  const automatic = { type: 'context', source: 'context.task.automatic' } as never
  expect(sessionIsBlank({ turns: [] }, empty)).toBe(true)
  expect(sessionIsBlank({ turns: [] }, { ...empty, contexts: [automatic] })).toBe(true)
  expect(sessionIsBlank(undefined, empty)).toBe(false)
  expect(sessionIsBlank({ turns: [{}] as never }, empty)).toBe(false)
  expect(sessionIsBlank({ turns: [] }, { ...empty, text: 'hi' })).toBe(false)
  expect(sessionIsBlank({ turns: [] }, { ...empty, attachments: [{}] as never })).toBe(false)
  expect(
    sessionIsBlank({ turns: [] }, { ...empty, contexts: [{ type: 'context', source: 'context.task' }] as never }),
  ).toBe(false)
})

// The pane's list header only shows "Agents" and a count, but the model is built inside it, so any
// empty-cache read the model makes while it is built holds the header back (client-core panes.ts).
it('draws the list header while the providers are still being probed', async () => {
  providers.mockImplementation(() => new Promise(() => {}))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.createElement('div')
  function Header() {
    const model = createAgentPaneModel({ id: 't1' } as never, { shown: () => false })
    return (
      <p>{`Agents ${model.taskSessions().length}, ${model.choices().length} choices, loading ${model.providersLoading()}`}</p>
    )
  }
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <Suspense fallback={<p>waiting</p>}>
          <Header />
        </Suspense>
      </QueryClientProvider>
    ),
    host,
  )
  await settle()
  expect(host.textContent).toBe('Agents 1, 0 choices, loading true')
  dispose()
})

it('reads the providers from the cache on the next task, and refreshes them with a fresh probe', async () => {
  providers.mockImplementation(async () => [claude])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const modelFor = (taskId: string) => {
    let built!: ReturnType<typeof createAgentPaneModel>
    const dispose = render(
      () => (
        <QueryClientProvider client={client}>
          {(() => {
            built = createAgentPaneModel({ id: taskId } as never, { shown: () => true })
            return null
          })()}
        </QueryClientProvider>
      ),
      document.createElement('div'),
    )
    return { model: built, dispose }
  }

  const first = modelFor('t1')
  await settle()
  expect(first.model.choices().map((choice) => choice.provider.id)).toEqual(['claude'])
  first.dispose()

  const second = modelFor('t2')
  expect(second.model.providersLoading()).toBe(false)
  expect(second.model.choices().map((choice) => choice.provider.id)).toEqual(['claude'])
  expect(providers).toHaveBeenCalledTimes(1)
  expect(providers).toHaveBeenLastCalledWith(undefined)

  providers.mockImplementation(async () => [claude, { ...claude, id: 'codex', label: 'Codex' }])
  await second.model.refreshProviders()
  expect(providers).toHaveBeenLastCalledWith(true)
  expect(second.model.choices().map((choice) => choice.provider.id)).toEqual(['claude', 'codex'])
  second.dispose()
})

it("doesn't read the providers for a kept task whose pane isn't shown", async () => {
  providers.mockImplementation(async () => [claude])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        {(() => {
          createAgentPaneModel({ id: 't1' } as never, { shown: () => false })
          return null
        })()}
      </QueryClientProvider>
    ),
    document.createElement('div'),
  )
  await settle()
  expect(providers).not.toHaveBeenCalled()
  dispose()
})

it('retries a saved turn through fresh host admission without copying host policy fields', async () => {
  const turn: AgentTurn = {
    id: 'failed',
    sessionId: 's1',
    ordinal: 0,
    source: 'workflow',
    status: 'failed',
    providerTurnRef: null,
    stopReason: null,
    usage: null,
    error: null,
    attempt: 1,
    createdAt: 0,
    startedAt: 0,
    completedAt: 1,
    input: [{ type: 'text', text: 'Work' }],
    effectivePolicy: {
      attendance: 'autonomous',
      initialAttendance: 'autonomous',
      posture: 'autonomous',
      followUpOf: 'origin',
      continuationOf: 'origin',
      model: 'opus',
      effort: 'high',
    },
  }
  snapshot.mockResolvedValue({ session: { ...session, lastEventSeq: 0 }, turns: [turn], events: [], requests: [] })
  managedAgentStore.upsertSession(session)
  await managedAgentStore.loadSnapshot(session.id)
  const { model, dispose } = createRoot((dispose) => ({
    model: withQueryClient(() => createAgentPaneModel({ id: 't1' } as never, { shown: () => false })),
    dispose,
  }))
  model
    .sessionActions()
    .find((action) => action.id === 'retry')!
    .run()
  await settle()
  expect(enqueue).toHaveBeenCalledWith('s1', {
    input: turn.input,
    source: 'interactive',
    effectivePolicy: { model: 'opus', effort: 'high', retryOfTurnId: 'failed', includePartialHistory: true },
  })
  expect(model.error()).toBe('')
  dispose()
})

it('copies the clicked session’s ID and says so only once the clipboard took it', async () => {
  const { model, dispose } = createRoot((dispose) => ({
    model: withQueryClient(() => createAgentPaneModel({ id: 't1' } as never, { shown: () => false })),
    dispose,
  }))
  const other = { ...session, id: 'clicked-row' }
  model.sessionAction(other, 'copy-id')
  await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('Session ID copied', { tone: 'success' }), 15_000)
  expect(copyText).toHaveBeenCalledWith('clicked-row')
  expect(model.dialog()).toBeNull()

  copyText.mockResolvedValueOnce(false)
  model.sessionAction(other, 'copy-id')
  await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('Couldn’t copy session ID', { tone: 'danger' }))
  // The fallback shows the ID to select by hand, which is what a terminal without OSC 52 needs.
  expect(model.dialog()).toEqual({ kind: 'session-id', session: other })
  dispose()
})

describe('a side question', () => {
  // A harness that advertises a read-only permission mode, so the side session should start in it.
  const withModes = {
    ...claude,
    configOptions: [
      {
        id: 'mode',
        category: 'permission',
        label: 'Mode',
        currentValue: 'default',
        values: [
          { value: 'default', label: 'Default' },
          { value: 'plan', label: 'Plan', description: 'Read only, no edits' },
        ],
      },
    ],
  } as unknown as AgentProviderDescriptor
  const modelWithProviders = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(agentProvidersQueryKey, [withModes])
    let built!: ReturnType<typeof createAgentPaneModel>
    const dispose = render(
      () => (
        <QueryClientProvider client={client}>
          {(() => {
            built = createAgentPaneModel({ id: 't1' } as never, { shown: () => true })
            return null
          })()}
        </QueryClientProvider>
      ),
      document.createElement('div'),
    )
    return { model: built, dispose }
  }

  afterEach(() => {
    form = 'desktop'
    showSideSession('s1', undefined)
    btw.mockClear()
  })

  it('starts mid-turn in the read-only mode, opens beside the session, and closing leaves it listed', async () => {
    managedAgentStore.upsertSession(session)
    const { model, dispose } = modelWithProviders()
    await settle()
    expect(model.selected()?.runtimeState).toBe('working')
    const ask = model.sessionActions().find((action) => action.id === 'btw')!
    expect(ask).toMatchObject({ label: 'Ask a side question' })
    expect(ask.disabled).toBeFalsy()

    ask.run()
    await vi.waitFor(() => expect(model.sideSession()?.id).toBe('side'))
    expect(btw).toHaveBeenCalledWith('s1', { mode: 'plan' })
    expect(model.selectedSessionId()).toBe('s1')

    // The session's live options win over the provider's, which are often empty before a session starts.
    managedAgentStore.upsertSession({
      ...session,
      config: { configOptions: [{ ...withModes.configOptions[0], id: 'live-mode' }] },
    })
    model
      .sessionActions()
      .find((action) => action.id === 'btw')!
      .run()
    await vi.waitFor(() => expect(btw).toHaveBeenLastCalledWith('s1', { 'live-mode': 'plan' }))

    model.closeSideSession()
    expect(model.sideSession()).toBeUndefined()
    expect(model.taskSessions().map((item) => item.id)).toContain('side')
    dispose()
  })

  it('opens in place on a phone, where two conversations do not fit', async () => {
    form = 'narrow'
    managedAgentStore.upsertSession(session)
    const { model, dispose } = modelWithProviders()
    await settle()
    model
      .sessionActions()
      .find((action) => action.id === 'btw')!
      .run()
    await vi.waitFor(() => expect(model.selectedSessionId()).toBe('side'))
    expect(model.sideSession()).toBeUndefined()
    dispose()
  })
})

// A rename shows on the row before the node answers, and a refusal puts the old title back.
describe('renaming a session', () => {
  const renaming = () => {
    managedAgentStore.upsertSession(session)
    const { model, dispose } = createRoot((dispose) => ({
      model: withQueryClient(() => createAgentPaneModel({ id: 't1' } as never, { shown: () => false })),
      dispose,
    }))
    model.sessionAction(session, 'rename')
    model.setRenameText('Renamed')
    return { model, dispose }
  }
  const title = () => managedAgentStore.sessions().find((row) => row.id === 's1')?.title

  it('shows the new title at once and keeps the one the node answers', async () => {
    const renamed = { ...session, title: 'Renamed', updatedAt: 2 }
    let answer!: (value: AgentSession) => void
    patch.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)) as never)
    snapshot.mockImplementation(async () => ({ session: renamed, turns: [], events: [], requests: [] }))
    const { model, dispose } = renaming()

    const done = model.rename()
    expect(title()).toBe('Renamed')
    answer(renamed)
    await done
    expect(title()).toBe('Renamed')
    expect(model.error()).toBe('')
    dispose()
  })

  it("puts the old title back and shows the node's error when it refuses", async () => {
    patch.mockImplementationOnce(async () => {
      throw new Error('Session titles are at most 200 characters.')
    })
    const { model, dispose } = renaming()

    const done = model.rename()
    expect(title()).toBe('Renamed')
    await done
    expect(title()).toBe('s1')
    expect(model.error()).toBe('Session titles are at most 200 characters.')
    dispose()
  })
})
