import { createRoot, createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The Changes model's side of a revision conflict (`conflicted` in the model): a segment asked for
// against a digest the node no longer describes reads the document again, once, and the viewer draws
// the new revision. The node's refusal is covered by the local Git route tests.

const projects = vi.hoisted(() => ({ data: undefined as unknown }))
vi.mock('@tanstack/solid-query', () => ({ createQuery: () => projects, useQueryClient: () => ({}) }))
const inline = vi.hoisted(() => ({ capability: undefined as unknown }))
// The command ids registered right now, refusing a duplicate as the host's registry does.
const live = vi.hoisted(() => new Set<string>())
vi.mock('@acorn/plugin-api/client', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registerKeybindings: () => ({ dispose() {} }),
  clientCapability: () => inline.capability,
  isArchiving: () => false,
  taskStatusRevision: () => 0,
  registerCommands: (commands: { id: string }[]) => {
    for (const { id } of commands) {
      if (live.has(id)) throw new Error(`command contribution already registered: ${id}`)
      live.add(id)
    }
    return { dispose: () => commands.forEach(({ id }) => live.delete(id)) }
  },
  readJson: async () => [],
  clientEvents: { on: () => () => {}, emit: () => {} },
  projectsOptions: () => ({}),
  prefsOptions: () => ({}),
}))
const api = vi.hoisted(() => ({
  status: vi.fn(),
  document: vi.fn(),
  segments: vi.fn(),
  search: vi.fn(),
  modelBackends: vi.fn(async () => []),
  headCommit: vi.fn(async () => null),
  dependencies: vi.fn(),
  stage: vi.fn(),
  unstage: vi.fn(),
}))
vi.mock('./changesClient', () => ({ localGitApi: api }))

const { createChangesModel } = await import('./changesModel')

const FIRST = `sha256:${'1'.repeat(64)}`
const SECOND = `sha256:${'2'.repeat(64)}`
const segment = { rows: 1, bands: 1, gaps: 0, columns: 1, lines: [1, 1, 1, 1] as [number, number, number, number] }
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const disposers: (() => void)[] = []
/** Document reads for the stacked file. The first read, before status answers, is of an empty stack. */
const reads = () => api.document.mock.calls.filter(([, request]) => request.files.length > 0).length
/** The node's document: each read of the stack answers the next digest in `digests`. */
const answering = (...digests: string[]) => {
  let at = 0
  api.document.mockImplementation(async (_task: string, request: { files: unknown[] }) =>
    request.files.length
      ? { files: [{ path: 'a.txt', patchKey: digests[Math.min(at++, digests.length - 1)], segments: [segment] }] }
      : { files: [] },
  )
}
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  vi.clearAllMocks()
  inline.capability = undefined
  projects.data = undefined
})

it('refreshes dependency evidence on scope and status edits and ignores an earlier reply', async () => {
  projects.data = [{ id: 'p1', vcs: 'git' }]
  const change = (staged: boolean, contentKey: string) => ({
    path: 'package.json',
    status: 'modified',
    staged,
    additions: 1,
    deletions: 0,
    contentKey,
  })
  let changes = [change(false, 'one'), change(true, 'staged')]
  api.status.mockImplementation(async () => ({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes,
  }))
  api.document.mockResolvedValue({ files: [] })
  let answerFirst!: (value: unknown) => void
  api.dependencies
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerFirst = resolve
        }),
    )
    .mockResolvedValueOnce({
      scope: 'staged',
      revision: SECOND,
      findings: [],
      limits: [],
      packageCount: 0,
      coverage: 'complete',
      manager: 'npm',
    })
    .mockResolvedValueOnce({
      scope: 'unstaged',
      revision: 'before-edit',
      findings: [],
      limits: [],
      packageCount: 0,
      coverage: 'complete',
      manager: 'npm',
    })
  const model = createRoot((dispose) => {
    disposers.push(dispose)
    return createChangesModel(
      { id: 't1', projectId: 'p1' } as never,
      { shown: () => true, paneShown: () => true } as never,
    )
  })
  await vi.waitFor(() => expect(api.dependencies).toHaveBeenCalledTimes(1))
  model.select({ path: 'package.json', staged: true })
  await vi.waitFor(() => expect(model.dependencies()?.scope).toBe('staged'))
  answerFirst({
    scope: 'unstaged',
    revision: FIRST,
    findings: [],
    limits: [],
    packageCount: 0,
    coverage: 'complete',
    manager: 'npm',
  })
  await flush()
  expect(model.dependencies()?.scope).toBe('staged')
  model.select({ path: 'package.json', staged: false })
  await vi.waitFor(() => expect(model.dependencies()?.revision).toBe('before-edit'))
  changes = [change(false, 'two')]
  api.dependencies.mockResolvedValue({
    scope: 'unstaged',
    revision: 'edited',
    findings: [],
    limits: [],
    packageCount: 0,
    coverage: 'complete',
    manager: 'npm',
  })
  await model.refresh()
  await vi.waitFor(() => expect(model.dependencies()?.revision).toBe('edited'))
})

it('drops the dependency review once no dependency file is left in the scope', async () => {
  projects.data = [{ id: 'p1', vcs: 'git' }]
  let changes = [
    { path: 'package.json', status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'a' },
  ]
  api.status.mockImplementation(async () => ({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes,
  }))
  api.document.mockResolvedValue({ files: [] })
  api.dependencies.mockResolvedValue({
    scope: 'unstaged',
    revision: FIRST,
    findings: [],
    limits: [],
    packageCount: 0,
    coverage: 'complete',
    manager: 'npm',
  })
  const model = createRoot((dispose) => {
    disposers.push(dispose)
    return createChangesModel(
      { id: 't1', projectId: 'p1' } as never,
      { shown: () => true, paneShown: () => true } as never,
    )
  })
  await vi.waitFor(() => expect(model.dependencies()?.revision).toBe(FIRST))
  changes = []
  await model.refresh()
  await vi.waitFor(() => expect(model.dependencies()).toBeUndefined())
})

it.each(['.pnpmfile.cjs', 'npm.config.js', 'requirements.txt', 'pyproject.toml', 'uv.lock', 'Pipfile.lock'])(
  'requests an advisory review for %s',
  async (path) => {
    projects.data = [{ id: 'p1', vcs: 'git' }]
    api.status.mockResolvedValue({
      branch: 'main',
      upstream: null,
      ahead: null,
      behind: null,
      operation: null,
      changes: [{ path, status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'new' }],
    })
    api.document.mockResolvedValue({ files: [] })
    api.dependencies.mockResolvedValue({
      scope: 'unstaged',
      revision: FIRST,
      findings: [],
      limits: ['Unsupported dependency configuration'],
      packageCount: 0,
      coverage: 'partial',
      manager: 'unsupported',
    })
    const model = createRoot((dispose) => {
      disposers.push(dispose)
      return createChangesModel(
        { id: 't1', projectId: 'p1' } as never,
        { shown: () => true, paneShown: () => true } as never,
      )
    })
    await vi.waitFor(() => expect(model.dependencies()?.coverage).toBe('partial'))
    expect(api.dependencies).toHaveBeenCalledWith('t1', 'unstaged')
  },
)

it('reads the document again after a revision conflict and draws the new revision, once', async () => {
  api.status.mockResolvedValue({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes: [{ path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'k' }],
  })
  answering(FIRST, SECOND)
  api.segments.mockRejectedValue(Object.assign(new Error('changed'), { status: 409, code: 'revision_conflict' }))
  const model = createRoot((dispose) => {
    disposers.push(dispose)
    return createChangesModel(
      { id: 't1', projectId: 'p1' } as never,
      { shown: () => true, paneShown: () => true } as never,
    )
  })
  await vi.waitFor(() => expect(model.source.topology()?.files[0]?.patchKey).toBe(FIRST))

  await expect(
    model.source.loadSegments([{ path: 'a.txt', patchKey: FIRST, ordinal: 0 }], new AbortController().signal),
  ).rejects.toMatchObject({ status: 409 })
  await vi.waitFor(() => expect(model.source.topology()?.files[0]?.patchKey).toBe(SECOND))
  expect(reads()).toBe(2)
  await flush()
  expect(reads()).toBe(2)
})

it('does not read the document again for any other failure', async () => {
  api.status.mockResolvedValue({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes: [{ path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'k' }],
  })
  answering(FIRST)
  api.segments.mockRejectedValue(Object.assign(new Error('broken'), { status: 500 }))
  const model = createRoot((dispose) => {
    disposers.push(dispose)
    return createChangesModel(
      { id: 't1', projectId: 'p1' } as never,
      { shown: () => true, paneShown: () => true } as never,
    )
  })
  await vi.waitFor(() => expect(model.source.topology()?.files[0]?.patchKey).toBe(FIRST))
  await expect(
    model.source.loadSegments([{ path: 'a.txt', patchKey: FIRST, ordinal: 0 }], new AbortController().signal),
  ).rejects.toMatchObject({ status: 500 })
  await flush()
  expect(reads()).toBe(1)
})

it('keeps the last document when a read of it fails', async () => {
  api.status.mockResolvedValue({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes: [{ path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'k' }],
  })
  answering(FIRST)
  api.segments.mockRejectedValue(Object.assign(new Error('changed'), { status: 409, code: 'revision_conflict' }))
  const model = createRoot((dispose) => {
    disposers.push(dispose)
    return createChangesModel(
      { id: 't1', projectId: 'p1' } as never,
      { shown: () => true, paneShown: () => true } as never,
    )
  })
  await vi.waitFor(() => expect(model.source.topology()?.files[0]?.patchKey).toBe(FIRST))
  api.document.mockRejectedValue(Object.assign(new Error('broken'), { status: 500 }))
  await expect(
    model.source.loadSegments([{ path: 'a.txt', patchKey: FIRST, ordinal: 0 }], new AbortController().signal),
  ).rejects.toBeTruthy()
  await vi.waitFor(() => expect(reads()).toBe(2))
  await flush()
  expect(model.source.topology()?.files[0]?.patchKey).toBe(FIRST)
})

// The host draws a line's card inside a tracked expression, and the task's sessions move whenever any
// of them does. The card has to survive that, or its textarea loses focus mid-sentence.
it("keeps an open inline card mounted while the task's sessions update", async () => {
  const [sessions, setSessions] = createSignal<unknown[]>([])
  const Card = vi.fn(() => <textarea />)
  inline.capability = { prime() {}, reportPatches() {}, sessionsForTask: () => sessions(), Card }
  api.status.mockResolvedValue({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes: [{ path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'k' }],
  })
  answering(FIRST)
  const model = createRoot((dispose) => {
    disposers.push(dispose)
    return createChangesModel(
      { id: 't1', projectId: 'p1' } as never,
      { shown: () => true, paneShown: () => true } as never,
    )
  })
  await vi.waitFor(() => expect(model.source.topology()?.files[0]?.patchKey).toBe(FIRST))
  const row = { path: 'a.txt', kind: 'add', newNo: 1, oldNo: null, raw: '+x' } as never
  model.source.inlineChat!.open(row)
  const host = document.createElement('div')
  disposers.push(render(() => <div>{model.source.inlineChat!.render(row, () => [])}</div>, host))
  const textarea = host.querySelector('textarea')
  expect(textarea).toBeTruthy()

  setSessions([{ id: 'other', taskId: 't1', lastEventSeq: 1 }])
  setSessions([{ id: 'other', taskId: 't1', lastEventSeq: 2 }])
  expect(Card).toHaveBeenCalledTimes(1)
  expect(host.querySelector('textarea')).toBe(textarea)
})

it('hands the commit commands to whichever task shows its Git pane', () => {
  api.status.mockResolvedValue({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes: [],
  })
  api.document.mockResolvedValue({ files: [] })
  const [first, setFirst] = createSignal(true)
  const [second, setSecond] = createSignal(false)
  for (const [id, paneShown] of [
    ['t1', first],
    ['t2', second],
  ] as const) {
    createRoot((dispose) => {
      disposers.push(dispose)
      createChangesModel({ id, projectId: 'p1' } as never, { shown: paneShown, paneShown } as never)
    })
  }
  expect(live.has('changes.commit')).toBe(true)
  // The next task's pane showing before the last one's hides is the order that used to throw.
  setSecond(true)
  setFirst(false)
  expect(live.has('changes.commit')).toBe(true)
  setSecond(false)
  setFirst(true)
  expect(live.has('changes.commit')).toBe(true)
  setFirst(false)
  expect(live.size).toBe(0)
})

// A staging click draws its checkbox before the node answers, and the mark holds until the status read
// after the click, so a poll that answers in between with the old index doesn't flip it back.
describe('staging a row', () => {
  const unstaged = { path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 0, contentKey: 'k' }
  const statusOf = (staged: boolean) => ({
    branch: 'main',
    upstream: null,
    ahead: null,
    behind: null,
    operation: null,
    changes: [{ ...unstaged, staged }],
  })
  const rowStaged = (model: ReturnType<typeof createChangesModel>) => model.groups().tracked[0]?.staged
  const mount = async () => {
    api.document.mockResolvedValue({ files: [] })
    const model = createRoot((dispose) => {
      disposers.push(dispose)
      return createChangesModel(
        { id: 't1', projectId: 'p1' } as never,
        { shown: () => true, paneShown: () => true } as never,
      )
    })
    await vi.waitFor(() => expect(model.loaded()).toBe(true))
    return model
  }

  it('checks the row at once and keeps it checked through a stale poll', async () => {
    api.status.mockResolvedValue(statusOf(false))
    const model = await mount()
    let answer!: (value: { ok: boolean }) => void
    api.stage.mockImplementation(() => new Promise((resolve) => (answer = resolve)))

    const done = model.stage(['a.txt'])
    expect(rowStaged(model)).toBe(true)
    // The staging areas stay as git reported them, so the diff column reads nothing new.
    expect(model.groups().staged).toEqual([])
    await model.refresh()
    expect(rowStaged(model)).toBe(true)

    api.status.mockResolvedValue(statusOf(true))
    answer({ ok: true })
    await done
    expect(rowStaged(model)).toBe(true)
    expect(model.groups().staged).toHaveLength(1)
    expect(model.actionError()).toBe('')
  })

  it("puts the row back and shows git's reason when the node refuses", async () => {
    api.status.mockResolvedValue(statusOf(false))
    const model = await mount()
    api.stage.mockResolvedValue({ ok: false, reason: 'index.lock exists' })

    const done = model.stage(['a.txt'])
    expect(rowStaged(model)).toBe(true)
    await done
    expect(rowStaged(model)).toBe(false)
    expect(model.actionError()).toBe('index.lock exists')
  })

  it('puts the row back and shows the error when the request fails outright', async () => {
    api.status.mockResolvedValue(statusOf(true))
    const model = await mount()
    api.unstage.mockRejectedValue(new Error('The node did not answer.'))

    const done = model.unstage(['a.txt'])
    expect(rowStaged(model)).toBe(false)
    await done
    expect(rowStaged(model)).toBe(true)
    expect(model.actionError()).toBe('The node did not answer.')
    expect(api.status).toHaveBeenCalledTimes(2)
  })
})
