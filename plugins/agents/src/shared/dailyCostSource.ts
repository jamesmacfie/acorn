import type { PanelPlan } from '@acorn/protocol/dashboards.ts'
import type { DataSourceDescription } from '@acorn/protocol/dataSources.ts'
import { costFields, costPieceChoices } from './costLineSource'
import { after, sourceShape, starterSource } from './sourceShape'

// Cost lines summed in SQLite by project, the Node's local day, model, piece, and tool, so a
// workspace's month fits one read (docs/managed-agents/cost-lines.md).

const equals = { operators: ['eq' as const], sortable: false }

const dailyCostShape = sourceShape([
  { key: 'projectId', type: 'string', nullable: true, label: 'Project', query: equals },
  {
    key: 'day',
    type: 'string',
    label: 'Day',
    description: "The turns' finish date in the Node's own time zone, as YYYY-MM-DD.",
  },
  {
    key: 'dayStart',
    type: 'number',
    label: 'Day start',
    description: "The start of the day in the Node's own time zone, for charts by day.",
    display: { kind: 'datetime' },
  },
  {
    key: 'lastCompletedAt',
    type: 'number',
    label: 'Last turn finished',
    description: "When the group's last turn finished. A time filter reads the turns that finished in its range.",
    display: { kind: 'datetime', role: 'updated' },
    query: { operators: ['gt', 'gte', 'lt', 'lte'], sortable: true },
  },
  { key: 'provider', type: 'string', label: 'Provider' },
  { key: 'model', type: 'string', label: 'Model' },
  { key: 'piece', type: 'string', label: 'Piece', choices: costPieceChoices },
  { key: 'tool', type: 'string', nullable: true, label: 'Tool' },
  { key: 'turns', type: 'number', label: 'Turns', display: { kind: 'number' } },
  ...costFields,
])

const source = starterSource('daily-cost', 'Agent daily cost')
const column = (id: string, label: string, type: PanelPlan['columns'][number]['type'], unit?: string) => ({
  id,
  label,
  type,
  bind: { 'daily-cost': { field: `/${id}` } },
  ...(unit ? { unit } : {}),
})
const plan = (title: string, rest: Omit<PanelPlan, 'version' | 'title' | 'time' | 'sources'>): PanelPlan => ({
  version: 2,
  title,
  time: { zone: 'UTC', mode: 'viewer', weekStart: 'monday' },
  sources: [source],
  ...rest,
})
const thisMonth = after('/lastCompletedAt', {
  address: { from: 'context', name: 'calendar', boundary: 'startOfMonth' },
})
const cost = { id: 'cost', label: 'Cost', kind: 'sum' as const, column: 'costUsd' }

const dailyCostStarterPlans: PanelPlan[] = [
  plan('Spend by piece this month', {
    columns: [
      column('lastCompletedAt', 'Last turn finished', 'datetime'),
      column('piece', 'Piece', 'enum'),
      column('costUsd', 'Cost', 'number', 'USD'),
    ],
    stages: [thisMonth, { op: 'summarize', by: [{ column: 'piece' }], measures: [cost] }],
    sort: [{ column: 'cost', direction: 'desc' }],
    view: { kind: 'chart', shape: 'bar', x: 'piece', aggregate: 'sum', field: 'cost' },
  }),
  plan('Most costly tools this month', {
    columns: [
      column('lastCompletedAt', 'Last turn finished', 'datetime'),
      column('piece', 'Piece', 'enum'),
      column('tool', 'Tool', 'text'),
      column('costUsd', 'Cost', 'number', 'USD'),
    ],
    stages: [
      thisMonth,
      {
        op: 'filter',
        where: {
          kind: 'comparison',
          left: { address: { from: 'item', pointer: '/piece' } },
          operator: 'eq',
          right: { address: { from: 'literal', value: 'tool' } },
        },
      },
      { op: 'summarize', by: [{ column: 'tool' }], measures: [cost] },
    ],
    sort: [{ column: 'cost', direction: 'desc' }],
    view: { kind: 'chart', shape: 'bar', x: 'tool', aggregate: 'sum', field: 'cost' },
  }),
]

export const dailyCostSourceDescription: DataSourceDescription = {
  revision: '1',
  ...dailyCostShape,
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  parameterFields: [],
  operations: { query: true, options: false, details: false, incremental: false, groups: ['all'] },
  coverage: {
    kind: 'events',
    retention: 'Until the owning task is deleted. Claude lines need the transcript, which Claude Code keeps 30 days',
    complete: false,
  },
  starterPlans: dailyCostStarterPlans,
  consistency:
    'One record per project, local day, provider, model, piece, and tool, summed from the cost lines of the turns that finished that day. Cost is priced at read time from your pricing preferences.',
  targets: [],
}
