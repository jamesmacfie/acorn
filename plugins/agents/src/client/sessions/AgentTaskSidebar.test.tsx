import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_SESSION_KEY, AGENT_SESSION_POINT } from '@acorn/protocol/extensionPoints.ts'
import { requestAnnotations } from '@acorn/plugin-api/ui/host'
import { extensionPointRegistry, extensionRegistry, type ExtensionContribution } from '@acorn/plugin-api/testkit/client'
import type { AgentSession, AgentSessionDelegation, AgentSubagent } from '../../contract/wire.ts'
import type { AgentPaneModel } from './agentPaneModel'
import { agentSessionRoster } from './sessionRoster'
import {
  clearManagedSession,
  clearManagedSubagent,
  openSideSession,
  selectManagedSession,
  selectedManagedSession,
  selectedManagedSubagent,
} from './managedSelection'
import AgentTaskSidebar from './AgentTaskSidebar'
import { managedAgentStore } from './managedStore'

// The instants the rows' tooltips formatted, so a case can tell which rows woke.
const formatted = vi.hoisted(() => [] as number[])
vi.mock('./eventTime', async (importOriginal) => {
  const real = await importOriginal<typeof import('./eventTime')>()
  return {
    eventTime: (at: number, locale?: string, timeZone?: string) => {
      formatted.push(at)
      return real.eventTime(at, locale, timeZone)
    },
  }
})

const taskId = 'task-sidebar'
const session = (id: string, over: Partial<AgentSession> = {}): AgentSession => ({
  id,
  taskId,
  providerId: 'codex',
  profileId: 'codex',
  kind: 'interactive',
  driverKind: 'codex-app-server',
  driverVersion: '1',
  providerSessionRef: null,
  controller: 'acorn',
  runtimeState: 'ready',
  attention: 'none',
  statusAuthority: 'protocol',
  title: id,
  model: null,
  config: {},
  parentSessionId: null,
  parentTurnId: null,
  subagents: [],
  queuedTurns: 0,
  lastEventSeq: 0,
  lastReadSeq: 0,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const nativeSubagent: AgentSubagent = {
  id: 'native',
  turnId: null,
  title: 'Provider child',
  status: 'running',
  startedAt: 1,
  updatedAt: 2,
}

let host: HTMLDivElement
let dispose: (() => void) | undefined

const mount = (sessions: AgentSession[], delegations: Record<string, AgentSessionDelegation>): void => {
  const model = {
    taskSessions: () => sessions,
    providers: () => [],
    sessionRoster: () => agentSessionRoster(sessions, delegations),
    selectedSessionId: () => selectedManagedSession(taskId),
    sessionsLoaded: Promise.resolve(sessions),
    sessionAction: vi.fn(),
  } as unknown as AgentPaneModel
  host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <AgentTaskSidebar task={{ id: taskId } as never} model={model} />, host)
}

const rowNamed = (title: string): HTMLElement => {
  const text = [...host.querySelectorAll('.ui-row-body')].find((item) => item.textContent?.includes(title))
  const row = text?.closest('.ui-row') as HTMLElement | null
  if (!row) throw new Error(`Missing row '${title}'.`)
  return row
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  dispose?.()
  host?.remove()
  clearManagedSubagent('root')
  clearManagedSubagent('terminal-child')
  clearManagedSession(taskId)
})

describe('the delegated session sidebar', () => {
  it('renders nested managed and terminal-owned children with state, attention, depth, and isolation', () => {
    const root = session('root', { title: 'Parent' })
    const managedChild = session('managed-child', {
      kind: 'delegated',
      title: 'Nested child',
      runtimeState: 'waiting',
      attention: 'permission',
      parentSessionId: root.id,
    })
    const terminalChild = session('terminal-child', { kind: 'delegated', title: 'Terminal child' })
    mount([managedChild, terminalChild, root], {
      'managed-child': {
        sessionId: managedChild.id,
        depth: 1,
        isolation: 'shared',
        owner: { kind: 'managed', parentSessionId: root.id },
      },
      'terminal-child': {
        sessionId: terminalChild.id,
        depth: 1,
        isolation: 'shared',
        owner: { kind: 'terminal', label: 'Claude terminal', profileId: 'claude-code' },
      },
    })

    expect(rowNamed('Nested child').dataset.depth).toBe('1')
    expect(rowNamed('Nested child').dataset.nested).toBe('')
    expect(rowNamed('Parent').dataset.nested).toBeUndefined()
    expect(rowNamed('Nested child').textContent).toContain('waiting')
    // The attention mark is an icon, so what a reader gets is its accessible name.
    expect(rowNamed('Nested child').querySelector('svg[aria-label]')?.getAttribute('aria-label')).toBe(
      'Wants permission',
    )
    expect(rowNamed('Nested child').textContent).toContain('depth 1 · shared')
    expect(rowNamed('Terminal child').dataset.depth).toBeUndefined()
    expect(rowNamed('Terminal child').dataset.nested).toBeUndefined()
    expect(rowNamed('Terminal child').textContent).toContain(
      'Delegated by Claude terminal (claude-code) · depth 1 · shared',
    )
  })

  it('leads a resting session with a queued prompt on its queue, and a busy one on its motion', () => {
    // Why the queue takes the leading slot: a session held behind the concurrency limit rests at
    // `ready`, and the resting mark alone would draw it as simply done.
    const waiting = session('waiting-on-limit', { title: 'Holding a prompt', queuedTurns: 2 })
    const busy = session('busy', { title: 'Running one', runtimeState: 'working', queuedTurns: 1 })
    mount([waiting, busy], {})

    const leadOf = (title: string) => rowNamed(title).querySelector('.ui-row-leading .ui-icon')
    expect(leadOf('Holding a prompt')?.getAttribute('aria-label')).toBe('2 queued follow-ups')
    // Motion wins while something is in flight, so the busy row keeps its turning mark and says nothing
    // about the one prompt behind it.
    expect(leadOf('Running one')?.getAttribute('data-spin')).toBe('')
    expect(leadOf('Running one')?.getAttribute('aria-label')).toBeNull()
  })

  it('shows Codex reasoning effort beside its model', () => {
    mount(
      [
        session('configured', {
          title: 'Configured Codex',
          config: {
            configOptions: [
              {
                id: 'model',
                label: 'Model',
                category: 'model',
                currentValue: 'gpt-5.6-sol',
                values: [{ value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' }],
              },
              {
                id: 'reasoning',
                label: 'Effort',
                category: 'reasoning',
                currentValue: 'high',
                values: [{ value: 'high', label: 'High' }],
              },
            ],
          },
        }),
      ],
      {},
    )

    expect(rowNamed('Configured Codex').textContent).toContain('codex · GPT-5.6 Sol · High · ready')
  })

  it('keeps key-based managed and provider-subagent selection behavior', () => {
    const root = session('root', { title: 'Parent', subagents: [nativeSubagent] })
    const child = session('managed-child', { kind: 'delegated', title: 'Managed child', parentSessionId: root.id })
    selectManagedSession(taskId, child.id)
    mount([child, root], {
      'managed-child': {
        sessionId: child.id,
        depth: 1,
        isolation: 'shared',
        owner: { kind: 'managed', parentSessionId: root.id },
      },
    })

    expect(rowNamed('Managed child').getAttribute('aria-selected')).toBe('true')
    expect(rowNamed('Provider child').dataset.nested).toBe('')
    rowNamed('Provider child').click()
    expect(selectedManagedSession(taskId)).toBe(root.id)
    expect(selectedManagedSubagent(root.id)).toBe(nativeSubagent.id)
    expect(rowNamed('Provider child').getAttribute('aria-selected')).toBe('true')

    rowNamed('Parent').click()
    expect(selectedManagedSession(taskId)).toBe(root.id)
    expect(selectedManagedSubagent(root.id)).toBeUndefined()
    expect(rowNamed('Parent').getAttribute('aria-selected')).toBe('true')
  })

  it('lists workflow sessions, with their subagents, under Workflow runs and not Managed sessions', () => {
    mount(
      [
        session('mine', { title: 'Mine' }),
        session('run', { kind: 'workflow', title: 'Workflow step', subagents: [nativeSubagent] }),
      ],
      {},
    )

    const group = (label: string) => host.querySelector(`[aria-label="${label}"]`)?.textContent ?? ''
    expect(group('Managed sessions')).toContain('Mine')
    expect(group('Managed sessions')).not.toContain('Workflow step')
    expect(group('Workflow runs')).toContain('Workflow step')
    expect(group('Workflow runs')).toContain('Provider child')
    expect(host.textContent).toContain('Workflow runs (1)')
  })

  it('lists side sessions under Side questions, named by their source, and opens one without the split', () => {
    const source = session('source', { title: 'Main work' })
    const btw = (id: string, title: string, sourceSessionId: string, over: Partial<AgentSession> = {}) =>
      session(id, { title, origin: { kind: 'btw', sourceSessionId }, ...over })
    // A closed fold builds its rows on first open.
    localStorage.setItem('fold:agents.side-questions', '1')
    // The waiting side session's permission request, as its snapshot would carry it.
    vi.spyOn(managedAgentStore, 'hold').mockReturnValue(() => undefined)
    vi.spyOn(managedAgentStore, 'loadSnapshot').mockResolvedValue(undefined as never)
    vi.spyOn(managedAgentStore, 'snapshotFor').mockImplementation((id) =>
      id === 'asking'
        ? ({
            requests: [{ status: 'pending', providerRequestId: 'r1', title: 'Allow reading', kind: 'permission' }],
          } as never)
        : undefined,
    )
    mount(
      [
        source,
        btw('asking', 'Which file?', source.id, { attention: 'permission' }),
        btw('orphan', 'Why that test?', 'archived-source'),
      ],
      {},
    )

    const group = (label: string) => host.querySelector(`[aria-label="${label}"]`)?.textContent ?? ''
    expect(group('Managed sessions')).toContain('Main work')
    expect(group('Managed sessions')).not.toContain('Which file?')
    expect(host.textContent).toContain('Side questions (2)')
    expect(host.textContent).toContain('1 need you')
    // The Needs you list names the side session too, so look in the section.
    const sideRow = (title: string) =>
      [...host.querySelectorAll<HTMLElement>('[aria-label="Side questions"] .ui-row')].find((row) =>
        row.textContent?.includes(title),
      )!
    expect(sideRow('Which file?').textContent).toContain('Main work')
    expect(sideRow('Why that test?').textContent).toContain('Side question')
    expect(group('Agent requests')).toContain('Allow reading')

    sideRow('Which file?').click()
    expect(selectedManagedSession(taskId)).toBe('asking')
    expect(openSideSession(source.id)).toBeUndefined()
  })

  it('draws no Side questions section for a task without side sessions', () => {
    mount([session('mine', { title: 'Mine' })], {})
    expect(host.textContent).not.toContain('Side questions')
  })
})

// The sidebar lists a waiting session's requests from its snapshot, so it keeps that snapshot while it
// is drawn. Without the hold, the store's bound could drop the request from the list.
describe('the sidebar’s waiting sessions', () => {
  it('holds the snapshot of each session waiting on the reader, until it is gone', () => {
    const releases: string[] = []
    const hold = vi.spyOn(managedAgentStore, 'hold').mockImplementation((id) => () => void releases.push(id))
    const load = vi.spyOn(managedAgentStore, 'loadSnapshot').mockResolvedValue(undefined as never)
    try {
      mount([session('asking', { attention: 'permission' }), session('idle')], {})
      expect(hold.mock.calls.map(([id]) => id)).toEqual(['asking'])
      expect(releases).toEqual([])
      dispose?.()
      dispose = undefined
      expect(releases).toEqual(['asking'])
    } finally {
      hold.mockRestore()
      load.mockRestore()
    }
  })
})

describe('other plugins’ session marks', () => {
  const registrations: { dispose(): void }[] = []
  afterEach(() => registrations.splice(0).forEach((handle) => handle.dispose()))

  it('draws a severity dot on the marked row, named with its text and its plugin, and nothing elsewhere', async () => {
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
        marks: async () => [{ key: { session: 'marked' }, severity: 'danger', text: 'Struggling' }],
      } as unknown as ExtensionContribution),
    )
    requestAnnotations(AGENT_SESSION_POINT, [{ session: 'marked' }, { session: 'plain' }])
    mount([session('marked', { title: 'Marked' }), session('plain', { title: 'Plain' })], {})

    await vi.waitFor(() => expect(rowNamed('Marked').querySelector('.annotation-inline')).not.toBeNull())
    const mark = rowNamed('Marked').querySelector('.annotation-inline')!
    expect(mark.getAttribute('aria-label')).toBe('Struggling, from health')
    expect(mark.querySelector('.ui-dot')).not.toBeNull()
    expect(mark.textContent).toBe('')
    expect(rowNamed('Plain').querySelector('.annotation-inline')).toBeNull()
  })
})

describe('an empty list on a phone', () => {
  afterEach(() => {
    dispose?.()
    dispose = undefined
    host?.remove()
    delete document.documentElement.dataset.formFactor
  })

  // The detail's header holds New, and a phone opens the detail only for a picked session.
  it('offers New, which starts the default choice', () => {
    document.documentElement.dataset.formFactor = 'narrow'
    const choice = { provider: { id: 'claude-code', label: 'Claude Code' } }
    const createSession = vi.fn()
    const model = {
      taskSessions: () => [],
      providers: () => [],
      sessionRoster: () => agentSessionRoster([], {}),
      selectedSessionId: () => null,
      sessionsLoaded: Promise.resolve([]),
      choices: () => [choice],
      creating: () => false,
      createSession,
    } as unknown as AgentPaneModel
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } })
    host = document.createElement('div')
    document.body.append(host)
    dispose = render(
      () => (
        <QueryClientProvider client={client}>
          <AgentTaskSidebar task={{ id: taskId, projectId: 'p1', status: 'active' } as never} model={model} />
        </QueryClientProvider>
      ),
      host,
    )
    const button = [...host.querySelectorAll('button')].find((candidate) => candidate.textContent?.startsWith('New '))
    expect(button?.textContent).toBe('New Claude Code session')
    button!.click()
    expect(createSession).toHaveBeenCalledWith(choice)
  })
})

describe('a roster change for one session', () => {
  it('wakes that session’s row and leaves the others asleep', () => {
    const [sessions, setSessions] = createSignal([
      session('first', { createdAt: 3 }),
      session('second', { createdAt: 2 }),
      session('third', { createdAt: 1 }),
    ])
    const model = {
      taskSessions: sessions,
      providers: () => [],
      sessionRoster: () => agentSessionRoster(sessions(), {}),
      selectedSessionId: () => null,
      sessionsLoaded: Promise.resolve([]),
      sessionAction: vi.fn(),
    } as unknown as AgentPaneModel
    host = document.createElement('div')
    document.body.append(host)
    dispose = render(() => <AgentTaskSidebar task={{ id: taskId } as never} model={model} />, host)
    formatted.length = 0

    setSessions(([first, second, third]) => [first, { ...second, updatedAt: 99 }, third])

    expect(formatted.length).toBeGreaterThan(0)
    expect(formatted.filter((at) => at !== 99)).toEqual([])
  })
})
