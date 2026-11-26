import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { schema } from '../db'
import { makeTestDb, type TestDb } from '../../testkit/db'
import { cloneRunState, startCloneRun, stopCloneRuns } from './clone'
import { createProject, createProjectRef, getProject } from './projects'

const { broadcasts } = vi.hoisted(() => ({ broadcasts: [] as Record<string, unknown>[] }))
vi.mock('../transport/wsHub', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  wsBroadcast: (frame: Record<string, unknown>) => void broadcasts.push(frame),
}))

describe('clone runs', () => {
  let t: TestDb
  let dir: string
  let origin: string
  const protocols = ['https', 'ssh', 'file']
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })

  beforeEach(() => {
    t = makeTestDb()
    broadcasts.length = 0
    dir = mkdtempSync(join(tmpdir(), 'acorn-clone-'))
    const work = join(dir, 'work')
    mkdirSync(work)
    git(work, 'init', '-q', '-b', 'main')
    writeFileSync(join(work, 'README.md'), 'hello\n')
    git(work, 'add', '.')
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init')
    origin = join(dir, 'web.git')
    git(dir, 'clone', '-q', '--bare', work, origin)
    mkdirSync(join(dir, 'parent'))
  })

  afterEach(() => {
    t.cleanup()
    rmSync(dir, { recursive: true, force: true })
  })

  const finish = async (cloneId: string) => {
    for (;;) {
      const run = await cloneRunState(cloneId, 5_000)
      if (run.state !== 'running') return run
    }
  }
  const parent = () => join(dir, 'parent')

  it('clones into the named folder and registers it as a project', async () => {
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent() },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    const run = await finish(started.cloneId)
    if (run.state !== 'finished' || !run.result.ok) throw new Error(JSON.stringify(run))

    const project = await getProject(t.db, run.result.projectId)
    expect(project).toMatchObject({ path: join(parent(), 'web'), vcs: 'git', name: 'web', trusted: true })
    expect(readdirSync(parent())).toEqual(['web'])
    expect(existsSync(join(parent(), 'web', 'README.md'))).toBe(true)
    expect(broadcasts).toContainEqual({ channel: 'project:changed', projectId: project!.id })
    expect(broadcasts).toContainEqual({ channel: 'workspace:changed', workspaceId: project!.workspaceId })
  })

  it('writes an untrusted row, even over a row that already named the empty folder', async () => {
    const target = join(parent(), 'web')
    mkdirSync(target)
    const existing = await createProject(t.db, { path: target })
    if (!existing.ok) throw new Error(existing.reason)
    expect(existing.project.trusted).toBe(true)
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent(), trusted: false },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    expect(await finish(started.cloneId)).toEqual({
      state: 'finished',
      result: { ok: true, projectId: existing.project.id },
    })
    expect((await getProject(t.db, existing.project.id))?.trusted).toBe(false)
  })

  it('fills a placeholder project and writes the fields with its folder', async () => {
    const placeholder = await createProjectRef(t.db, {
      name: 'web',
      repository: { host: 'example.com', path: 'acme/web' },
    })
    const started = await startCloneRun(
      {
        url: `file://${origin}`,
        parentDir: parent(),
        name: 'checkout',
        fillProjectId: placeholder.id,
        fields: { repositoryExternalId: '42' },
      },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    const run = await finish(started.cloneId)
    expect(run).toEqual({ state: 'finished', result: { ok: true, projectId: placeholder.id } })
    // A built-in importer's fill is the owner's import, like its clone into a new row.
    expect(await getProject(t.db, placeholder.id)).toMatchObject({
      path: join(parent(), 'checkout'),
      repoExternalId: '42',
      trusted: true,
    })
  })

  it.each([
    ['a loaded plugin', {}, 'loaded'],
    ['a built-in that asks for an untrusted clone', { trusted: false as const }, undefined],
  ])('fills a placeholder untrusted for %s', async (_who, extra, holder) => {
    const placeholder = await createProjectRef(t.db, {
      name: 'web',
      repository: { host: 'example.com', path: 'acme/web' },
    })
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent(), fillProjectId: placeholder.id, ...extra },
      { db: t.db, ownerId: '', protocols, holder },
    )
    if (!started.ok) throw new Error(started.error)
    expect(await finish(started.cloneId)).toEqual({
      state: 'finished',
      result: { ok: true, projectId: placeholder.id },
    })
    expect((await getProject(t.db, placeholder.id))?.trusted).toBe(false)
  })

  it("makes a loaded plugin's clone untrusted, even when it asks for trust", async () => {
    const started = await startCloneRun(
      // `trusted: true` isn't in the plugin contract, but a plugin's call is untyped at runtime.
      { url: `file://${origin}`, parentDir: parent(), trusted: true },
      { db: t.db, ownerId: '', protocols, holder: 'loaded' },
    )
    if (!started.ok) throw new Error(started.error)
    const run = await finish(started.cloneId)
    if (run.state !== 'finished' || !run.result.ok) throw new Error(JSON.stringify(run))
    expect((await getProject(t.db, run.result.projectId))?.trusted).toBe(false)
  })

  it('refuses a folder that exists and is not empty before git runs', async () => {
    mkdirSync(join(parent(), 'web'))
    writeFileSync(join(parent(), 'web', 'mine.txt'), 'keep me\n')
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent() },
      { db: t.db, ownerId: '', protocols },
    )
    expect(started).toEqual({ ok: false, error: expect.stringContaining("already exists and isn't empty") })
    expect(readdirSync(parent())).toEqual(['web'])
  })

  it('clones into an empty folder that is already there', async () => {
    mkdirSync(join(parent(), 'web'))
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent() },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    expect(await finish(started.cloneId)).toMatchObject({ state: 'finished', result: { ok: true } })
    expect(existsSync(join(parent(), 'web', 'README.md'))).toBe(true)
  })

  it('leaves neither the hidden folder nor the target behind when git fails', async () => {
    const started = await startCloneRun(
      { url: `file://${join(dir, 'missing.git')}`, parentDir: parent() },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    expect(await finish(started.cloneId)).toMatchObject({ state: 'finished', result: { ok: false } })
    expect(readdirSync(parent())).toEqual([])
    expect(t.db.select().from(schema.projects).all()).toEqual([])
  })

  it('refuses a second clone into the same folder, or into the same placeholder, while the first runs', async () => {
    const placeholder = await createProjectRef(t.db, {
      name: 'web',
      repository: { host: 'example.com', path: 'acme/web' },
    })
    const context = { db: t.db, ownerId: '', protocols }
    const [first, sameFolder] = await Promise.all([
      startCloneRun({ url: `file://${origin}`, parentDir: parent(), fillProjectId: placeholder.id }, context),
      startCloneRun({ url: `file://${origin}`, parentDir: parent() }, context),
    ])
    expect(sameFolder).toEqual({ ok: false, error: `A clone into ${join(parent(), 'web')} is already running.` })
    const samePlaceholder = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent(), name: 'other', fillProjectId: placeholder.id },
      context,
    )
    expect(samePlaceholder).toEqual({ ok: false, error: 'This project is already being cloned.' })
    if (!first.ok) throw new Error(first.error)
    await finish(first.cloneId)
    // Finished, so the placeholder is free again, and only the folder being full refuses this one.
    expect(await startCloneRun({ url: `file://${origin}`, parentDir: parent() }, context)).toEqual({
      ok: false,
      error: `${join(parent(), 'web')} already exists and isn't empty.`,
    })
  })

  it('removes a hidden folder an earlier Node left, once it is older than any clone may run', async () => {
    const abandoned = join(parent(), '.web.acorn-clone-00000000-0000-4000-8000-000000000000')
    const recent = join(parent(), '.web.acorn-clone-11111111-1111-4111-8111-111111111111')
    mkdirSync(abandoned)
    mkdirSync(recent)
    const old = new Date(Date.now() - 3 * 60 * 60_000)
    utimesSync(abandoned, old, old)
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent(), name: 'checkout' },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    await finish(started.cloneId)
    expect(readdirSync(parent()).sort()).toEqual(['.web.acorn-clone-11111111-1111-4111-8111-111111111111', 'checkout'])
  })

  it('refuses the file protocol unless the caller allows it', async () => {
    const started = await startCloneRun({ url: `file://${origin}`, parentDir: parent() }, { db: t.db, ownerId: '' })
    expect(started).toEqual({ ok: false, error: expect.stringContaining('not file') })
  })

  it('answers none for a run it never started', async () => {
    expect(await cloneRunState('nope', 0)).toEqual({ state: 'none' })
  })

  // Last, because the shutdown it simulates lasts for the rest of the module's life.
  it('stops a clone on shutdown and waits while it deletes its hidden folder', async () => {
    const started = await startCloneRun(
      { url: `file://${origin}`, parentDir: parent() },
      { db: t.db, ownerId: '', protocols },
    )
    if (!started.ok) throw new Error(started.error)
    await stopCloneRuns()
    expect(await cloneRunState(started.cloneId, 0)).toMatchObject({ state: 'finished', result: { ok: false } })
    expect(readdirSync(parent())).toEqual([])
  })
})
