import type { DataSourceDescription } from '@acorn/protocol/dataSources.ts'
import { sourceShape, type FieldSpec } from './sourceShape'

// One record per cost line: a share of a turn's bill by thread, model, piece, and tool
// (docs/managed-agents/cost-lines.md). Priced when read, as turns are.

const tokens = { kind: 'number', unit: 'tokens' } as const
const equals = { operators: ['eq' as const], sortable: false }

/** The pieces of a bill, shared by both cost sources. */
export const costPieceChoices: FieldSpec['choices'] = {
  kind: 'static',
  values: [
    { id: 'startup', label: 'Startup' },
    { id: 'you', label: 'Your prompts' },
    { id: 'acorn-context', label: 'Acorn context' },
    { id: 'tool', label: 'Tools' },
    { id: 'output', label: 'Replies' },
    { id: 'compaction', label: 'Compaction' },
    { id: 'other', label: 'Other' },
  ],
}

/** The token and price fields both cost sources end with. */
export const costFields: FieldSpec[] = [
  { key: 'requests', type: 'number', label: 'Requests', display: { kind: 'number' } },
  {
    key: 'calls',
    type: 'number',
    label: 'Tool calls',
    description: 'The tool calls the line covers. 0 for every piece but `tool`.',
    display: { kind: 'number' },
  },
  {
    key: 'inputTokens',
    type: 'number',
    label: 'Input tokens',
    description: 'Cache reads and writes included.',
    display: tokens,
  },
  { key: 'cacheReadTokens', type: 'number', label: 'Cache read tokens', display: tokens },
  { key: 'cacheWriteTokens', type: 'number', label: 'Cache write tokens', display: tokens },
  { key: 'outputTokens', type: 'number', label: 'Output tokens', display: tokens },
  {
    key: 'costUsd',
    type: 'number',
    nullable: true,
    label: 'Cost',
    description: "The tokens at the model's API price from your pricing preferences, or null for a model with none.",
    display: { kind: 'number', unit: 'USD' },
  },
]

const costLineShape = sourceShape([
  { key: 'turnId', type: 'string', label: 'Turn', query: equals },
  { key: 'sessionId', type: 'string', label: 'Session', query: equals },
  { key: 'taskId', type: 'string', label: 'Task', query: equals },
  { key: 'projectId', type: 'string', nullable: true, label: 'Project', query: equals },
  { key: 'provider', type: 'string', label: 'Provider' },
  {
    key: 'completedAt',
    type: 'number',
    label: 'Turn finished',
    display: { kind: 'datetime', role: 'updated' },
    query: { operators: ['gt', 'gte', 'lt', 'lte'], sortable: true },
  },
  {
    key: 'thread',
    type: 'string',
    label: 'Thread',
    description: "`main` for the session's own thread, else the subagent's ID.",
  },
  { key: 'parentThread', type: 'string', nullable: true, label: 'Parent thread' },
  { key: 'role', type: 'string', label: 'Role', description: '`main`, or the kind of subagent, such as Explore.' },
  { key: 'model', type: 'string', label: 'Model' },
  { key: 'piece', type: 'string', label: 'Piece', choices: costPieceChoices },
  { key: 'tool', type: 'string', nullable: true, label: 'Tool', description: 'The tool a `tool` piece paid for.' },
  ...costFields,
])

export const costLineSourceDescription: DataSourceDescription = {
  revision: '1',
  ...costLineShape,
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  parameterFields: [],
  operations: { query: true, options: false, details: false, incremental: false, groups: ['all'] },
  coverage: {
    kind: 'events',
    retention: 'Until the owning task is deleted. Claude lines need the transcript, which Claude Code keeps 30 days',
    complete: false,
  },
  consistency:
    "One record per turn, thread, model, piece, and tool. A turn's lines add up to its requests' tokens. Cost is priced at read time from your pricing preferences and can differ from the cost the provider reported.",
  targets: [{ kind: 'agents.session' }],
}
