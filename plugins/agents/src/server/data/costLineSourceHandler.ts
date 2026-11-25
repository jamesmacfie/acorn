import { and, desc, inArray } from 'drizzle-orm'
import {
  createDataSourceHandler,
  DATA_READ_LIMIT,
  pageDataRecords,
  sqlDataFilters,
  withinDataBudget,
  type CoreServices,
  type PluginDatabase,
  type PluginFetchHandler,
} from '@acorn/plugin-api/node'
import { agentCostLines } from '../sessions/costLinesSchema'
import { costLineSourceDescription } from '../../shared/costLineSource'
import { agentUsageCost, type AgentPricingPreferences } from '../../shared/pricing'
import { AGENT_PANE_ID } from '../../shared/paneIdentity'
import { readAgentPricingPreferences } from '../pricingStore'
import { scopeTasks } from './scopeTasks'

const lines = agentCostLines

const fields = {
  time: { pointer: '/completedAt', column: lines.completedAt },
  equals: {
    '/turnId': lines.turnId,
    '/sessionId': lines.sessionId,
    '/taskId': lines.taskId,
    '/projectId': lines.projectId,
  },
}

type Tokens = {
  provider: string
  model: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
}

/** Tokens at the model's API price on `at`, or null for a model the price table doesn't know. */
export const costLineCost = (row: Tokens, at: number, preferences: AgentPricingPreferences): number | null =>
  agentUsageCost({ ...row, at, reportedCostUsd: null }, preferences).costUsd

export function createCostLineSourceHandler(
  db: PluginDatabase,
  core: Pick<CoreServices, 'tasks' | 'projects' | 'prefs'>,
): PluginFetchHandler {
  return createDataSourceHandler({
    description: costLineSourceDescription,
    failure: 'agent_cost_line_source_failed',
    query: async (input, context) => {
      const scoped = await scopeTasks(core, input.query.scope)
      const { time, equals } = sqlDataFilters(input.query.predicate, fields)
      const read = withinDataBudget(
        await db
          .select()
          .from(lines)
          .where(and(...time, ...equals, scoped ? inArray(lines.taskId, [...scoped.keys()]) : undefined))
          .orderBy(desc(lines.completedAt), desc(lines.turnId), lines.line)
          .limit(DATA_READ_LIMIT),
      )
      const preferences = await readAgentPricingPreferences(core.prefs, context.userId)
      const records = read.rows.map(({ line, ...row }) => ({
        recordId: `${row.turnId}:${line}`,
        data: { ...row, costUsd: costLineCost(row, row.completedAt, preferences) },
        taskId: row.taskId,
        action: { verb: 'openPane' as const, pane: AGENT_PANE_ID },
        target: { kind: 'agents.session', item: row.sessionId },
      }))
      return pageDataRecords(
        input,
        { records, truncated: read.truncated },
        { timePointer: '/completedAt', readOrder: true },
      )
    },
  })
}
