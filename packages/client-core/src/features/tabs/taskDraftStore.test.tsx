import { createRoot, createSignal } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project, Task } from '@acorn/protocol/api.ts'

const mocks = vi.hoisted(() => ({
  createTask: vi.fn(),
  readJson: vi.fn(),
  invalidate: vi.fn(),
  navigate: vi.fn(),
  close: vi.fn(),
  patchTask: vi.fn(),
  nodeId: null as string | null,
  // The cached task list, written through `setQueryData` as the real client would.
  tasks: undefined as Task[] | undefined,
}))
vi.mock('@tanstack/solid-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: mocks.invalidate,
    setQueryData: (_key: unknown, update: (tasks: Task[] | undefined) => Task[] | undefined) =>
      (mocks.tasks = update(mocks.tasks)),
  }),
}))
vi.mock('../../infra/node/apiClient', () => ({ readJson: mocks.readJson }))
vi.mock('../../infra/node/activeNode', () => ({ activeNodeId: () => mocks.nodeId }))
vi.mock('../tasks/taskMutations', () => ({ createTask: mocks.createTask, patchTask: mocks.patchTask }))
vi.mock('../tasks/activate', () => ({ activateTaskSignals: vi.fn(), pathForTask: (task: Task) => `/tasks/${task.id}` }))
vi.mock('../../kit/components/inputs/IconPicker', () => ({ randomIconName: () => 'sparkles' }))

import { createTaskDraftStore } from './taskDraftStore'

afterEach(() => {
  vi.clearAllMocks()
  mocks.nodeId = null
  mocks.tasks = undefined
})

it('retains the created task and retries a failed follow-on action on that task', async () => {
  const task = { id: 'task-1', title: 'Review', projectId: 'project' } as Task
  const project = { id: 'project', name: 'Project', vcs: 'git' } as Project
  let targetIdentity = 'a'.repeat(64)
  mocks.createTask.mockResolvedValue(task)
  mocks.readJson.mockImplementation((path: string) => {
    if (path.endsWith('/config')) return Promise.resolve({ config: { branchPrefix: null } })
    if (path.endsWith('/branches')) return Promise.resolve({ current: 'main', tasks: [], other: [] })
    if (path.endsWith('/worktrees')) return Promise.resolve([])
    return Promise.resolve({ available: true, branch: 'review', targetIdentity })
  })
  const action = vi.fn().mockRejectedValueOnce(new Error('Run refused')).mockResolvedValue(undefined)
  const [recovered, setRecovered] = createSignal<Task | null>(null)
  let observedTarget: string | undefined
  const draft = {
    mode: 'new' as const,
    nodeId: null,
    projects: [project],
    projectId: project.id,
    title: 'Review',
    baseCommit: 'a'.repeat(40),
  }
  let dispose!: () => void
  const model = createRoot((release) => {
    dispose = release
    return createTaskDraftStore(
      draft,
      () => [],
      mocks.close,
      mocks.navigate,
      action,
      recovered,
      setRecovered,
      (identity) => {
        observedTarget = identity
      },
    )
  })
  try {
    await vi.waitFor(() => expect(model.canSubmit()).toBe(true))
    await model.submit()
    expect(model.error()).toBe('Run refused')
    expect(model.createdTask()?.id).toBe(task.id)
    expect(mocks.createTask).toHaveBeenCalledOnce()
    expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ baseCommit: 'a'.repeat(40) }), null)
    dispose()
    targetIdentity = 'b'.repeat(64)
    const reopened = createRoot((release) => {
      dispose = release
      return createTaskDraftStore(
        { ...draft, targetIdentity: observedTarget },
        () => [],
        mocks.close,
        mocks.navigate,
        action,
        recovered,
        setRecovered,
      )
    })
    await reopened.submit()
    expect(reopened.error()).toContain('repository changed')
    expect(action).toHaveBeenCalledOnce()
    expect(reopened.createdTask()).toBe(task)
    expect(mocks.createTask).toHaveBeenCalledOnce()
    targetIdentity = 'a'.repeat(64)
    await reopened.submit()
    expect(action).toHaveBeenCalledTimes(2)
    expect(action).toHaveBeenNthCalledWith(2, task)
    expect(mocks.createTask).toHaveBeenCalledOnce()
    expect(mocks.close).toHaveBeenCalledOnce()
  } finally {
    dispose()
  }
})

it('records a task returned after dismissal without starting the follow-on action, then reuses it', async () => {
  const task = { id: 'late-task', title: 'Review', projectId: 'project' } as Task
  const project = { id: 'project', name: 'Project', vcs: 'git' } as Project
  let targetIdentity = 'a'.repeat(64)
  mocks.readJson.mockImplementation((path: string) => {
    if (path.endsWith('/config')) return Promise.resolve({ config: { branchPrefix: null } })
    if (path.endsWith('/branches')) return Promise.resolve({ current: 'main', tasks: [], other: [] })
    if (path.endsWith('/worktrees')) return Promise.resolve([])
    return Promise.resolve({ available: true, branch: 'review', targetIdentity })
  })
  let finish!: (task: Task) => void
  mocks.createTask.mockReturnValue(
    new Promise<Task>((resolve) => {
      finish = resolve
    }),
  )
  const [recovered, setRecovered] = createSignal<Task | null>(null)
  let observedTarget: string | undefined
  const follow = vi.fn().mockResolvedValue(undefined)
  const draft = {
    mode: 'new' as const,
    nodeId: null,
    projects: [project],
    projectId: project.id,
    title: 'Review',
    baseCommit: 'b'.repeat(40),
  }
  let dismiss!: () => void
  const first = createRoot((release) => {
    dismiss = release
    return createTaskDraftStore(
      draft,
      () => [],
      mocks.close,
      mocks.navigate,
      follow,
      recovered,
      setRecovered,
      (identity) => {
        observedTarget = identity
      },
    )
  })
  await vi.waitFor(() => expect(first.canSubmit()).toBe(true))
  const pending = first.submit()
  dismiss()
  finish(task)
  await pending
  expect(recovered()).toBe(task)
  expect(observedTarget).toBe('a'.repeat(64))
  expect(follow).not.toHaveBeenCalled()
  expect(mocks.createTask).toHaveBeenCalledOnce()

  // A remapped project cannot turn a recovered task into another create request.
  targetIdentity = 'c'.repeat(64)

  let dispose!: () => void
  const reopened = createRoot((release) => {
    dispose = release
    return createTaskDraftStore(
      { ...draft, targetIdentity: observedTarget },
      () => [],
      mocks.close,
      mocks.navigate,
      follow,
      recovered,
      setRecovered,
    )
  })
  try {
    await vi.waitFor(() => expect(reopened.canSubmit()).toBe(true))
    expect(reopened.createdTask()).toBe(task)
    await reopened.submit()
    expect(reopened.error()).toContain('repository changed')
    expect(follow).not.toHaveBeenCalled()
    expect(mocks.createTask).toHaveBeenCalledOnce()
    targetIdentity = 'a'.repeat(64)
    await reopened.submit()
    expect(follow).toHaveBeenCalledExactlyOnceWith(task)
    expect(mocks.createTask).toHaveBeenCalledOnce()
  } finally {
    dispose()
  }
})

it('keeps the first repository observation when availability refreshes after a remap', async () => {
  const project = { id: 'project', name: 'Project', vcs: 'git' } as Project
  let identity = 'a'.repeat(64)
  const [tasks, setTasks] = createSignal<Task[]>([])
  mocks.readJson.mockImplementation((path: string) => {
    if (path.endsWith('/config')) return Promise.resolve({ config: { branchPrefix: null } })
    if (path.endsWith('/branches')) return Promise.resolve({ current: 'main', tasks: [], other: [] })
    if (path.endsWith('/worktrees')) return Promise.resolve([])
    return Promise.resolve({ available: true, branch: 'review', targetIdentity: identity })
  })
  let dispose!: () => void
  const model = createRoot((release) => {
    dispose = release
    return createTaskDraftStore(
      {
        mode: 'new',
        nodeId: null,
        projects: [project],
        projectId: 'project',
        title: 'Review',
        baseCommit: 'b'.repeat(40),
      },
      tasks,
      mocks.close,
      mocks.navigate,
    )
  })
  try {
    await vi.waitFor(() => expect(model.canSubmit()).toBe(true))
    identity = 'c'.repeat(64)
    setTasks([{ id: 'other-task' } as Task])
    await vi.waitFor(() => expect(model.branchError()).toContain('repository changed'))
    expect(model.canSubmit()).toBe(false)
    expect(mocks.createTask).not.toHaveBeenCalled()
  } finally {
    dispose()
  }
})

// The node answers a save with what it saved, so the page opens and the dialog closes on that answer.
// The list is read again in the background, and here that read never answers.
describe('saving without waiting for the task list', () => {
  const folder = { id: 'folder', name: 'Folder', vcs: 'none' } as unknown as Project
  const mount = (draft: Parameters<typeof createTaskDraftStore>[0]) => {
    mocks.invalidate.mockReturnValue(new Promise(() => {}))
    let dispose!: () => void
    const model = createRoot((release) => {
      dispose = release
      return createTaskDraftStore(draft, () => [], mocks.close, mocks.navigate)
    })
    return { model, dispose }
  }

  it('opens a new task from the answer and adds it to the list', async () => {
    const task = { id: 'new-task', title: 'Review', projectId: 'folder' } as Task
    mocks.tasks = [{ id: 'other' } as Task]
    mocks.createTask.mockResolvedValue(task)
    const { model, dispose } = mount({
      mode: 'new',
      nodeId: null,
      projects: [folder],
      projectId: 'folder',
      title: 'Review',
    })
    try {
      await vi.waitFor(() => expect(model.canSubmit()).toBe(true))
      await model.submit()
      expect(mocks.navigate).toHaveBeenCalledWith('/tasks/new-task')
      expect(mocks.tasks?.map((row) => row.id)).toEqual(['other', 'new-task'])
      expect(mocks.close).toHaveBeenCalledOnce()
    } finally {
      dispose()
    }
  })

  it('closes a rename on the answer and shows the new title in the list', async () => {
    const task = { id: 'task-1', title: 'Old', icon: null, projectId: 'folder' } as Task
    mocks.tasks = [task]
    mocks.patchTask.mockResolvedValue({ id: 'task-1' })
    const { model, dispose } = mount({ mode: 'rename', nodeId: null, task })
    try {
      model.setText('New')
      await model.submit()
      expect(mocks.patchTask).toHaveBeenCalledWith('task-1', { title: 'New' }, null)
      expect(mocks.tasks?.[0]?.title).toBe('New')
      expect(mocks.close).toHaveBeenCalledOnce()
    } finally {
      dispose()
    }
  })
})
