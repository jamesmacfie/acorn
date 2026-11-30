import type { QueryClient } from '@tanstack/solid-query'
import {
  integrationsRoute,
  projectsRoute,
  tasksRoute,
  workspaceExternalProjectsRoute,
  type IntegrationsResponse,
  type Project,
  type ProjectsResponse,
  type WorkspaceExternalProjectsResponse,
} from '@acorn/protocol/api.ts'
import {
  createTask,
  integrationsOptions,
  projectsOptions,
  readJson,
  refResolutionsOptions,
  scanContentRefs,
  tasksKey,
  tasksOptions,
  workspaceExternalProjectsOptions,
  type SourceContribution,
  type Task,
} from '@acorn/plugin-api/client'
import type { Integration } from '@acorn/protocol/api.ts'
import { pullRoute, type PullDetail } from '../shared/api'
import type { PullRef } from '../shared/pullRef'
import { branchReferenceCandidates } from '@acorn/change-request-ui/model'
import { pullDetailOptions } from './queries'

export type PullTaskTarget = PullRef & {
  projectId: string
  headRef: string
  skipSetup?: boolean
}

export const activeTaskForPull = (tasks: readonly Task[], projectId: string, pullNumber: number): Task | undefined =>
  tasks.find((task) => task.status === 'active' && task.projectId === projectId && task.pullNumber === pullNumber)

// Which connected Linear a PR body's `ENG-42` belongs to, or null when that can't be settled.
//
// A task link has to name one connection, because an issue key is only unique inside a workspace. One
// connected Linear answers it outright. With several, the repo's own project map decides: someone has
// already said which Linear projects this repo follows, and that is a better answer than the first
// connection in the list. A link may name this project or the whole workspace, so both count.
//
// Two mapped Linears, or none, still yields null and the task is created without the link. That is
// the honest outcome: a link pointing at the wrong workspace resolves to an issue that isn't the one
// in the PR.
export async function linearConnectionForProject(
  queryClient: QueryClient,
  projectId: string,
  linears: readonly Integration[],
): Promise<string | null> {
  return connectionForProject(
    projectId,
    linears,
    () => queryClient.ensureQueryData(projectsOptions(true)),
    (workspaceId) => queryClient.ensureQueryData(workspaceExternalProjectsOptions(workspaceId, true)),
  )
}

async function connectionForProject(
  projectId: string,
  linears: readonly Integration[],
  loadProjects: () => Promise<Project[]>,
  loadMappings: (workspaceId: string) => Promise<WorkspaceExternalProjectsResponse>,
): Promise<string | null> {
  if (linears.length <= 1) return linears[0]?.id ?? null
  const projects = await loadProjects().catch(() => [] as Project[])
  const workspaceId = projects.find((project) => project.id === projectId)?.workspaceId
  if (!workspaceId) return null
  const mapped = await loadMappings(workspaceId).catch(() => ({ projects: [] }))
  const connected = new Set(linears.map((connection) => connection.id))
  const candidates = new Set(
    mapped.projects
      .filter((row) => connected.has(row.integrationId) && (!row.projectId || row.projectId === projectId))
      .map((row) => row.integrationId),
  )
  return candidates.size === 1 ? [...candidates][0] : null
}

// The single PR → task workflow for both the repository PR list and related-PR tabs. Core owns the
// task write; GitHub owns how its pull identity, head branch, and linked references seed that write.
export async function promotePullToTask(queryClient: QueryClient, target: PullTaskTarget): Promise<Task> {
  const pullNumber = Number(target.number)
  if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new Error('Pull request number is invalid.')
  if (!target.headRef.trim()) throw new Error('The pull request has no head branch to create a task from.')

  const tasks = await queryClient.ensureQueryData(tasksOptions(true)).catch(() => [] as Task[])
  const existing = activeTaskForPull(tasks, target.projectId, pullNumber)
  if (existing) return existing

  const pull = await queryClient
    .ensureQueryData(pullDetailOptions(target.owner, target.repo, target.number, true))
    .then((detail) => detail.pull ?? undefined)
    .catch(() => undefined)
  const links = await linksForPull(queryClient, target, pull)
  const task = await createTask({
    origin: 'github-pr',
    projectId: target.projectId,
    // Without a title, core names the task "#42 widget", which says nothing about the work.
    ...(pull?.title.trim() ? { title: `#${pullNumber} ${pull.title.trim()}` } : {}),
    branch: target.headRef,
    pullNumber,
    links,
    skipSetup: target.skipSetup,
  })
  await queryClient.invalidateQueries({ queryKey: tasksKey })
  return task
}

// A task link needs an unambiguous connection. Both the direct PR action and the confirmation
// dialog derive links here, so they record the same references from the PR body and branch.
async function linksForPull(queryClient: QueryClient, target: PullTaskTarget, pull: PullDetail['pull'] | undefined) {
  const integrations = await queryClient.ensureQueryData(integrationsOptions(true)).catch(() => null)
  const linears = (integrations?.integrations ?? []).filter(
    (connection) => connection.providerId === 'linear' && connection.status === 'connected',
  )
  const linearId = await linearConnectionForProject(queryClient, target.projectId, linears)
  return linksFromPull(pull?.body, pull?.headRef ?? target.headRef, linearId)
}

async function linksFromPull(body: string | null | undefined, headRef: string | null, linearId: string | null) {
  if (!linearId) return []
  const fromBody = scanContentRefs([body])
    .filter((ref) => ref.providerId === 'linear')
    .map((ref) => ({ identifier: ref.item, url: ref.url }))
  // A branch like `jordan/sec-354-fix` names its ticket too. Those fragments are guesses, so only the
  // ones Linear confirms become links, the same rule the PR view's linked issues follow. A failed
  // lookup keeps the body's links rather than blocking the task.
  const named = new Set(fromBody.map((ref) => ref.identifier.toUpperCase()))
  const candidates = branchReferenceCandidates(headRef).filter((identifier) => !named.has(identifier))
  const fromBranch = candidates.length
    ? await refResolutionsOptions('linear', candidates)
        .queryFn()
        .catch(() => [])
    : []
  return [...fromBody, ...fromBranch.filter((issue) => candidates.includes(issue.identifier))].map(
    ({ identifier, url }) => ({
      connectionId: linearId,
      identifier,
      ref: { displayId: identifier, ...(url ? { url } : {}) },
    }),
  )
}

// The URL resolver already fetched the full detail. Prepare from that item and read only the
// connection metadata needed for its references; no second PR read or detached query cache.
async function linksForResolvedPull(pull: NonNullable<PullDetail['pull']>, projectId: string) {
  const integrations = await readJson<IntegrationsResponse>(integrationsRoute).catch(() => null)
  const linears = (integrations?.integrations ?? []).filter(
    (connection) => connection.providerId === 'linear' && connection.status === 'connected',
  )
  const linearId = await connectionForProject(
    projectId,
    linears,
    async () => (await readJson<ProjectsResponse>(projectsRoute)).projects,
    (workspaceId) => readJson<WorkspaceExternalProjectsResponse>(workspaceExternalProjectsRoute(workspaceId)),
  )
  return linksFromPull(pull.body, pull.headRef, linearId)
}

// A search hit, which is what a filtered PR list shows, carries no head branch. Without one the modal
// makes up a branch from the title, and that branch can't push to the pull request. So read the full
// pull first, the same way the list's own Create task does.
async function withHeadRef(pull: NonNullable<PullDetail['pull']>, projectId: string) {
  if (pull.headRef) return pull
  const { projects } = await readJson<ProjectsResponse>(projectsRoute)
  const github = projects.find((project) => project.id === projectId)?.github
  if (!github) return pull
  return (await readJson<PullDetail>(pullRoute(github.owner, github.name, pull.number))).pull ?? pull
}

/**
 * The source's promotion contract for the shared promote-to-task modal. Workflows opens it from
 * a pull request row (docs/workflows/starting-runs.md § Starting a run); Acorn links open it after
 * the content recogniser resolves a PR URL.
 *
 * There is no `attachToCurrentTask`: a pull request is recorded on the task
 * row as `pullNumber`, not as a link, so attaching one to somebody else's task is not a thing.
 */
export const githubPullPromotion: NonNullable<SourceContribution<NonNullable<PullDetail['pull']>>['promotion']> = {
  fromContentLink: async (target) => {
    if (
      target.kind !== 'pr' ||
      typeof target.owner !== 'string' ||
      typeof target.repo !== 'string' ||
      typeof target.number !== 'string'
    )
      return null
    const detail = await readJson<PullDetail>(pullRoute(target.owner, target.repo, target.number))
    return detail.pull
  },
  existingTask: async (target, projectId) => {
    const number = Number(target.number)
    if (target.kind !== 'pr' || !Number.isSafeInteger(number) || number <= 0) return undefined
    const tasks = await readJson<Task[]>(tasksRoute)
    return activeTaskForPull(tasks, projectId, number)
  },
  canPromote: (pull, context) => !!context.projectId && !!pull.headRef,
  prepare: async (item, context) => {
    const pull = await withHeadRef(item, context.projectId)
    return {
      origin: 'github-pr',
      projectId: context.projectId,
      title: pull.title,
      branch: pull.headRef ?? context.branch,
      pullNumber: pull.number,
      links: await linksForResolvedPull(pull, context.projectId),
    }
  },
  create: async (seed) => {
    const tasks = await readJson<Task[]>(tasksRoute).catch(() => [] as Task[])
    const existing = tasks.find(
      (task) => task.status === 'active' && task.projectId === seed.projectId && task.pullNumber === seed.pullNumber,
    )
    return existing ?? createTask(seed)
  },
}
