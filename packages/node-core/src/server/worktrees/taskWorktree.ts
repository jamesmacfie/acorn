import { taskScripts } from '../taskScripts/service'
// Task-to-checkout/worktree resolution shared by every privileged node surface. The task
// ID, never a renderer-supplied absolute path, is the capability; paths are re-derived from the
// database on every call.
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readdir, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { and, eq, isNotNull } from 'drizzle-orm'
import type { AppDatabase } from '../db'
import { schema } from '../db'
import type { TaskStatus } from '@acorn/protocol/task.ts'
import type { ProjectWorktree } from '@acorn/protocol/api.ts'
import { slugifyBranch } from '@acorn/protocol/branch.ts'
import { loadRepoConfig, type LayoutRecipe, type RunTarget } from '../projects/runConfig'
import { getProject, githubFacet, projectRepository, type ProjectRow } from '../projects/projects'
import { changeRequestFetch, changeRequestName, primaryChangeRequest } from '../core/changeRequests'
import { gitText } from '../core/git'
import { readRepoConfigSnapshot, type RepoConfigSnapshot } from '../projects/repoConfigSnapshot'
import {
  asideOriginal,
  copyWorktreeFiles,
  deleteAside,
  ensureWorktree,
  isDeletingAside,
  isDetachedWorktree,
  listWorktrees,
  staleWorktreeReason,
  worktreeBranch,
  worktreePorcelain,
} from './worktrees'
import { isTaskArchiving } from './archiveGate'
import { checkoutAdmissionFor } from '../core/checkoutAdmission'
import { broadcastTasksChanged } from '../notify'
import {
  admitTaskHead,
  noticeTaskHead,
  pruneTaskHeads,
  resetTaskHeads,
  retireTaskHead,
  taskHeadScope,
} from './taskHeadObserver'
import { invalidateWorktreeStatus, setWorktreeStatusCeiling } from './worktreeStatus'
import { runHook } from '../pluginHost/hooks'
import { BridgeError } from '../bridge'
import { createLogger, describeError } from '../telemetry/logger'

const log = createLogger('worktrees')

// Set once at boot by `bootNode`, to the data root's worktrees folder (docs/workspaces-and-tasks.md).
let worktreesRoot = ''
export const setWorktreesRoot = (dir: string): void => {
  resetTaskHeads()
  setWorktreeStatusCeiling(dir)
  worktreesRoot = dir
}
export const getWorktreesRoot = (): string => worktreesRoot

// Worktree folders stay named after GitHub's owner and name where a project has them, because a live
// worktree can't be moved and new ones should sit beside it.
export function projectWorktreeIdentity(project: ProjectRow): { owner: string; repo: string } {
  const github = githubFacet(projectRepository(project))
  return { owner: github?.owner ?? 'p', repo: github?.name ?? slugifyProjectName(project.name) }
}

export const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

// The only renderer-supplied absolute path accepted by terminal creation is a base-checkout
// candidate. Keep its narrow validation named and tested at the privileged boundary.
export const rendererBaseCheckout = (cwd: string | undefined): string | undefined =>
  cwd && isAbsolute(cwd) && isDir(cwd) ? cwd : undefined

export type TaskRow = typeof schema.tasks.$inferSelect

// The plugin-facing projection of a task: docs/plugins/activation.md § Activation covers why CoreServices
// hands back TaskRef rather than the database row, and why it carries only the fields plugins need.
export type TaskRef = {
  id: string
  title: string
  projectId: string
  // null runs in the project root; non-null names an isolated worktree branch
  // (docs/workspaces-and-tasks.md § Task).
  branch: string | null
  skipSetup: boolean
  // null until the worktree is first created; a plugin that needs the path calls
  // `tasks.root(taskId)` instead of reading this field directly.
  worktreePath: string | null
  pullNumber: number | null
}

export function toTaskRef(row: TaskRow): TaskRef {
  return {
    id: row.id,
    title: row.title,
    projectId: row.projectId,
    branch: row.branch,
    skipSetup: row.skipSetup,
    worktreePath: row.worktreePath,
    pullNumber: row.pullNumber,
  }
}

// The columns `toTaskRef` reads, as a select shape: `tasks.active()` returns refs, and selecting the
// whole row only to throw eight columns away would be the projection lying about what it costs.
export const TASK_REF_COLUMNS = {
  id: schema.tasks.id,
  title: schema.tasks.title,
  projectId: schema.tasks.projectId,
  branch: schema.tasks.branch,
  skipSetup: schema.tasks.skipSetup,
  worktreePath: schema.tasks.worktreePath,
  pullNumber: schema.tasks.pullNumber,
} as const

export const loadTask = async (db: AppDatabase, id: string): Promise<TaskRow | undefined> => {
  const [t] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, id))
  return t
}

// Startup context injection toggle: opt-out, so an absent preference means on. The key mirrors
// PrefKeys.startupContextInjection; the client's constants can't be imported here, so it is a
// literal string.
export const contextInjectionEnabled = async (db: AppDatabase, userId: string): Promise<boolean> => {
  const [row] = await db
    .select()
    .from(schema.prefs)
    .where(and(eq(schema.prefs.userId, userId), eq(schema.prefs.key, 'startup_context_injection')))
    .limit(1)
  return row?.value !== 'false'
}

// The project's linked worktrees that no active task points at, which a new task may attach to.
// Both the list route and task creation ask this, so a client can only attach what git itself
// reports for the project's checkout.
export async function unclaimedWorktrees(db: AppDatabase, project: ProjectRow): Promise<ProjectWorktree[]> {
  if (project.vcs !== 'git' || !project.path || !isDir(project.path)) return []
  const identity = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return resolve(path)
    }
  }
  const claimed = (
    await db
      .select({
        id: schema.tasks.id,
        status: schema.tasks.status,
        worktreePath: schema.tasks.worktreePath,
        projectId: schema.tasks.projectId,
        branch: schema.tasks.branch,
      })
      .from(schema.tasks)
  ).filter((row) => row.status === 'active' || isTaskArchiving(row.id))
  const taken = new Set(claimed.filter((row) => row.worktreePath).map((row) => identity(row.worktreePath!)))
  // A project-folder task has no stored worktree path. Its mapped project may itself be a linked
  // checkout, and another project alias can point at the same checkout.
  for (const row of claimed.filter((item) => !item.worktreePath && item.branch === null)) {
    const owner = await getProject(db, row.projectId)
    if (owner?.path) taken.add(identity(owner.path))
  }
  const roster = await listWorktrees(project.path)
  const repository = await gitText(['rev-parse', '--git-common-dir'], { cwd: project.path, timeoutMs: 10_000 })
  const reserved = new Set<string>()
  for (const row of claimed.filter((item) => !item.worktreePath && item.branch)) {
    const owner = await getProject(db, row.projectId)
    if (!owner?.path || owner.vcs !== 'git') continue
    try {
      const other = await gitText(['rev-parse', '--git-common-dir'], { cwd: owner.path, timeoutMs: 10_000 })
      if (identity(resolve(owner.path, other)) === identity(resolve(project.path, repository)))
        reserved.add(row.branch!)
    } catch {
      /* An unavailable project cannot claim this Git registration. */
    }
  }
  return roster.filter((wt) => {
    try {
      return isDir(wt.path) && !taken.has(realpathSync(wt.path)) && !reserved.has(wt.branch)
    } catch {
      return false
    }
  })
}

// Live worktree status for every active task that has a worktree (docs/workspaces-and-tasks.md):
// dirty + changed-file count via git, and `missing` when the dir vanished (removed outside acorn).
// `only` narrows the roster before any Git runs, for a caller entitled to one task rather than all of
// them. Filtering here rather than at the route matters twice: the answer carries absolute worktree
// paths, which is a layout disclosure, and each row costs a `git status`, so a confined caller polling
// this would otherwise make the node do work for tasks it may not see.
export async function computeTaskStatuses(db: AppDatabase, only?: (taskId: string) => boolean): Promise<TaskStatus[]> {
  const scope = taskHeadScope()
  const all = await db
    .select({ id: schema.tasks.id, projectId: schema.tasks.projectId, worktreePath: schema.tasks.worktreePath })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.status, 'active'), isNotNull(schema.tasks.worktreePath)))
  const visible = all.filter((row) => !isTaskArchiving(row.id))
  pruneTaskHeads(new Set(visible.map((row) => row.id)), scope)
  const rows = only ? visible.filter((row) => only(row.id)) : visible
  const generations = rows.map((row) => admitTaskHead(row.id, scope))

  // `git status` is async but still CPU/disk work. An unbounded Promise.all would make every task start
  // a process at once, producing a periodic resource spike that grows with the task roster.
  const results = new Array<TaskStatus>(rows.length)
  let next = 0
  const worker = async () => {
    while (next < rows.length) {
      const index = next++
      const row = rows[index]!
      const path = row.worktreePath!
      if (!isDir(path)) {
        retireTaskHead(row.id, generations[index]!)
        invalidateWorktreeStatus(path)
        results[index] = {
          taskId: row.id,
          worktreePath: path,
          dirty: false,
          dirtyCount: 0,
          missing: true,
          branch: null,
          head: null,
        }
        continue
      }
      const { dirty, count, branch, head } = await worktreePorcelain(path)
      results[index] = { taskId: row.id, worktreePath: path, dirty, dirtyCount: count, missing: false, branch, head }
      noticeTaskHead(row.id, generations[index]!, row.projectId, branch, head, dirty)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker))
  return results
}

// Startup reconciliation (docs/workspaces-and-tasks.md): finish or undo archives the last run left
// set aside, then flag any persisted worktree whose directory is gone (manual rm) as needing repair.
// The rail/footer surface `missing` live; this just logs at boot. It checks folders without Git,
// because a `git status` per worktree here holds up the agents cleanup that runs next. The client's
// first status read starts those runs.
export async function reconcileWorktrees(db: AppDatabase): Promise<void> {
  await sweepAsideWorktrees(db)
  const missing = db
    .select({ id: schema.tasks.id, worktreePath: schema.tasks.worktreePath })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.status, 'active'), isNotNull(schema.tasks.worktreePath)))
    .all()
    .filter((row) => !isTaskArchiving(row.id) && !isDir(row.worktreePath!))
  if (missing.length)
    log.warn(
      `${missing.length} task worktree(s) missing on disk (needs repair): ${missing.map((m) => m.worktreePath).join(', ')}`,
    )
}

// A folder archive set aside (`setWorktreeAside`) whose task is still active was never archived: the
// Node stopped between the rename and the database write. It goes back where it was. Any other is
// left from an archive that finished, and is deleted.
//
// shortcut: a Node that stopped between archiving and `git worktree prune` leaves git's record, and
// restoring that task fails until a prune runs. Prune each project here if that ever shows up.
async function sweepAsideWorktrees(db: AppDatabase): Promise<void> {
  if (!worktreesRoot) return
  let names: string[]
  try {
    names = await readdir(worktreesRoot)
  } catch {
    return // No worktrees folder yet.
  }
  const active = new Map(
    db
      .select({ id: schema.tasks.id, worktreePath: schema.tasks.worktreePath })
      .from(schema.tasks)
      .where(and(eq(schema.tasks.status, 'active'), isNotNull(schema.tasks.worktreePath)))
      .all()
      .map((row) => [resolve(row.worktreePath!), row.id]),
  )
  for (const name of names) {
    const aside = join(worktreesRoot, name)
    const original = asideOriginal(aside)
    if (!original || isDeletingAside(aside)) continue
    const owner = active.get(resolve(original))
    if (!owner) {
      deleteAside(aside)
      continue
    }
    if (isTaskArchiving(owner)) continue
    if (existsSync(original)) {
      log.warn(`kept ${aside}: its task is active and ${original} exists, so it can't go back`)
      continue
    }
    try {
      await rename(aside, original)
      log.info(`put ${original} back: its task was never archived`)
    } catch (error) {
      log.warn(`could not put ${original} back: ${describeError(error).message}`)
    }
  }
}

// Repo / branch / PR context for a session, derived through the taskId → tasks join
// (docs/workspaces-and-tasks.md). The session row does not denormalize repo/pull; this is the single read.
export function taskContext(
  t: TaskRef | undefined,
  github?: { owner: string; name: string } | null,
): { repo?: { owner: string; name: string }; pull?: { number: number } } {
  if (!t) return {}
  return {
    repo: github ?? undefined,
    pull: t.pullNumber != null ? { number: t.pullNumber } : undefined,
  }
}

export async function projectForTask(db: AppDatabase, t: Pick<TaskRef, 'projectId'>): Promise<ProjectRow | null> {
  return getProject(db, t.projectId)
}

// The task's worktree must still be a live worktree ON the task's branch. Throws rather than
// degrading: every path that resolves a cwd is about to run something in it.
function assertOnBranch(path: string, branch: string): void {
  const on = worktreeBranch(path)
  if (on !== branch) throw new BridgeError(409, 'worktree-stale', staleWorktreeReason(path, branch, on))
}

// For a worktree the task already owns, HEAD is the fact and the task row follows it. Work that
// needs two pull requests switches branch inside the one worktree, and the task has to keep working
// across that, so a live worktree on another branch updates `tasks.branch` rather than refusing.
// The column is not decoration: it is the head a pull request opens from and the ACORN_BRANCH every
// process reads, so leaving it behind makes those lie about the tree on disk.
//
// A live worktree on a detached HEAD keeps the recorded branch and keeps running. The task's own agent
// leaves it that way when it runs `git checkout <sha>` to test older code, and refusing would lock
// the task's chat out of the one tree that can switch it back. There is no branch to adopt, and a
// null branch means something else here (run in the project root), so the row stays as it is.
//
// A directory that is no longer a live worktree still refuses.
//
// The directory keeps the name it was created under, since the path is persisted and only rederived
// from the branch when there is no worktree yet.
async function adoptBranch(db: AppDatabase, t: TaskRef, path: string, branch: string): Promise<void> {
  const on = worktreeBranch(path)
  if (!on && isDetachedWorktree(path)) return
  if (!on) throw new BridgeError(409, 'worktree-stale', staleWorktreeReason(path, branch, on))
  if (on === branch) return
  await db.update(schema.tasks).set({ branch: on, updatedAt: Date.now() }).where(eq(schema.tasks.id, t.id))
  log.info(`task ${t.id} adopted branch '${on}' from ${path}, was '${branch}'`)
  // Same event worktree creation uses: consumers re-read the task row (docs/plugins/events.md § Hearing a
  // core event).
  broadcastTasksChanged({ taskId: t.id })
}

const inflightCreates = new Map<string, Promise<{ cwd: string; isWorktree: boolean; created: boolean }>>()

// Archive claims the task first, then awaits any creator that passed the gate before the claim. A
// creator checks the gate again after its initial database reads, so none can enter after this wait.
export async function waitForTaskWorktreeCreation(taskId: string): Promise<void> {
  await inflightCreates.get(taskId)?.catch(() => undefined)
}

export async function resolveTaskCwd(
  db: AppDatabase,
  t: TaskRef | undefined,
  _baseCheckout: string | undefined,
): Promise<{ cwd: string; isWorktree: boolean; created: boolean }> {
  if (t && isTaskArchiving(t.id)) throw new BridgeError(409, 'task-archiving', 'Task archive is in progress.')
  const project = t ? await projectForTask(db, t) : null
  const projectRoot = project?.path && isDir(project.path) ? project.path : undefined
  // The project row is authoritative. `baseCheckout` remains in the seam for callers compiled against
  // the pre-project API, but accepting it here would let a renderer steer a project with a null/moved
  // path into an arbitrary folder.
  const checkout = projectRoot
  if (!t || !checkout) return { cwd: homedir(), isWorktree: false, created: false }
  // projectForTask awaited above. Recheck so an archive that claimed the task during that read wins
  // before this call can reuse or create a worktree.
  if (isTaskArchiving(t.id)) throw new BridgeError(409, 'task-archiving', 'Task archive is in progress.')
  // Branchless tasks never use a persisted worktree: they run in the project root.
  if (!t.branch || project?.vcs !== 'git') return { cwd: checkout, isWorktree: false, created: false }
  // A creation is unfinished until its copy and hooks are, though its folder and `worktreePath` exist
  // sooner. Reads join it rather than take the folder, so nothing starts in a tree setup hasn't claimed.
  const inflight = inflightCreates.get(t.id)
  if (inflight) {
    const { prepareTask } = await import('./preparationTelemetry')
    return prepareTask(t.id, true, () => inflight)
  }
  if (t.worktreePath && isDir(t.worktreePath)) {
    const isProjectRoot = !!projectRoot && resolve(t.worktreePath) === resolve(projectRoot)
    // Verify rather than assume before handing a persisted path back (docs/workspaces-and-tasks/worktrees.md §
    // Worktrees and setup).
    if (!isProjectRoot) await adoptBranch(db, t, t.worktreePath, t.branch)
    return { cwd: t.worktreePath, isWorktree: !isProjectRoot, created: false }
  }
  const branch = t.branch
  const create = import('./preparationTelemetry').then(({ prepareTask, prepareWorktreePhase }) =>
    prepareTask(t.id, false, async () => {
      const { owner, repo } = projectWorktreeIdentity(project!)
      const changeRequest = await primaryChangeRequest(db, t.id)
      const head = changeRequest && {
        number: changeRequest.number,
        ...changeRequestFetch(changeRequest, branch),
        name: changeRequestName(changeRequest),
      }
      const admission = checkoutAdmissionFor(db)
      const wt = await ensureWorktree(
        worktreesRoot,
        checkout,
        owner,
        repo,
        branch,
        head ?? null,
        admission && ((action) => admission.admitWork(t.id, action)),
      )
      // Falling back to the project root here would put the task in the main checkout, on whatever
      // branch the user last left it, silently, and typically alongside whatever other task lives there.
      // The failures that reach this line (git refusing a branch already checked out in another
      // worktree, a stale directory) are all ones the user has to act on, so say so instead.
      if (!wt.ok) throw new BridgeError(409, 'worktree-unavailable', wt.reason)
      await prepareWorktreePhase('worktree.validate', async () => assertOnBranch(wt.path, branch))
      // Setup is marked before the row names the worktree. A write admitted on the new checkout then
      // sees setup starting, and never finds the checkout with nothing claiming it.
      const scripts = taskScripts(db)
      if (wt.created) {
        scripts.newGeneration(t.id)
        const setup = await projectSetup(db, t.projectId)
        scripts.prepareSetup(
          t.id,
          setup.script,
          t.skipSetup
            ? 'user_skipped'
            : setup.trigger === 'off'
              ? 'disabled'
              : !setup.script?.trim()
                ? 'not_configured'
                : undefined,
        )
      }
      await db
        .update(schema.tasks)
        .set({ worktreePath: wt.path, updatedAt: Date.now() })
        .where(eq(schema.tasks.id, t.id))
      // The task row just gained a worktree, and archive already announces losing one, so "worktree
      // created / removed" folds into `tasks:changed`: a consumer re-reads `worktreePath`
      // (docs/plugins/events.md § Hearing a core event).
      broadcastTasksChanged({ taskId: t.id })
      if (wt.created) {
        await prepareWorktreePhase('files.copy', () => copyConfiguredFiles(project!.trusted, checkout, wt.path))
        // Awaited, not fired and forgotten: `core:worktree-created` admits the setup process before the
        // next terminal opens. This awaits spawning, not completion; callers read task scripts for
        // completion. The chain runner bounds each handler, so an interceptor that hangs delays this by
        // its own timeout and no longer.
        await prepareWorktreePhase('setup.admit', () =>
          runHook('core:worktree-created', { taskId: t.id, path: wt.path }),
        )
        // No process owner accepted the admission (disabled/unavailable hook).
        const pending = scripts.select(t.id, 'setup')
        if (pending.state === 'starting' && pending.attemptId)
          scripts.report(
            { attemptId: pending.attemptId, generation: pending.generation },
            { type: 'failed', reason: 'spawn_failed' },
          )
      }
      return { cwd: wt.path, isWorktree: true, created: wt.created }
    }),
  )
  inflightCreates.set(t.id, create)
  try {
    return await create
  } finally {
    inflightCreates.delete(t.id)
  }
}

// The on-disk root the editor/local-git panes operate on: the task's worktree (created lazily,
// like the terminal), or null if the repo has no mapped checkout yet. Re-derived per call so
// the task id, not a renderer-supplied absolute path, is the capability.
export async function taskRoot(db: AppDatabase, taskId: string): Promise<string | null> {
  const t = await loadTask(db, taskId)
  // Archived tasks retain their rows for history. They must not recreate the worktree that archive
  // removed, and an active row claimed by archive must stop serving filesystem reads immediately.
  if (!t || t.status !== 'active' || isTaskArchiving(taskId)) return null
  const project = await projectForTask(db, t)
  const baseCheckout = project?.path && isDir(project.path) ? project.path : undefined
  if (!baseCheckout) return null
  // Callers of this treat null as "no worktree yet" and degrade cleanly, so a stale or unavailable
  // worktree becomes null here rather than an exception through every editor/changes/db read. The
  // loud path is the one that spawns a session in it.
  try {
    const { cwd } = await resolveTaskCwd(db, t, baseCheckout)
    return resolve(cwd)
  } catch (e) {
    log.warn(`no usable worktree for task ${taskId} - ${describeError(e).message}`)
    return null
  }
}

// Execution cannot degrade to "no root" after a worktree failure: agents and workflows need the
// actual cause so they can refuse to run without claiming the project's checkout is unmapped.
export async function requireTaskRoot(db: AppDatabase, taskId: string): Promise<string> {
  const t = await loadTask(db, taskId)
  if (!t || t.status !== 'active' || isTaskArchiving(taskId)) throw new Error('The task is not active.')
  const project = await projectForTask(db, t)
  const baseCheckout = project?.path && isDir(project.path) ? project.path : undefined
  if (!baseCheckout) throw new Error('The task has no mapped checkout.')
  const { cwd } = await resolveTaskCwd(db, t, baseCheckout)
  return resolve(cwd)
}

// The setup script and trigger configured for this project. 'off' never runs, 'created' pre-creates
// the worktree at task creation, and 'terminal' leaves creation lazy. The script runs once when the
// worktree is first created through the onWorktreeCreated hook. An untrusted project reads as 'off',
// so every automatic path records setup as skipped (docs/workspaces-and-tasks/projects.md § Untrusted
// projects).
export type SetupTrigger = 'off' | 'created' | 'terminal'
export async function projectSetup(
  db: AppDatabase,
  projectId: string,
): Promise<{ script: string | null; trigger: SetupTrigger }> {
  const project = await getProject(db, projectId)
  if (project?.trusted === false) return { script: null, trigger: 'off' }
  return {
    script: project?.setupScript ?? null,
    trigger: (project?.setupScriptTrigger as SetupTrigger | null) ?? 'terminal',
  }
}

// Copy files into a fresh worktree (docs/workspaces-and-tasks/worktrees.md § Worktrees and setup): read the
// config from the source checkout, since the entries are usually gitignored and only it has them.
// Warnings are logged, never thrown, so a failed copy never blocks worktree creation.
async function copyConfiguredFiles(trusted: boolean, checkout: string, worktreePath: string): Promise<void> {
  try {
    // `copy` is repo/user config only, so this layer needs nothing from the project row. An untrusted
    // project's committed list is left out (docs/workspaces-and-tasks/projects.md § Untrusted projects).
    const cfg = loadRepoConfig(trusted ? checkout : null, homedir(), {})
    if (!cfg.copy.length) return
    const res = copyWorktreeFiles(checkout, worktreePath, cfg.copy)
    for (const w of res.warnings) log.warn(w)
  } catch (e) {
    log.warn(`copy failed: ${describeError(e).message}`)
  }
}

async function workspaceIdForProject(db: AppDatabase, projectId: string): Promise<string | null> {
  const project = await getProject(db, projectId)
  return project?.workspaceId ?? null
}

// The task's workspace id, the scoping key the knowledge and harness surfaces use.
export async function workspaceIdFor(db: AppDatabase, taskId: string): Promise<string> {
  const t = await loadTask(db, taskId)
  if (!t) throw new Error('Task not found.')
  const workspaceId = await workspaceIdForProject(db, t.projectId)
  if (!workspaceId) throw new Error('Task has no project scope.')
  return workspaceId
}

// Merged run-target config + the cwd to run in (the task worktree, created lazily like a terminal).
export async function taskRunConfig(
  db: AppDatabase,
  taskId: string,
): Promise<
  | {
      targets: RunTarget[]
      cwd: string
      errors: { source: string; message: string }[]
      layouts: LayoutRecipe[]
      repoTargetIds: string[]
      repoConfigHash: string | null
    }
  | { error: string }
> {
  const t = await loadTask(db, taskId)
  if (!t) return { error: 'Task not found.' }
  const project = await projectForTask(db, t)
  const baseCheckout = project?.path && isDir(project.path) ? project.path : undefined
  if (!baseCheckout) return { error: 'No checkout mapped for this repo yet.' }
  let cwd: string
  try {
    ;({ cwd } = await resolveTaskCwd(db, t, baseCheckout))
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'No usable worktree for this task.' }
  }
  // Hash and parse the same captured bytes. A separate file read could select a command that
  // differs from the snapshot later checked by the trust gate.
  let snapshot: RepoConfigSnapshot | null
  try {
    snapshot = readRepoConfigSnapshot(cwd, project)
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Repository configuration could not be read safely.' }
  }
  const repoText = snapshot?.files.find((file) => file.path === '.acorn/config.toml')?.content ?? null
  const cfg = loadRepoConfig(
    cwd,
    homedir(),
    {
      devScript: project?.devScript,
      devRestartScript: project?.devRestartScript,
      runTargetsJson: project?.runTargets,
    },
    // An untrusted project's committed layer doesn't exist for it (docs/workspaces-and-tasks/projects.md
    // § Untrusted projects).
    project?.trusted === false ? null : repoText,
  )
  return {
    targets: cfg.runTargets,
    cwd,
    errors: cfg.errors,
    layouts: cfg.layouts,
    repoTargetIds: cfg.repoTargetIds,
    repoConfigHash: snapshot?.hash ?? null,
  }
}

function slugifyProjectName(name: string): string {
  return slugifyBranch(name) || 'project'
}
