import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, expect, it, vi } from 'vitest'
import { AGENT_SESSION_KEY, AGENT_SESSION_POINT } from '@acorn/protocol/extensionPoints.ts'
import { extensionPointRegistry, extensionRegistry, type ExtensionContribution } from '@acorn/plugin-api/testkit/client'
import type { AgentSession } from '../../contract/wire.ts'

// What the center's queries and store answer. Empty until a test fills them.
const data = vi.hoisted(() => ({
  projectId: undefined as string | undefined,
  tasks: [] as unknown[],
  workspaces: [] as unknown[],
  sessions: [] as unknown[],
  // A reactive roster, for a case that changes it after the center draws.
  live: undefined as (() => unknown[]) | undefined,
  // The sessions whose rows drew their state, in order.
  drawn: [] as string[],
}))

vi.mock('@solidjs/router', () => ({ useNavigate: () => () => {}, useParams: () => ({ projectId: data.projectId }) }))
vi.mock('@tanstack/solid-query', () => ({
  createQuery: (options: () => { queryKey: readonly unknown[] }) => ({
    data: options().queryKey[0] === 'workspaces' ? data.workspaces : data.tasks,
  }),
}))
vi.mock('../sessions/managedClient', () => ({
  managedAgentApi: {
    providers: async () => [],
    sessions: async () => ({ sessions: [] }),
    search: async () => [],
    backgroundCommands: async () => [],
  },
}))
vi.mock('../sessions/managedStore', () => ({
  managedAgentStore: {
    captureRead: () => ({ nodeId: null, check: () => {}, current: () => true }),
    sessions: () => data.live?.() ?? data.sessions,
    upsertSessions: () => {},
    activate: () => () => {},
  },
}))
vi.mock('../sessions/taskBackgroundCommands', () => ({
  restsWithBackgroundWork: (session: { id: string }) => {
    data.drawn.push(session.id)
    return false
  },
}))
vi.mock('@acorn/plugin-api/client', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createFleetQuery: () => [() => ({ rows: [], unavailable: [] })],
}))

const { default: AgentCenter } = await import('./AgentCenter')

const registrations: { dispose(): void }[] = []
afterEach(() => {
  registrations.splice(0).forEach((handle) => handle.dispose())
  Object.assign(data, { projectId: undefined, tasks: [], workspaces: [], sessions: [], live: undefined, drawn: [] })
})

it('opens the center before any provider or session data is available', () => {
  const host = document.createElement('div')
  let dispose: (() => void) | undefined
  try {
    expect(() => {
      dispose = render(() => <AgentCenter />, host)
    }).not.toThrow()
    expect(host.textContent).toContain('Agent Center')
  } finally {
    dispose?.()
  }
})

it('asks about its rows and draws a mark after the marked session’s title', async () => {
  const asked: unknown[][] = []
  registrations.push(
    extensionPointRegistry.register({
      id: AGENT_SESSION_POINT,
      ownerId: 'agents',
      label: 'Agent session',
      kind: 'annotation',
      key: [...AGENT_SESSION_KEY],
      max: 2,
      acceptedMarks: 256,
      acceptsDetail: true,
    }),
    extensionRegistry.register({
      id: 'session-health',
      pluginId: 'health',
      point: AGENT_SESSION_POINT,
      label: 'Session health',
      order: 10,
      carrier: 'items',
      marks: async (keys: unknown[]) => {
        asked.push(keys)
        return [{ key: { session: 's1' }, severity: 'danger', text: 'Struggling' }]
      },
    } as unknown as ExtensionContribution),
  )
  const session = (id: string, title: string) =>
    ({
      id,
      taskId: 't1',
      title,
      providerId: 'codex',
      kind: 'interactive',
      runtimeState: 'ready',
      attention: 'none',
      archivedAt: null,
      updatedAt: 1,
      config: {},
    }) as unknown as AgentSession
  Object.assign(data, {
    projectId: 'p1',
    workspaces: [{ id: 'w1', projects: [{ id: 'p1' }] }],
    tasks: [{ id: 't1', projectId: 'p1', title: 'A task' }],
    sessions: [session('s2', 'Plain'), session('s1', 'Marked')],
  })
  const host = document.createElement('div')
  const dispose = render(() => <AgentCenter />, host)
  try {
    await vi.waitFor(() => expect(host.querySelector('.annotation-inline')).not.toBeNull())
    expect(asked).toEqual([[{ session: 's1' }, { session: 's2' }]])
    const row = host.querySelector('.annotation-inline')!.closest('.ui-row')!
    expect(row.textContent).toContain('Marked')
    expect(host.querySelector('.annotation-inline')!.textContent).toBe('Struggling')
    expect(host.querySelectorAll('.annotation-inline')).toHaveLength(1)
  } finally {
    dispose()
  }
})

it('redraws only the row whose session changed', () => {
  const session = (id: string) =>
    ({
      id,
      taskId: 't1',
      title: id,
      providerId: 'codex',
      kind: 'interactive',
      runtimeState: 'ready',
      attention: 'none',
      archivedAt: null,
      updatedAt: 1,
      config: {},
    }) as unknown as AgentSession
  const [sessions, setSessions] = createSignal([session('s1'), session('s2'), session('s3')])
  Object.assign(data, {
    projectId: 'p1',
    workspaces: [{ id: 'w1', projects: [{ id: 'p1' }] }],
    tasks: [{ id: 't1', projectId: 'p1', title: 'A task' }],
    live: sessions,
  })
  const host = document.createElement('div')
  const dispose = render(() => <AgentCenter />, host)
  try {
    expect(new Set(data.drawn)).toEqual(new Set(['s1', 's2', 's3']))
    data.drawn.length = 0
    setSessions(([first, second, third]) => [first, { ...second, runtimeState: 'working' } as AgentSession, third])
    expect(new Set(data.drawn)).toEqual(new Set(['s2']))
  } finally {
    dispose()
  }
})
