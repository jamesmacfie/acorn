import type { PanelPlan } from '@acorn/protocol/dashboards.ts'
import type { DataSourceDescription, DataSourceQuery } from '@acorn/protocol/dataSources.ts'
import { createLogger } from '../../infra/telemetry/logger'
import { dataSourceQueryOptions } from '../dataSources/queries'
import { dashboardClient } from './dashboardClient'
import { addNewPanel } from './panelPublish'
import { panelsAt, type PlacementScope } from './persist'
import { regionAllows, regionAllowsSource, regionHasRoom, regionRefusal, type PanelRegion } from './region'
import { checkedStarters } from './studio/inspectors'

// A region's default panels, placed the first time it draws in a workspace with nothing stored for it
// (docs/dashboards/placements.md § Plugin regions). Loaded only then, by `PanelGrid`, after
// `claimRegionDefaults` has marked the board so no draw places them twice.

const log = createLogger('dashboards')

export type RegionDefaultPorts = {
  describe(query: Pick<DataSourceQuery, 'source' | 'scope'>): Promise<DataSourceDescription>
  validate(plan: PanelPlan): Promise<{ problems: string[] }>
  /** Publishes the plan as a new panel and places it in the region's next free slot. */
  add(plan: PanelPlan): Promise<unknown>
  /** How many panels the region shows now, for its `max`. */
  placed(): number
}

/** Every inline source of the plan reading `workspaceId`. The launcher moves only the starter's own
 *  source onto the picked scope, so a starter that also reads another source would read the Node. */
export const inWorkspace = (plan: PanelPlan, workspaceId: string): PanelPlan => ({
  ...plan,
  sources: plan.sources.map((entry) =>
    entry.reference.kind !== 'inline'
      ? entry
      : {
          ...entry,
          reference: {
            ...entry.reference,
            content: {
              ...entry.reference.content,
              query: {
                ...entry.reference.content.query,
                scope: { ...entry.reference.content.query.scope, workspaceId },
              },
            },
          },
        },
  ),
})

const inlineSources = (plan: PanelPlan): string[] =>
  plan.sources.flatMap((entry) =>
    entry.reference.kind === 'inline'
      ? [`${entry.reference.content.query.source.pluginId}:${entry.reference.content.query.source.sourceId}`]
      : [],
  )

/** Places the region's defaults in order and returns the titles placed. A default the region refuses,
 *  whose source has no starter by that title, or that fails to publish, is skipped. It stops at `max`. */
export async function placeRegionDefaults(
  region: PanelRegion,
  workspaceId: string,
  ports: RegionDefaultPorts,
): Promise<string[]> {
  const placed: string[] = []
  for (const entry of region.defaults ?? []) {
    if (!regionHasRoom(region, ports.placed())) break
    if (!regionAllowsSource(region, entry.source)) continue
    const split = entry.source.indexOf(':')
    const picked = {
      source: { pluginId: entry.source.slice(0, split), sourceId: entry.source.slice(split + 1) },
      scope: { workspaceId, parameters: {} },
    }
    try {
      const starters = await checkedStarters(await ports.describe(picked), picked, ports.validate)
      const starter = starters.find((candidate) => candidate.title === entry.starter)
      if (!starter) {
        log.warn(`${entry.source} has no starter panel called '${entry.starter}'`)
        continue
      }
      const plan = inWorkspace(starter, workspaceId)
      // Publishing checks the region again with the described field roles. This catches a refused
      // view or source before a draft exists.
      if (regionRefusal(region, plan.view.kind, { sources: inlineSources(plan) })) continue
      await ports.add(plan)
      placed.push(entry.starter)
    } catch (error) {
      log.warn(`could not place the default panel '${entry.starter}'`, error)
    }
  }
  return placed
}

/** The defaults through the path the Add panel launcher and the studio take: the source's description
 *  and starters, then `addNewPanel`, which publishes with the region's checks and places the panel. */
export function placeRegionDefaultsAt(
  scope: PlacementScope & { workspaceId: string },
  region: PanelRegion,
  publishing: Omit<Parameters<typeof addNewPanel>[0], 'plan' | 'placement'>,
): Promise<string[]> {
  const { nodeId, queryClient } = publishing
  return placeRegionDefaults(region, scope.workspaceId, {
    describe: (query) =>
      queryClient.fetchQuery(
        dataSourceQueryOptions(nodeId, { operation: 'describe', ...query }),
      ) as Promise<DataSourceDescription>,
    validate: (plan) => dashboardClient(nodeId, publishing.scope).validate(plan),
    add: (plan) => addNewPanel({ ...publishing, plan, placement: scope }),
    placed: () => panelsAt(scope).filter((panel) => regionAllows(region, panel)).length,
  })
}
