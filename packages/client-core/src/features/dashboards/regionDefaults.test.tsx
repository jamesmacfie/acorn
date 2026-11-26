import { describe, expect, it } from 'vitest'
import type { PanelPlan } from '@acorn/protocol/dashboards.ts'
import type { DataSourceDescription } from '@acorn/protocol/dataSources.ts'
import { panelRegion } from './region'
import { inWorkspace, placeRegionDefaults } from './regionDefaults'

// A starter on `costs:spend` that also reads `agents:turns`, the case the launcher leaves on the Node.
const starter = (title: string, kind: PanelPlan['view']['kind'] = 'list'): PanelPlan => ({
  version: 2,
  title,
  time: { zone: 'UTC', mode: 'viewer', weekStart: 'monday' },
  sources: ['costs:spend', 'agents:turns'].map((key, index) => {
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
