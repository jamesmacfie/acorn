import { and, desc, inArray, sql } from 'drizzle-orm'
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
import { dailyCostSourceDescription } from '../../shared/dailyCostSource'
import { readAgentPricingPreferences } from '../pricingStore'
import { costLineCost } from './costLineSourceHandler'
import { scopeTasks } from './scopeTasks'

const lines = agentCostLines
// SQLite's `localtime` is the Node process's time zone, so a month ends where the Node's clock says.
const day = sql<string>`date(${lines.completedAt} / 1000, 'unixepoch', 'localtime')`

// The time filter reads each line's turn before grouping, and `lastCompletedAt` is the latest of them,
// so the filter that runs again over the records keeps every group SQL kept.
const fields = {
  time: { pointer: '/lastCompletedAt', column: lines.completedAt },
  equals: { '/projectId': lines.projectId },
}

/** Midnight of a `YYYY-MM-DD` day in the Node's time zone. */
const localDayStart = (value: string): number => {
  const [year, month, date] = value.split('-').map(Number)
  return new Date(year!, month! - 1, date!).getTime()
}

export function createDailyCostSourceHandler(
  db: PluginDatabase,
  core: Pick<CoreServices, 'tasks' | 'projects' | 'prefs'>,
): PluginFetchHandler {
  return createDataSourceHandler({
    description: dailyCostSourceDescription,
    failure: 'agent_daily_cost_source_failed',
    query: async (input, context) => {
      const scoped = await scopeTasks(core, input.query.scope)
      const { time, equals } = sqlDataFilters(input.query.predicate, fields)
      const read = withinDataBudget(
        await db
          .select({
            projectId: lines.projectId,
            day,
            provider: lines.provider,
            model: lines.model,
            piece: lines.piece,
            tool: lines.tool,
            lastCompletedAt: sql<number>`max(${lines.completedAt})`,
            turns: sql<number>`count(DISTINCT ${lines.turnId})`,
            requests: sql<number>`sum(${lines.requests})`,
            calls: sql<number>`sum(${lines.calls})`,
            inputTokens: sql<number>`sum(${lines.inputTokens})`,
            cacheReadTokens: sql<number>`sum(${lines.cacheReadTokens})`,
            cacheWriteTokens: sql<number>`sum(${lines.cacheWriteTokens})`,
            outputTokens: sql<number>`sum(${lines.outputTokens})`,
          })
          .from(lines)
          .where(and(...time, ...equals, scoped ? inArray(lines.taskId, [...scoped.keys()]) : undefined))
          .groupBy(lines.projectId, day, lines.provider, lines.model, lines.piece, lines.tool)
          .orderBy(desc(sql`max(${lines.completedAt})`))
          .limit(DATA_READ_LIMIT),
      )
      const preferences = await readAgentPricingPreferences(core.prefs, context.userId)
      const records = read.rows.map((row) => {
        const dayStart = localDayStart(row.day)
        return {
          recordId: [row.projectId ?? '', row.day, row.provider, row.model, row.piece, row.tool ?? ''].join('\0'),
          data: { ...row, dayStart, costUsd: costLineCost(row, dayStart, preferences) },
        }
      })
      return pageDataRecords(
        input,
        { records, truncated: read.truncated },
        { timePointer: '/lastCompletedAt', readOrder: true },
      )
    },
  })
}
