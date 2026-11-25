import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// The cost lines (docs/managed-agents/cost-lines.md). A file of their own, and not schema.ts, because
// only lazily loaded modules read them, and schema.ts is in the Node service's boot graph
// (apps/node/scripts/check-service-budget.mjs). The plugin's drizzle.config.ts reads both files.

// One row per turn, thread, model, piece, and tool: tokens and names only, never prompt text, tool
// input or output, or a path. A reader prices them with the person's prices. They outlive the
// retention pass, like the turn facts, and go with their session (`AgentStore.deleteSession`).
export const agentCostLines = sqliteTable(
  'agent_cost_lines',
  {
    turnId: text('turn_id').notNull(),
    line: integer('line').notNull(),
    sessionId: text('session_id').notNull(),
    taskId: text('task_id').notNull(),
    projectId: text('project_id'),
    provider: text('provider').notNull(),
    // The turn's, so a day's lines are the day's turns.
    completedAt: integer('completed_at').notNull(),
    // `main` for the session's own thread, else the subagent's ID.
    thread: text('thread').notNull(),
    parentThread: text('parent_thread'),
    role: text('role').notNull(),
    model: text('model').notNull(),
    piece: text('piece').notNull(),
    tool: text('tool'),
    requests: integer('requests').notNull(),
    // Tool calls the line covers. 0 for pieces other than `tool`.
    calls: integer('calls').notNull().default(0),
    // Cache reads and writes included, as in agent_turn_facts.
    inputTokens: integer('input_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens').notNull(),
    cacheWriteTokens: integer('cache_write_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.turnId, t.line] }),
    index('agent_cost_lines_session_idx').on(t.sessionId),
    index('agent_cost_lines_task_completed_idx').on(t.taskId, t.completedAt),
    index('agent_cost_lines_completed_idx').on(t.completedAt),
  ],
)

// How far each session's lines go: the rules' version that wrote them, and the last finished turn they
// cover. A session whose transcript is gone keeps its row, so the backfill doesn't read it again.
export const agentCostLineSessions = sqliteTable('agent_cost_line_sessions', {
  sessionId: text('session_id').primaryKey(),
  version: integer('version').notNull(),
  coveredThrough: integer('covered_through').notNull(),
})
