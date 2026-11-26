import type { Integration } from '@acorn/protocol/api.ts'
import type { PanelPlan } from '@acorn/protocol/dashboards.ts'
import type { DataSourceDescription, DataSourceQuery, DataSourceScope } from '@acorn/protocol/dataSources.ts'
import { integrationsOptions } from '../../infra/queries'
import { createLogger } from '../../infra/telemetry/logger'
import { dataSourceCatalogOptions, dataSourceQueryOptions } from '../dataSources/queries'
import {
  defaultInputBindings,
  sourceKey,
  unboundInputs,
  usableConnections,
  type CatalogSource,
} from '../dataSources/sourceEntries'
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
  /** The workspace's source catalog and the Node's accounts, which the launcher picks from too. */
  catalog(): Promise<readonly CatalogSource[]>
  connections(): Promise<readonly Integration[]>
}

/** The scope a person's pick of this source would have with no clicks, as the Add panel launcher builds
 *  it: the source's one usable account, and a derived source's inputs bound by `defaultInputBindings`.
 *  Undefined when the Node doesn't list the source, or a pick would still need the person to choose. */
export function defaultPickScope(
  key: string,
  sources: readonly CatalogSource[],
  connections: readonly Integration[],
  workspaceId: string,
): DataSourceScope | undefined {
  const source = sources.find((candidate) => sourceKey(candidate) === key)
  if (!source) return undefined
  const usable = usableConnections(connections, source.providerId)
  if (source.providerId && usable.length !== 1) return undefined
  const inputs = defaultInputBindings(source, sources, connections)
  const scope: DataSourceScope = {
    workspaceId,
    parameters: {},
    ...(source.providerId ? { connectionId: usable[0]!.id } : {}),
    ...(inputs ? { inputs } : {}),
  }
  return unboundInputs(source, scope, sources).length ? undefined : scope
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
 *  that would need an account chosen, whose source has no starter by that title, or that fails to
 *  publish, is skipped. It stops at `max`. */
export async function placeRegionDefaults(
  region: PanelRegion,
  workspaceId: string,
  ports: RegionDefaultPorts,
): Promise<string[]> {
  const placed: string[] = []
  let lists: Promise<[readonly CatalogSource[], readonly Integration[]]> | undefined
  for (const entry of region.defaults ?? []) {
    if (!regionHasRoom(region, ports.placed())) break
    if (!regionAllowsSource(region, entry.source)) continue
    const split = entry.source.indexOf(':')
    try {
      const [sources, connections] = await (lists ??= Promise.all([ports.catalog(), ports.connections()]))
      const scope = defaultPickScope(entry.source, sources, connections, workspaceId)
      if (!scope) {
        log.warn(`${entry.source} needs an account chosen, or isn't on this Node, so '${entry.starter}' is skipped`)
        continue
      }
      const picked = {
        source: { pluginId: entry.source.slice(0, split), sourceId: entry.source.slice(split + 1) },
        scope,
      }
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
    catalog: async () =>
      (
        await queryClient.fetchQuery(
          dataSourceCatalogOptions(nodeId, { workspaceId: scope.workspaceId, parameters: {} }),
        )
      ).sources,
    connections: async () => (await queryClient.fetchQuery(integrationsOptions(true))).integrations,
  })
}
