import { sql } from 'drizzle-orm'
import type { PluginDatabase } from '@acorn/plugin-api/node'
import type { AgentUsage } from '../../contract/wire.ts'
import { usageDeltas } from '../data/usageRecords'
import { MAIN_THREAD, type CostContent, type CostSource, type CostThread, type TimedCostRequest } from './costLines'

// A Codex session's model requests, read from its ledger (docs/managed-agents/cost-lines.md). Codex
// reports running token totals, so each usage report is one request: the difference from the report
// before it. Child threads report theirs on their subagent's roster row.

/** A ledger row, reduced in SQLite to sizes and names. Only a user message's text reaches JavaScript,
 *  to measure its Acorn context, and none of it is kept. */
export type CodexLedgerRow = {
  seq: number
  turnId: string | null
  createdAt: number
  type: 'usage' | 'tool' | 'subagent' | 'user_message'
  usage: string | null
  subagentId: string | null
  role: string | null
  model: string | null
  toolId: string | null
  tool: string | null
  inputChars: number | null
  outputChars: number | null
  text: string | null
}

const ACORN_CONTEXT = /<acorn-context\b[\s\S]*?<\/acorn-context>/g

const promptParts = (text: string): CostContent[] => {
  let context = 0
  for (const match of text.matchAll(ACORN_CONTEXT)) context += match[0].length
  return [
    ...(context ? [{ piece: 'acorn-context' as const, chars: context }] : []),
    ...(text.length > context ? [{ piece: 'you' as const, chars: text.length - context }] : []),
  ]
}

const parseUsage = (raw: string | null): AgentUsage | null => {
  if (!raw) return null
  try {
    return JSON.parse(raw) as AgentUsage
  } catch {
    return null
  }
}

/**
 * The session's requests, one per usage report of each thread. A report's calls are the thread's tool
 * calls that started since its previous report, and their results enter the request after it. `model`
 * is the model of the turn a report fell in, for a thread whose roster row names none.
 */
export function codexCostRequests(
  rows: readonly CodexLedgerRow[],
  model: (turnId: string | null) => string,
): CostSource {
  // A call spans several rows. It sits where it first appeared, with the largest output any row held.
  const calls = new Map<string, { thread: string; tool: string; inputChars: number; outputChars: number }>()
  for (const row of rows) {
    if (row.type !== 'tool' || !row.toolId) continue
    const call = calls.get(row.toolId)
    if (call) {
      call.tool = row.tool ?? call.tool
      call.inputChars = Math.max(call.inputChars, row.inputChars ?? 0)
      call.outputChars = Math.max(call.outputChars, row.outputChars ?? 0)
    } else
      calls.set(row.toolId, {
        thread: row.subagentId ?? MAIN_THREAD,
        tool: row.tool ?? 'unknown',
        inputChars: row.inputChars ?? 0,
        outputChars: row.outputChars ?? 0,
      })
  }

  type Thread = { added: CostContent[]; started: string[]; model: string | null }
  const threads = new Map<string, Thread>()
  const threadOf = (id: string) => {
    let thread = threads.get(id)
    if (!thread) threads.set(id, (thread = { added: [], started: [], model: null }))
    return thread
  }
  const roles = new Map<string, CostThread>()
  const reports: Array<{ thread: string; turnId: string | null; createdAt: number; usage: AgentUsage }> = []
  const seen = new Set<string>()
  const timeline: Array<{ kind: 'report'; at: number } | { kind: 'row'; row: CodexLedgerRow }> = []
  for (const row of rows) {
    // The row first, so a roster row's model names the report it carries.
    timeline.push({ kind: 'row', row })
    const usage = row.type === 'usage' || (row.type === 'subagent' && row.subagentId) ? parseUsage(row.usage) : null
    if (!usage) continue
    timeline.push({ kind: 'report', at: reports.length })
    const thread = row.type === 'usage' ? MAIN_THREAD : row.subagentId!
    reports.push({ thread, turnId: row.turnId, createdAt: row.createdAt, usage })
  }
  // Each thread's totals run on their own, so each is its own key.
  const deltas = usageDeltas(
    reports.map((report) => ({ sessionId: report.thread, turnId: null, provider: 'codex', usage: report.usage })),
  )

  const requests: TimedCostRequest[] = []
  for (const entry of timeline) {
    if (entry.kind === 'row') {
      const { row } = entry
      if (row.type === 'subagent' && row.subagentId) {
        const thread = threadOf(row.subagentId)
        thread.model = row.model ?? thread.model
        roles.set(row.subagentId, {
          parent: MAIN_THREAD,
          role: row.role ?? roles.get(row.subagentId)?.role ?? 'subagent',
        })
      } else if (row.type === 'user_message' && row.text) threadOf(MAIN_THREAD).added.push(...promptParts(row.text))
      else if (row.type === 'tool' && row.toolId && !seen.has(row.toolId)) {
        seen.add(row.toolId)
        threadOf(calls.get(row.toolId)!.thread).started.push(row.toolId)
      }
      continue
    }
    const report = reports[entry.at]!
    const delta = deltas[entry.at]!
    const thread = threadOf(report.thread)
    const input = delta.inputTokens ?? 0
    const cacheRead = Math.min(input, delta.cacheReadTokens ?? 0)
    const cacheWrite = Math.min(input - cacheRead, delta.cacheWriteTokens ?? 0)
    const made = thread.started.map((id) => calls.get(id)!)
    if (input + (delta.outputTokens ?? 0) > 0)
      requests.push({
        thread: report.thread,
        model: thread.model ?? model(report.turnId),
        at: report.createdAt,
        uncached: input - cacheRead - cacheWrite,
        cacheWrite,
        cacheRead,
        output: delta.outputTokens ?? 0,
        added: thread.added,
        calls: made.map((call) => ({ tool: call.tool, chars: call.inputChars })),
      })
    thread.added = made.map((call) => ({ piece: 'tool', tool: call.tool, chars: call.outputChars }))
    thread.started = []
  }
  return { requests, threads: roles }
}

/** The session's ledger rows that cost lines read, in sequence order. */
export function codexLedgerRows(db: PluginDatabase, sessionId: string): CodexLedgerRow[] {
  return db.all<CodexLedgerRow>(sql`
    SELECT seq, turn_id AS turnId, created_at AS createdAt, json_extract(event_json, '$.type') AS type,
      CASE json_extract(event_json, '$.type')
        WHEN 'usage' THEN json_extract(event_json, '$.usage')
        WHEN 'subagent' THEN json_extract(event_json, '$.subagent.usage')
      END AS usage,
      coalesce(json_extract(event_json, '$.subagent.id'), json_extract(event_json, '$.tool.subagentId')) AS subagentId,
      json_extract(event_json, '$.subagent.role') AS role,
      json_extract(event_json, '$.subagent.model') AS model,
      json_extract(event_json, '$.tool.id') AS toolId,
      coalesce(json_extract(event_json, '$.tool.name'), json_extract(event_json, '$.tool.kind')) AS tool,
      length(json_extract(event_json, '$.tool.input')) AS inputChars,
      length(json_extract(event_json, '$.tool.output')) AS outputChars,
      CASE json_extract(event_json, '$.type') WHEN 'user_message' THEN json_extract(event_json, '$.text') END AS text
    FROM agent_events
    WHERE session_id = ${sessionId}
      AND json_extract(event_json, '$.type') IN ('usage', 'tool', 'subagent', 'user_message')
    ORDER BY seq
  `)
}
