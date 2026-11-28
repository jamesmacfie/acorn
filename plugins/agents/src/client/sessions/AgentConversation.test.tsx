import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSession, AgentSessionSnapshot } from '../../contract/wire.ts'

// Where the scroller sits in the DOM. Two rules in client-core's shell.css name `.ui-timeline-scroll`
// as a *direct child* of `.layout-region-detail`, so the conversation has to reach the region as a
// fragment. A box around any of it breaks the pane's scroll, and no other test or tsc notices.

vi.mock('@tanstack/solid-query', () => ({
  createQuery: () => ({
    data: [
      { id: 't1', title: 'Parent task' },
      { id: 't2', title: 'Child task' },
    ],
  }),
  useQueryClient: () => ({ setQueryData: () => {} }),
}))
vi.mock('@solidjs/router', () => ({ useNavigate: () => () => {} }))

// The composer walks a worktree and the queue reads a concurrency route; neither is what this asks
// about, and both would need a node.
vi.mock('../composer/AgentComposer', () => ({ default: () => <textarea aria-label="Prompt" /> }))
vi.mock('../composer/QueuedAgentTurns', () => ({ default: () => null }))
vi.mock('./AgentEventCard', () => ({
  default: (props: { item: { event: { text?: string } } }) => <div>{props.item.event.text}</div>,
}))

const SESSION = 's1'
const session = {
  id: SESSION,
  taskId: 't1',
  title: 'A session',
  providerId: 'claude',
  config: {},
  controller: 'acorn',
  runtimeState: 'ready',
  attention: 'none',
  subagents: [],
  createdAt: 1,
  updatedAt: 1,
  lastEventSeq: 0,
  lastReadSeq: 0,
  archivedAt: null,
} as unknown as AgentSession

// One event, because an empty session draws an EmptyState and no timeline at all.
const snapshot = {
  session,
  turns: [],
  events: [
    {
      id: 'e1',
      sessionId: SESSION,
      turnId: null,
      seq: 1,
      schemaVersion: 1,
      event: { type: 'assistant_message', text: 'hello', messageId: 'm1' },
      searchText: null,
      createdAt: 1,
    },
  ],
  requests: [],
} as unknown as AgentSessionSnapshot

let listedSessions: AgentSession[] = [session]
let listedDelegations: unknown[] = []
const snapshotsById: Record<string, AgentSessionSnapshot> = { [SESSION]: snapshot }
vi.mock('./managedClient', () => ({
  managedAgentApi: {
    snapshot: async (id: string) => snapshotsById[id],
    sessions: async () => ({ sessions: listedSessions, delegations: listedDelegations, nextCursor: null }),
  },
}))
vi.mock('./wsChannel', () => ({ wsOnAgentFrame: () => () => {} }))

const { default: AgentConversation } = await import('./AgentConversation')
const { managedAgentStore } = await import('./managedStore')

class TestResizeObserver {
  observe() {}
  disconnect() {}
}

const hosts: Array<() => void> = []
afterEach(() => {
  for (const teardown of hosts.splice(0).reverse()) teardown()
  managedAgentStore.clear()
  listedSessions = [session]
  listedDelegations = []
  snapshotsById[SESSION] = snapshot
  for (const id of Object.keys(snapshotsById)) if (id !== SESSION) delete snapshotsById[id]
})

const draw = () => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = TestResizeObserver
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <AgentConversation sessionId={SESSION} viewKeyPrefix="test" />, host)
  hosts.push(() => {
    dispose()
    host.remove()
  })
  return host
}

describe('the conversation in a pane region', () => {
  it('puts the timeline scroller directly in the region it was mounted in', async () => {
    managedAgentStore.upsertSession(session)
    const host = draw()
    await managedAgentStore.loadSnapshot(SESSION)
    await Promise.resolve()

    const scroller = host.querySelector('.ui-timeline-scroll')
    expect(scroller).not.toBeNull()
    expect(scroller?.parentElement).toBe(host)
  })

  it('keeps the composer node, focus, draft and selection while a child changes', async () => {
    const child = {
      ...session,
      id: 'child',
      taskId: 't2',
      title: 'Child',
      kind: 'delegated' as const,
      runtimeState: 'working' as const,
    }
    listedSessions = [session, child]
    listedDelegations = [
      { sessionId: child.id, depth: 1, isolation: 'shared', owner: { kind: 'managed', parentSessionId: SESSION } },
    ]
    managedAgentStore.upsertSession(session)
    const host = draw()
    await managedAgentStore.loadSnapshot(SESSION)
    await managedAgentStore.loadAll()
    const composer = host.querySelector('textarea[aria-label="Prompt"]') as HTMLTextAreaElement
    composer.value = 'Keep this draft'
    composer.focus()
    composer.setSelectionRange(5, 9)

    managedAgentStore.upsertSession({ ...child, runtimeState: 'waiting', attention: 'permission' })
    await Promise.resolve()
    expect(host.textContent).toContain('Child')
    expect(host.querySelector('textarea[aria-label="Prompt"]')).toBe(composer)
    expect(document.activeElement).toBe(composer)
    expect(composer.value).toBe('Keep this draft')
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([5, 9])
  })

  it('shows the selected session without remounting the task pane', async () => {
    const other = { ...session, id: 's2', title: 'Another session' }
    snapshotsById[other.id] = {
      ...snapshot,
      session: other,
      events: [
        {
          ...snapshot.events[0],
          id: 'e2',
          sessionId: other.id,
          event: { type: 'assistant_message', text: 'second conversation', messageId: 'm2' },
        },
      ],
    }
    listedSessions = [session, other]
    managedAgentStore.upsertSession(session)
    managedAgentStore.upsertSession(other)
    const [selected, setSelected] = createSignal(SESSION)
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = TestResizeObserver
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <AgentConversation sessionId={selected()} viewKeyPrefix="test" />, host)
    hosts.push(() => {
      dispose()
      host.remove()
    })

    await managedAgentStore.loadSnapshot(SESSION)
    expect(host.textContent).toContain('hello')
    setSelected(other.id)
    await vi.waitFor(() => expect(host.textContent).toContain('second conversation'))
    expect(host.textContent).not.toContain('hello')
    setSelected(SESSION)
    await vi.waitFor(() => expect(host.textContent).toContain('hello'))
    expect(host.textContent).not.toContain('second conversation')
  })

  it('comes back to a long session on its newest page, with the same hidden count', async () => {
    const long = { ...session, id: 'long', title: 'Long session' }
    snapshotsById[long.id] = {
      ...snapshot,
      session: long,
      events: Array.from({ length: 250 }, (_, index) => ({
        ...snapshot.events[0],
        id: `long-${index + 1}`,
        sessionId: long.id,
        seq: index + 1,
        event: { type: 'assistant_message', text: `long ${index + 1}`, messageId: `long-m${index + 1}` },
      })),
    } as AgentSessionSnapshot
    listedSessions = [session, long]
    managedAgentStore.upsertSession(session)
    managedAgentStore.upsertSession(long)
    const [selected, setSelected] = createSignal(long.id)
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = TestResizeObserver
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <AgentConversation sessionId={selected()} viewKeyPrefix="test" />, host)
    hosts.push(() => {
      dispose()
      host.remove()
    })
    const page = () => {
      const rows = host.querySelectorAll('.ui-timeline-turn')
      const earlier = [...host.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Show'))
      return { rows: rows.length, first: rows[0]?.textContent, earlier: earlier?.textContent }
    }

    await managedAgentStore.loadSnapshot(long.id)
    // The page grows to its full size over the frames after the opening one.
    const first = { rows: 200, first: 'long 51', earlier: 'Show earlier (50)' }
    await vi.waitFor(() => expect(page()).toEqual(first))
    setSelected(SESSION)
    await vi.waitFor(() => expect(host.textContent).toContain('hello'))
    setSelected(long.id)
    await vi.waitFor(() => expect(page()).toEqual(first))
  })

  it('changes conversations when a workflow pane selects another step', async () => {
    const first = { ...session, config: { workflowStepId: 'step-1' } }
    const second = { ...session, id: 's2', config: { workflowStepId: 'step-2' } }
    snapshotsById[SESSION] = { ...snapshot, session: first }
    snapshotsById[second.id] = {
      ...snapshot,
      session: second,
      events: [
        {
          ...snapshot.events[0],
          id: 'e2',
          sessionId: second.id,
          event: { type: 'assistant_message', text: 'step two', messageId: 'm2' },
        },
      ],
    }
    managedAgentStore.upsertSession(first)
    managedAgentStore.upsertSession(second)
    const [step, setStep] = createSignal('step-1')
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = TestResizeObserver
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <AgentConversation workflowStepId={step()} viewKeyPrefix="workflow" />, host)
    hosts.push(() => {
      dispose()
      host.remove()
    })

    await vi.waitFor(() => expect(host.textContent).toContain('hello'))
    setStep('step-2')
    await vi.waitFor(() => expect(host.textContent).toContain('step two'))
    expect(host.textContent).not.toContain('hello')
  })
})

// A sent message shows as a pending card at once, and its own message card replaces it, never both.
describe('a message sent to an idle agent', () => {
  it('draws a pending card that its message card replaces, with no second copy', async () => {
    const { addPendingTurn, settlePendingTurn } = await import('../composer/pendingTurns')
    const { composerDraftKey } = await import('../composer/composerDraftStorage')
    managedAgentStore.upsertSession(session)
    const host = draw()
    await managedAgentStore.loadSnapshot(SESSION)
    const key = addPendingTurn({
      draftKey: composerDraftKey(null, SESSION),
      text: 'ask the agent',
      attachments: [],
      queued: false,
      baselineSeq: 1,
    })
    await Promise.resolve()
    const copies = () => host.textContent?.split('ask the agent').length - 1
    expect(host.textContent).toContain('Sending…')
    expect(copies()).toBe(1)

    // The Node answers with a queued turn, which the strip leaves to the transcript.
    const turn = { id: 'turn-1', sessionId: SESSION, status: 'queued', ordinal: 0, input: [] }
    settlePendingTurn(key, 'turn-1')
    managedAgentStore.upsertTurn(turn as never)
    await Promise.resolve()
    expect(host.textContent).toContain('Sending…')

    snapshotsById[SESSION] = {
      ...snapshot,
      session: { ...session, lastEventSeq: 2 },
      turns: [{ ...turn, status: 'active' }],
      events: [
        ...snapshot.events,
        {
          id: 'e2',
          sessionId: SESSION,
          turnId: 'turn-1',
          seq: 2,
          schemaVersion: 1,
          event: { type: 'user_message', text: 'ask the agent' },
          searchText: null,
          createdAt: 2,
        },
      ],
    } as unknown as AgentSessionSnapshot
    await managedAgentStore.loadSnapshot(SESSION)
    await Promise.resolve()
    expect(host.textContent).not.toContain('Sending…')
    expect(copies()).toBe(1)
  })
})
