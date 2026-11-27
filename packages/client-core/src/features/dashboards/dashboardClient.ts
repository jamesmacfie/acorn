import { createSignal } from 'solid-js'
import type { QueryClient } from '@tanstack/solid-query'
import type {
  DashboardDraft,
  DashboardContent,
  DashboardRevision,
  DashboardScope,
  PanelPlan,
} from '@acorn/protocol/dashboards.ts'
import type { DashboardRun } from '@acorn/dashboards-core/plan.ts'
import { writeJson } from '../../infra/node/apiClient'

export const dashboardDraftsKey = (nodeId: string, scope: DashboardScope) =>
  ['dashboard-drafts', nodeId, scope.workspaceId, scope.projectId ?? null] as const
export const publishedDashboardPanelKey = (
  nodeId: string,
  scope: DashboardScope,
  id: string,
  revision?: number,
  zone?: string,
) =>
  [
    'published-dashboard-panel',
    nodeId,
    scope.workspaceId,
    scope.projectId ?? null,
    id,
    revision ?? null,
    zone ?? null,
  ] as const

const [reportedChanges, setReportedChanges] = createSignal(0)
/** Counts reported plugin and account changes, for a dashboard cell that runs its own reads. */
export { reportedChanges }

const PANEL_RUN_KEYS: readonly unknown[] = ['published-dashboard-panel', 'dashboard-plan-run']

/** Refetches panels on one Node that read the given plugin or account: placed panels, and the plans an
 * agent's card or app draws. A panel with no data yet also refetches, because the change may be what it
 * was waiting for. */
export function invalidatePublishedPanels(
  client: QueryClient,
  nodeId: string,
  filter?: { pluginId?: string; connectionId?: string },
): Promise<void> {
  setReportedChanges((count) => count + 1)
  return client.invalidateQueries({
    predicate: (query) => {
      if (!PANEL_RUN_KEYS.includes(query.queryKey[0]) || query.queryKey[1] !== nodeId) return false
      const diagnostics = (query.state.data as DashboardRun | undefined)?.diagnostics
      return (
        !diagnostics ||
        ((!filter?.pluginId || diagnostics.plugins.includes(filter.pluginId)) &&
          (!filter?.connectionId || diagnostics.accounts.includes(filter.connectionId)))
      )
    },
  })
}

export function dashboardClient(nodeId: string, scope: DashboardScope) {
  const request = <T>(operation: string, body: object = {}, signal?: AbortSignal) =>
    writeJson<T>(`/v1/core/dashboards/${operation}`, {
      method: 'POST',
      nodeId,
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, operation, scope }),
    })
  return {
    list: (signal?: AbortSignal) => request<DashboardDraft[]>('list', {}, signal),
    get: (id: string, signal?: AbortSignal) => request<DashboardDraft>('get', { id }, signal),
    create: (content: PanelPlan) => request<DashboardDraft>('create', { content }),
    save: (id: string, expectedRevision: number, content: PanelPlan) =>
      request<DashboardDraft>('save', { id, expectedRevision, content }),
    validate: (content: PanelPlan) => request<{ problems: string[] }>('validate', { content }),
    publish: (id: string, expectedRevision: number) => request<DashboardRevision>('publish', { id, expectedRevision }),
    published: (id: string, revision?: number, signal?: AbortSignal) =>
      request<DashboardRevision>('published', { id, revision }, signal),
    run: (
      target: { kind: 'published'; id: string; revision?: number } | { kind: 'draft'; content: DashboardContent },
      mode: 'preview' | 'execution',
      viewerZone?: string,
      signal?: AbortSignal,
      evaluationTime?: number,
      inputs?: Record<string, unknown>,
    ) =>
      request<DashboardRun>(
        'run',
        {
          target,
          mode,
          viewerZone,
          ...(evaluationTime === undefined ? {} : { evaluationTime }),
          ...(inputs ? { inputs } : {}),
        },
        signal,
      ),
    delete: (id: string, expectedRevision: number) => request<{ ok: true }>('delete', { id, expectedRevision }),
  }
}

/** One dashboard's published revision. Built here rather than in a component, so the cached entry
 *  doesn't keep the panel or studio that last read it alive (docs/caching.md § Renderer query cache). */
export const dashboardRevisionOptions = (nodeId: string, workspaceId: string, dashboardId: string | undefined) => ({
  queryKey: ['dashboard-revision', nodeId, workspaceId, dashboardId],
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    dashboardClient(nodeId, { workspaceId }).published(dashboardId!, undefined, signal),
  staleTime: 30_000,
})
