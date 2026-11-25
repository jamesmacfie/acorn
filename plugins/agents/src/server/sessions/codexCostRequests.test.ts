import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { makeTestNodeContext, type TestNodeContext } from '@acorn/plugin-api/testkit'
import type { AgentNormalizedEvent, AgentProviderDescriptor } from '../../contract/wire.ts'
import { agentCostLines } from './costLinesSchema'
import { codexCostRequests, type CodexLedgerRow } from './codexCostRequests'
import { computeCostLines } from './costLines'
import { writeSessionCostLines } from './costLinesWriter'
import { AgentStore } from './store'
import { writeTurnFacts } from './turnFactsWriter'

const row = (seq: number, values: Partial<CodexLedgerRow> & Pick<CodexLedgerRow, 'type'>): CodexLedgerRow => ({
  seq,
  turnId: 'turn',
  createdAt: seq * 1000,
  usage: null,
  subagentId: null,
  role: null,
  model: null,
  toolId: null,
  tool: null,
  inputChars: null,
  outputChars: null,
  text: null,
  ...values,
})
const usage = (input: number, cached: number, output: number) =>
  JSON.stringify({ inputTokens: input, cachedInputTokens: cached, outputTokens: output })

describe('codexCostRequests', () => {
  it("reads each thread's requests as the differences between its running totals", () => {
    const rows = [
      row(1, { type: 'user_message', text: `Go.<acorn-context>${'x'.repeat(100)}</acorn-context>` }),
      row(2, { type: 'tool', toolId: 'call-1', tool: 'execute', inputChars: 40 }),
      row(3, { type: 'usage', usage: usage(1_000, 0, 50) }),
      row(4, { type: 'tool', toolId: 'call-1', tool: 'execute', inputChars: 40, outputChars: 4_000 }),
      row(5, { type: 'subagent', subagentId: 'child', role: 'explorer', model: 'gpt-6-mini' }),
      row(6, { type: 'tool', toolId: 'call-2', tool: 'read', subagentId: 'child', inputChars: 10, outputChars: 800 }),
      row(7, { type: 'subagent', subagentId: 'child', usage: usage(500, 0, 30) }),
      row(8, { type: 'usage', usage: usage(3_000, 1_000, 80) }),
    ]
    const { requests, threads } = codexCostRequests(rows, () => 'gpt-6-sol')
    expect(threads).toEqual(new Map([['child', { parent: 'main', role: 'explorer' }]]))
    expect(requests).toEqual([
      {
        thread: 'main',
        model: 'gpt-6-sol',
        at: 3000,
        uncached: 1_000,
        cacheWrite: 0,
        cacheRead: 0,
        output: 50,
        added: [
          { piece: 'acorn-context', chars: 131 },
          { piece: 'you', chars: 3 },
        ],
        calls: [{ tool: 'execute', chars: 40 }],
      },
      {
        thread: 'child',
        model: 'gpt-6-mini',
        at: 7000,
        uncached: 500,
        cacheWrite: 0,
        cacheRead: 0,
        output: 30,
        added: [],
        calls: [{ tool: 'read', chars: 10 }],
      },
      {
        thread: 'main',
        model: 'gpt-6-sol',
        at: 8000,
        uncached: 1_000,
        cacheWrite: 0,
        cacheRead: 1_000,
        output: 30,
        added: [{ piece: 'tool', tool: 'execute', chars: 4_000 }],
        calls: [],
      },
    ])
    // The child's call result waits for a request that never came, so it bills nothing.
    const lines = computeCostLines(
      requests.map(({ at: _at, ...request }) => ({ ...request, turn: 'turn' })),
      threads,
    )
    const total = lines.reduce((acc, line) => acc + line.uncached + line.cacheRead + line.output, 0)
    expect(total).toBe(1_050 + 530 + 2_030)
    expect(lines.find((line) => line.thread === 'main' && line.piece === 'tool')).toMatchObject({
      tool: 'execute',
      output: 50,
      uncached: 1_000,
      calls: 1,
    })
    expect(lines.find((line) => line.thread === 'child' && line.piece === 'tool')).toMatchObject({
      tool: 'read',
      calls: 1,
    })
  })
})

describe('Codex cost lines from the ledger', () => {
  let ctx: TestNodeContext
  let db: ReturnType<TestNodeContext['storage']['open']>
  beforeEach(() => {
    ctx = makeTestNodeContext({ plugin: { name: 'agents' } })
    db = ctx.storage.open()
  })
  afterEach(() => ctx.cleanup())

  it('writes the lines of a finished turn from its usage reports and calls', async () => {
    const provider: AgentProviderDescriptor = {
      id: 'codex',
      profileId: 'codex',
      label: 'Codex',
      driverKind: 'codex-app-server',
      driverVersion: '1',
      installed: true,
      authenticated: true,
      statusAuthority: 'protocol',
      capabilities: [],
      configOptions: [],
      commands: [],
      skills: [],
      diagnostics: [],
    }
    const store = new AgentStore(db, ctx.core)
    const session = await store.createSession(
      { taskId: randomUUID(), providerId: 'codex', profileId: 'codex', kind: 'interactive', title: 'S', config: {} },
      provider,
    )
    const { turn } = await store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Run it.' }],
      source: 'interactive',
      effectivePolicy: { model: 'gpt-6-sol' },
      idempotencyKey: randomUUID(),
    })
    await store.dispatchTurn(turn.id)
    await store.startTurn(turn.id)
    const events: AgentNormalizedEvent[] = [
      { type: 'user_message', text: 'Run it.' },
      { type: 'tool', tool: { id: 'c1', title: 'pnpm test', kind: 'execute', input: 'pnpm test', status: 'running' } },
      { type: 'usage', usage: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 40 } },
      {
        type: 'tool',
        tool: { id: 'c1', title: 'pnpm test', kind: 'execute', status: 'completed', output: 'ok'.repeat(500) },
      },
      { type: 'usage', usage: { inputTokens: 4_600, cachedInputTokens: 2_000, outputTokens: 60 } },
      { type: 'turn_completed' },
    ]
    for (const event of events) await store.recordEvent(session.id, turn.id, event)
    db.transaction((tx) => writeTurnFacts(tx, turn.id, 'project'))

    expect(await writeSessionCostLines(db, session.id, { accounts: { home: () => '' } })).toBeGreaterThan(0)
    const lines = db.select().from(agentCostLines).where(eq(agentCostLines.turnId, turn.id)).all()
    expect(lines.reduce((acc, line) => acc + line.inputTokens, 0)).toBe(4_600)
    expect(lines.reduce((acc, line) => acc + line.outputTokens, 0)).toBe(60)
    expect(lines.find((line) => line.piece === 'tool')).toMatchObject({ tool: 'execute', model: 'gpt-6-sol', calls: 1 })
    expect(JSON.stringify(lines)).not.toContain('pnpm')
  })
})
