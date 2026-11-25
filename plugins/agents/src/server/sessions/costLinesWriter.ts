import { homedir } from 'node:os'
import { join } from 'node:path'
import { asc, eq, sql } from 'drizzle-orm'
import { createLogger, describeError, type PluginDatabase } from '@acorn/plugin-api/node'
import { agentCostLineSessions, agentCostLines } from './costLinesSchema'
import * as schema from '../../node/schema'
import type { AgentAccounts } from '../accounts'
import { readClaudeTranscript } from './claudeTranscript'
import { codexCostRequests, codexLedgerRows } from './codexCostRequests'
import { computeCostLines, type CostLine, type CostRequest, type CostSource } from './costLines'

// Writes the cost lines of a session's finished turns (docs/managed-agents/cost-lines.md), after the
// turn facts commit and outside their transaction, because reading a transcript is slow file I/O.

/** The rules' version. Raise it when a rule changes, and the backfill rewrites every session's lines. */
export const COST_LINES_VERSION = 2

const log = createLogger('agents:cost-lines', 'agents')

export type CostLinesPorts = {
  /** Where an account's harness keeps its files, Claude's transcripts among them. */
  accounts: Pick<AgentAccounts, 'home'>
}

// The default login's folder, found as the Claude harness's own `defaultClaudeHome` finds it. Repeated,
// because importing the harness from here splits it out of the boot chunk, which grows the boot graph.
const defaultClaudeHome = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

type Session = { provider: string; ref: string | null; account: string | null }

// Claude's tokens are only in its own transcript. Codex reports them, so its ledger has them, until the
// retention pass removes the session's history.
async function sessionRequests(
  db: PluginDatabase,
  sessionId: string,
  session: Session,
  turns: readonly Turn[],
  ports: CostLinesPorts,
): Promise<CostSource | null> {
  if (session.provider === 'claude' && session.ref) {
    const home = session.account ? ports.accounts.home('claude', session.account) : defaultClaudeHome()
    return readClaudeTranscript(home, session.ref)
  }
  if (session.provider === 'codex') {
    const models = new Map(turns.map((turn) => [turn.turnId, turn.model]))
    return codexCostRequests(codexLedgerRows(db, sessionId), (turnId) => (turnId && models.get(turnId)) || 'unknown')
  }
  return null
}

type Turn = { turnId: string; model: string | null; startedAt: number; completedAt: number }

/** Each request goes to the first finished turn that ended at or after it, so a background subagent
 *  that finishes between turns lands with the next one. A request before the first turn started, or
 *  after the last one ended, gets no turn and waits for a later write. */
export function assignTurns(source: CostSource, turns: readonly Turn[]): CostRequest[] {
  const first = turns[0]
  if (!first) return []
  return source.requests.flatMap(({ at, ...request }) => {
    if (at < first.startedAt) return []
    const turn = turns.find((candidate) => candidate.completedAt >= at)
    return turn ? [{ ...request, turn: turn.turnId }] : []
  })
}

/**
 * Reads a session's requests, splits them, and replaces the lines of each turn they fall in. A turn
 * with no requests keeps whatever it had, so a transcript Claude has since deleted takes nothing away.
 * Returns the number of lines written.
 */
export async function writeSessionCostLines(
  db: PluginDatabase,
  sessionId: string,
  ports: CostLinesPorts,
): Promise<number> {
  const session = db.get<Session>(sql`
    SELECT provider_id AS provider, provider_session_ref AS ref, json_extract(config_json, '$.account') AS account
    FROM agent_sessions WHERE id = ${sessionId}
  `)
  const facts = schema.agentTurnFacts
  const turns = db
    .select({
      turnId: facts.turnId,
      taskId: facts.taskId,
      projectId: facts.projectId,
      provider: facts.provider,
      model: facts.model,
      startedAt: facts.startedAt,
      completedAt: facts.completedAt,
    })
    .from(facts)
    .where(eq(facts.sessionId, sessionId))
    .orderBy(asc(facts.completedAt))
    .all()
  if (!session || !turns.length) return 0
  const source = await sessionRequests(db, sessionId, session, turns, ports)
  const lines = source ? computeCostLines(assignTurns(source, turns), source.threads) : []
  const byTurn = new Map<string, CostLine[]>()
  for (const line of lines) byTurn.set(line.turn, [...(byTurn.get(line.turn) ?? []), line])
  const turnOf = new Map(turns.map((turn) => [turn.turnId, turn]))
  db.transaction((tx) => {
    for (const [turnId, rows] of byTurn) {
      const turn = turnOf.get(turnId)!
      tx.delete(agentCostLines).where(eq(agentCostLines.turnId, turnId)).run()
      const values = rows.map((row, line) => ({
        turnId,
        line,
        sessionId,
        taskId: turn.taskId,
        projectId: turn.projectId,
        provider: turn.provider,
        completedAt: turn.completedAt,
        thread: row.thread,
        parentThread: row.parentThread,
        role: row.role,
        model: row.model,
        piece: row.piece,
        tool: row.tool,
        requests: row.requests,
        calls: row.calls,
        inputTokens: row.uncached + row.cacheRead + row.cacheWrite,
        cacheReadTokens: row.cacheRead,
        cacheWriteTokens: row.cacheWrite,
        outputTokens: row.output,
      }))
      // A statement at a time keeps a long turn's lines inside SQLite's variable limit.
      for (let at = 0; at < values.length; at += 500)
        tx.insert(agentCostLines)
          .values(values.slice(at, at + 500))
          .run()
    }
    const covered = { version: COST_LINES_VERSION, coveredThrough: turns.at(-1)!.completedAt }
    tx.insert(agentCostLineSessions)
      .values({ sessionId, ...covered })
      .onConflictDoUpdate({ target: agentCostLineSessions.sessionId, set: covered })
      .run()
  })
  return lines.length
}

/**
 * Lines for sessions whose newest finished turn has none, or whose lines an older version of the rules
 * wrote. Newest sessions first, a session at a time with a yield between, and it stops when the plugin
 * does. A Claude session whose transcript is gone is marked covered with no lines.
 */
export async function backfillCostLines(
  db: PluginDatabase,
  options: CostLinesPorts & { signal?: AbortSignal },
): Promise<{ sessions: number; lines: number }> {
  const pending = db.all<{ id: string }>(sql`
    SELECT f.session_id AS id
    FROM agent_turn_facts f
    LEFT JOIN agent_cost_line_sessions c ON c.session_id = f.session_id
    WHERE f.provider IN ('claude', 'codex')
    GROUP BY f.session_id
    HAVING max(c.version) IS NULL OR max(c.version) < ${COST_LINES_VERSION}
      OR max(c.covered_through) < max(f.completed_at)
    ORDER BY max(f.completed_at) DESC
  `)
  const totals = { sessions: 0, lines: 0 }
  for (const { id } of pending) {
    if (options.signal?.aborted) break
    try {
      totals.lines += await writeSessionCostLines(db, id, options)
      totals.sessions++
    } catch (error) {
      log.warn(`could not write the cost lines of session ${id}: ${describeError(error).message}`)
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
  if (totals.sessions) log.info(`wrote ${totals.lines} cost lines for ${totals.sessions} sessions`)
  return totals
}
