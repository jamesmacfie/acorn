// Clone runs: clone a Git URL into a folder on this machine in the background, then register the
// folder as a project (docs/workspaces-and-tasks/clone-runs.md). The route answers as
// soon as a run starts, because a large clone outlasts any one request.
//
// Process-local, like archive runs (../storage/archiveRuns.ts). A restart drops every record. The hidden
// folder of a clone it interrupted stays on disk under a name that says what it is, until the next clone
// into the same parent folder removes it (`removeAbandoned`).
import { randomUUID } from 'node:crypto'
import { readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { expandHome } from './homePath'
import {
  CLONE_PROTOCOLS,
  CLONE_RUN_WAIT_MS,
  checkCloneUrl,
  cloneFolderProblem,
  type CloneResult,
  type CloneRun,
} from '@acorn/protocol/api.ts'
import { eq } from 'drizzle-orm'
import { schema, type AppDatabase } from '../db'
import { gitOrThrow } from '../core/git'
import { createLogger, describeError } from '../telemetry/logger'
import { createProject, updateProjectRef, type ProjectUpdateRefInput } from './projects'

const log = createLogger('clone')

export type ProjectCloneInput = {
  url: string
  // An absolute folder that exists on this Node. The clone goes in `<parentDir>/<name>`.
  parentDir: string
  // Defaults to the URL's last path segment, without `.git`.
  name?: string
  workspaceId?: string
  // A project with no folder yet, such as an importer's placeholder, to give the clone to instead of
  // creating a row.
  fillProjectId?: string
  // Written to the row as soon as it has its folder, before the run reports finished.
  fields?: Omit<ProjectUpdateRefInput, 'path'>
  // False for a URL the owner pasted (docs/workspaces-and-tasks/projects.md § Untrusted projects).
  // Omitted means trusted, which is what an importer's clone stays, into a new row or a placeholder. A
  // loaded plugin's clone is always untrusted.
  trusted?: boolean
}

export type CloneContext = {
  db: AppDatabase
  ownerId: string
  // A loaded plugin's id, so `fields` can set an external id only on a host it holds.
  holder?: string
  // Tests add `file` to clone a local bare repository. Production code never passes this.
  protocols?: readonly string[]
}

const CLONE_TIMEOUT_MS = 30 * 60_000
// An importer can start up to a hundred clones at once.
const MAX_RUNNING = 3
// Long enough for every client waiting on the clone to read its outcome.
const KEEP_FINISHED_MS = 10 * 60_000

const isDirectory = (path: string): Promise<boolean> =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  )

// A missing folder, or an empty one, is a fair place to clone into. A file is not.
const isFreeTarget = (path: string): Promise<boolean> =>
  readdir(path).then(
    (entries) => entries.length === 0,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  )

type Run = { startedAt: number; result?: CloneResult; finishedAt?: number; done: Promise<void> }
const runs = new Map<string, Run>()
// What each running clone holds: its target folder and the placeholder it fills, if any. Two clones of
// one repository would otherwise race for the same folder or fill the same row twice.
const claimed = new Set<string>()

// A hidden clone folder, as `cloneAndRegister` names it.
const HIDDEN_CLONE = /^\..+\.acorn-clone-[0-9a-f-]{36}$/
// Older than any clone may run, so no live clone is in it, whichever Node on this machine started it.
const ABANDONED_AFTER_MS = 2 * CLONE_TIMEOUT_MS

/** Removes the hidden folders a Node left in `parentDir` when it stopped mid-clone. */
async function removeAbandoned(parentDir: string): Promise<void> {
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => [])
  const cutoff = Date.now() - ABANDONED_AFTER_MS
  for (const entry of entries) {
    if (!entry.isDirectory() || !HIDDEN_CLONE.test(entry.name)) continue
    const path = join(parentDir, entry.name)
    const found = await stat(path).catch(() => null)
    if (!found || found.mtimeMs >= cutoff) continue
    await rm(path, { recursive: true, force: true }).catch((error: unknown) =>
      log.warn(`couldn't remove the abandoned clone folder ${path}: ${describeError(error).message}`),
    )
  }
}
const shutdown = new AbortController()
let running = 0
const queued: Array<() => void> = []

function prune(): void {
  const cutoff = Date.now() - KEEP_FINISHED_MS
  for (const [id, run] of runs) if (run.finishedAt !== undefined && run.finishedAt < cutoff) runs.delete(id)
}

async function inSlot<T>(work: () => Promise<T>): Promise<T> {
  if (running < MAX_RUNNING) running++
  else await new Promise<void>((resolve) => queued.push(resolve))
  try {
    return await work()
  } finally {
    // Hands this slot straight to the next clone, so `running` stays put.
    const next = queued.shift()
    if (next) next()
    else running--
  }
}

/** Checks the URL and the target folder, then starts the clone. A refusal comes back here, before git
 *  runs. Everything after that is the run's outcome. */
export async function startCloneRun(
  input: ProjectCloneInput,
  context: CloneContext,
): Promise<{ ok: true; cloneId: string } | { ok: false; error: string }> {
  input = { ...input, parentDir: expandHome(input.parentDir) }
  const url = checkCloneUrl(input.url, context.protocols)
  if ('error' in url) return { ok: false, error: url.error }
  const name = input.name?.trim() || url.folder
  if (cloneFolderProblem(name)) return { ok: false, error: `${JSON.stringify(name)} can't be a folder name.` }
  if (!isAbsolute(input.parentDir)) return { ok: false, error: 'The parent folder must be an absolute path.' }
  if (!(await isDirectory(input.parentDir)))
    return { ok: false, error: `${input.parentDir} doesn't exist on this Node.` }
  const target = join(input.parentDir, name)
  const claims = [`folder:${target}`, ...(input.fillProjectId ? [`project:${input.fillProjectId}`] : [])]
  if (claimed.has(claims[0]!)) return { ok: false, error: `A clone into ${target} is already running.` }
  if (claims[1] && claimed.has(claims[1])) return { ok: false, error: 'This project is already being cloned.' }
  // Claimed before the folder check awaits, so a second call made meanwhile is refused above.
  for (const claim of claims) claimed.add(claim)
  if (!(await isFreeTarget(target))) {
    for (const claim of claims) claimed.delete(claim)
    return { ok: false, error: `${target} already exists and isn't empty.` }
  }

  prune()
  await removeAbandoned(input.parentDir)
  const cloneId = randomUUID()
  const run: Run = { startedAt: Date.now(), done: Promise.resolve() }
  run.done = inSlot(() => cloneAndRegister(cloneId, input, name, context))
    .catch((error: unknown): CloneResult => {
      const { message } = describeError(error)
      log.warn(`clone of ${input.url} failed: ${message}`)
      return { ok: false, error: message }
    })
    .then((result) => {
      run.result = result
      run.finishedAt = Date.now()
      for (const claim of claims) claimed.delete(claim)
    })
  runs.set(cloneId, run)
  return { ok: true, cloneId }
}

async function cloneAndRegister(
  cloneId: string,
  input: ProjectCloneInput,
  name: string,
  context: CloneContext,
): Promise<CloneResult> {
  shutdown.signal.throwIfAborted()
  const target = join(input.parentDir, name)
  // Beside the target, so the rename below never crosses a filesystem, and the target never holds
  // half a clone.
  const hidden = join(input.parentDir, `.${name}.acorn-clone-${cloneId}`)
  try {
    await gitOrThrow(['clone', '--quiet', '--no-recurse-submodules', '--', input.url, hidden], {
      cwd: input.parentDir,
      timeoutMs: CLONE_TIMEOUT_MS,
      signal: shutdown.signal,
      env: {
        // A redirect or a submodule can't switch to another transport. This wins over the same
        // variable in the Node's own environment.
        GIT_ALLOW_PROTOCOL: (context.protocols ?? CLONE_PROTOCOLS).join(':'),
        GIT_LFS_SKIP_SMUDGE: '1',
      },
    })
    // Windows can't rename onto an empty folder. rmdir refuses one that filled up meanwhile.
    await rmdir(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await rename(hidden, target)
  } catch (error) {
    await rm(hidden, { recursive: true, force: true })
    throw error
  }
  try {
    return { ok: true, projectId: await register(target, input, context) }
  } catch (error) {
    // The folder stays: it holds a complete clone, and a row may already point at it.
    return {
      ok: false,
      error: `Cloned into ${target}, but couldn't add it as a project: ${describeError(error).message} Add the folder as a project, or delete it and clone again.`,
    }
  }
}

async function register(target: string, input: ProjectCloneInput, context: CloneContext): Promise<string> {
  // Leave to manage projects isn't leave to run their code, so a loaded plugin's clone is never trusted.
  const trusted = context.holder === undefined ? input.trusted : false
  let projectId: string
  if (input.fillProjectId) {
    const filled = await updateProjectRef(
      context.db,
      input.fillProjectId,
      { ...input.fields, path: target },
      context.holder,
    )
    if (!filled) throw new Error('The project this clone was for no longer exists.')
    projectId = filled.id
  } else {
    const created = await createProject(
      context.db,
      { path: target, name: input.name, workspaceId: input.workspaceId, trusted },
      context.ownerId,
    )
    if (!created.ok) throw new Error(created.reason)
    projectId = created.project.id
    if (input.fields) await updateProjectRef(context.db, projectId, input.fields, context.holder)
  }
  // The filled placeholder, or a row that already named this empty folder, was trusted for whatever
  // used to be there.
  if (trusted === false)
    await context.db.update(schema.projects).set({ trusted: false }).where(eq(schema.projects.id, projectId))
  return projectId
}

/** The run's state, after waiting up to `waitMs`, capped at CLONE_RUN_WAIT_MS, for it to finish. */
export async function cloneRunState(cloneId: string, waitMs: number): Promise<CloneRun> {
  prune()
  const run = runs.get(cloneId)
  if (!run) return { state: 'none' }
  const wait = Math.min(Math.max(waitMs, 0), CLONE_RUN_WAIT_MS)
  if (!run.result && wait > 0) {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([run.done, new Promise((resolve) => (timer = setTimeout(resolve, wait)))])
    clearTimeout(timer)
  }
  return run.result
    ? { state: 'finished', result: run.result }
    : { state: 'running', elapsedMs: Date.now() - run.startedAt }
}

/** Stops every clone, running or queued, when the Node shuts down, and waits while each one fails and
 *  deletes its hidden folder. */
export async function stopCloneRuns(): Promise<void> {
  shutdown.abort()
  await Promise.all([...runs.values()].map((run) => run.done))
}
