import { describe, expect, it } from 'vitest'
import type { PanelPlan } from '@acorn/protocol/dashboards.ts'
import type { DataSourceDescription } from '@acorn/protocol/dataSources.ts'
import type { Integration } from '@acorn/protocol/api.ts'
import { defaultInputBindings, type CatalogSource } from '../dataSources/sourceEntries'
import { panelRegion } from './region'
import { inWorkspace, placeRegionDefaults } from './regionDefaults'
import { checkedStarters } from './studio/inspectors'

// A starter on `costs:spend` that also reads `agents:turns`, the case the launcher leaves on the Node.
const starter = (title: string, kind: PanelPlan['view']['kind'] = 'list', own = 'costs:spend'): PanelPlan => ({
  version: 2,
  title,
  time: { zone: 'UTC', mode: 'viewer', weekStart: 'monday' },
  sources: [own, 'agents:turns'].map((key, index) => {
    const [pluginId, sourceId] = key.split(':') as [string, string]
    return {
      id: `s${index}`,
      label: key,
      role: index ? ('lookup' as const) : ('primary' as const),
      reference: {
        kind: 'inline' as const,
        bindings: {},
        content: {
          name: key,
          parameters: { type: 'object' as const, properties: {}, additionalProperties: false },
          sourceParameters: {},
          query: { source: { pluginId, sourceId }, scope: { parameters: {} }, sort: [] },
        },
      },
    }
  }),
  columns: [{ id: 'title', label: 'Title', type: 'text', bind: { s0: { field: '/title' } } }],
  stages: [],
  view: { kind },
})

const description = (plans: PanelPlan[]): DataSourceDescription =>
  ({
    revision: '1',
    schema: { type: 'object', properties: { title: { type: 'string' } } },
    fields: [{ pointer: '/title', label: 'Title', origin: 'declared' }],
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    parameterFields: [],
    operations: { query: true, options: false, details: false, incremental: false, groups: ['all'] },
    starterPlans: plans,
  }) as unknown as DataSourceDescription

const catalogSource = (key: string, extra: Partial<CatalogSource> = {}): CatalogSource => {
  const [pluginId, sourceId] = key.split(':') as [string, string]
  return { pluginId, sourceId, name: key, singular: 'Row', plural: 'Rows', identityScope: 'row', ...extra }
}
// `costs:spend` derives from `agents:turns`, which needs no account, as the cost explorer's sources do.
// `github:pulls` has one usable account, and `linear:issues` two.
const CATALOG: CatalogSource[] = [
  catalogSource('costs:spend', { inputs: { turns: { source: 'agents:turns', label: 'Agent turns' } } }),
  catalogSource('agents:turns'),
  catalogSource('github:pulls', { providerId: 'github' }),
  catalogSource('linear:issues', { providerId: 'linear' }),
]
const CONNECTIONS = [
  { id: 'work', providerId: 'github', name: 'Work', label: 'GitHub', status: 'connected' },
  { id: 'acme', providerId: 'linear', name: 'Acme', label: 'Linear', status: 'connected' },
  { id: 'beta', providerId: 'linear', name: 'Beta', label: 'Linear', status: 'connected' },
] as Integration[]

function ports(plans: PanelPlan[], options: { failing?: string; placed?: number } = {}) {
  const added: PanelPlan[] = []
  const described: unknown[] = []
  return {
    added,
    described,
    ports: {
      describe: async (query: unknown) => {
        described.push(query)
        return description(plans)
      },
      validate: async () => ({ problems: [] }),
      add: async (plan: PanelPlan) => {
        if (plan.title === options.failing) throw new Error('offline')
        added.push(plan)
      },
      placed: () => (options.placed ?? 0) + added.length,
      catalog: async () => CATALOG,
      connections: async () => CONNECTIONS,
    },
  }
}

const region = (declared: Parameters<typeof panelRegion>[1]) => panelRegion('costs', declared)

describe('placeRegionDefaults', () => {
  it('places the named starters in order, each reading the region workspace', async () => {
    const plans = [starter('By day'), starter('By tool'), starter('By piece')]
    const run = ports(plans)
    const placed = await placeRegionDefaults(
      region({
        sources: ['costs:spend', 'agents:turns'],
        max: 4,
        defaults: [
          { source: 'costs:spend', starter: 'By piece' },
          { source: 'costs:spend', starter: 'By day' },
        ],
      }),
      'w1',
      run.ports,
    )
    expect(placed).toEqual(['By piece', 'By day'])
    expect(run.described[0]).toMatchObject({ scope: { workspaceId: 'w1' } })
    for (const plan of run.added)
      for (const source of plan.sources)
        expect(source.reference.kind === 'inline' && source.reference.content.query.scope.workspaceId).toBe('w1')
  })

  it('skips a default the region refuses, one with no such starter, and one that fails, and stops at max', async () => {
    const plans = [starter('Board', 'board'), starter('One'), starter('Two'), starter('Three')]
    const run = ports(plans, { failing: 'One', placed: 2 })
    const placed = await placeRegionDefaults(
      region({
        sources: ['costs:spend', 'agents:turns'],
        views: ['list'],
        max: 3,
        defaults: [
          { source: 'costs:spend', starter: 'Board' },
          { source: 'costs:spend', starter: 'Missing' },
          { source: 'costs:spend', starter: 'One' },
          { source: 'costs:spend', starter: 'Two' },
          { source: 'costs:spend', starter: 'Three' },
        ],
      }),
      'w1',
      run.ports,
    )
    // Two panels were already there, so Two fills the region and Three never runs.
    expect(placed).toEqual(['Two'])
  })

  it("skips a default on a source the region doesn't allow", async () => {
    const run = ports([starter('By day')])
    // With no list, a region shows only its own plugin's sources.
    expect(
      await placeRegionDefaults(
        region({ max: 4, defaults: [{ source: 'agents:turns', starter: 'By day' }] }),
        'w1',
        run.ports,
      ),
    ).toEqual([])
    expect(run.described).toEqual([])
  })

  it('binds each default as the launcher binds the same starter picked by hand', async () => {
    const regionOf = (source: string) =>
      region({ sources: [source, 'agents:turns'], max: 4, defaults: [{ source, starter: 'By day' }] })
    // What the launcher's pick holds: the entry's account, and the derived source's default inputs.
    const byHand = async (key: string, connectionId?: string) => {
      const [pluginId, sourceId] = key.split(':') as [string, string]
      const source = CATALOG.find((candidate) => `${candidate.pluginId}:${candidate.sourceId}` === key)!
      const inputs = defaultInputBindings(source, CATALOG, CONNECTIONS)
      const scope = {
        workspaceId: 'w1',
        parameters: {},
        ...(connectionId ? { connectionId } : {}),
        ...(inputs ? { inputs } : {}),
      }
      const [plan] = await checkedStarters(
        description([starter('By day', 'list', key)]),
        { source: { pluginId, sourceId }, scope },
        async () => ({ problems: [] }),
      )
      return plan!.sources[0]!.reference
    }
    for (const [key, connectionId] of [['costs:spend'], ['github:pulls', 'work']] as const) {
      const run = ports([starter('By day', 'list', key)])
      expect(await placeRegionDefaults(regionOf(key), 'w1', run.ports)).toEqual(['By day'])
      expect(run.added[0]!.sources[0]!.reference).toEqual(await byHand(key, connectionId))
    }
    // The derived source's input is bound, so the panel draws with no account to choose.
    const derived = ports([starter('By day')])
    await placeRegionDefaults(regionOf('costs:spend'), 'w1', derived.ports)
    const reference = derived.added[0]!.sources[0]!.reference
    expect(reference.kind === 'inline' && reference.content.query.scope.inputs).toEqual({ turns: { parameters: {} } })
  })

  it('skips a default that would need an account chosen', async () => {
    const run = ports([starter('By day', 'list', 'linear:issues')])
    expect(
      await placeRegionDefaults(
        region({
          sources: ['linear:issues', 'agents:turns'],
          max: 4,
          defaults: [{ source: 'linear:issues', starter: 'By day' }],
        }),
        'w1',
        run.ports,
      ),
    ).toEqual([])
    expect(run.described).toEqual([])
  })

  it('moves every inline source onto the workspace, keeping its own parameters', () => {
    const plan = inWorkspace(starter('By day'), 'w9')
    expect(
      plan.sources.map((source) => source.reference.kind === 'inline' && source.reference.content.query.scope),
    ).toEqual([
      { parameters: {}, workspaceId: 'w9' },
      { parameters: {}, workspaceId: 'w9' },
    ])
  })
})
