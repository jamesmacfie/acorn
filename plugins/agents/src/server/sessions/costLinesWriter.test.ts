// Claude's cost lines from a transcript on disk, through the writer and the backfill, against this
// plugin's own migrated database (docs/managed-agents/cost-lines.md).
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { makeTestNodeContext, type TestNodeContext } from '@acorn/plugin-api/testkit'
import type { AgentProviderDescriptor } from '../../contract/wire.ts'
import { agentCostLineSessions, agentCostLines } from './costLinesSchema'
import * as schema from '../../node/schema'
import { readClaudeTranscript } from './claudeTranscript'
import { backfillCostLines, writeSessionCostLines } from './costLinesWriter'
import { AgentStore } from './store'
import { TURN_FACTS_VERSION } from './turnFacts'

const PROVIDER: AgentProviderDescriptor = {
  id: 'claude',
  profileId: 'claude-code',
  label: 'Claude',
  driverKind: 'acp',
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

const T0 = Date.UTC(2026, 10, 20, 1)
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const SECRET = 'rm -rf /Users/someone/private'

const user = (seconds: number, content: unknown, extra: object = {}) => ({
  type: 'user',
  timestamp: at(seconds),
  message: { role: 'user', content },
  ...extra,
})
// One record per content block, each carrying the response's usage, as Claude Code writes them.
const assistant = (
  seconds: number,
  id: string,
  usage: { input: number; write: number; read: number; output: number },
  blocks: object[],
  model = 'claude-opus-5-5',
) =>
  blocks.map((block) => ({
    type: 'assistant',
    timestamp: at(seconds),
    requestId: `req-${id}`,
    message: {
      id: `msg-${id}`,
      model,
      content: [block],
      usage: {
        input_tokens: usage.input,
        cache_creation_input_tokens: usage.write,
        cache_read_input_tokens: usage.read,
        output_tokens: usage.output,
      },
    },
  }))

const jsonl = (records: object[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n'

async function writeTranscript(home: string, ref: string) {
  const folder = join(home, 'projects', '-tmp-task')
  await mkdir(join(folder, ref, 'subagents'), { recursive: true })
  await writeFile(
    join(folder, `${ref}.jsonl`),
    jsonl([
      { type: 'api-request-blob', message: { content: [{ type: 'text', text: SECRET }] } },
      user(1, [
        { type: 'text', text: `Fix the build.<acorn-context source="notes">${'n'.repeat(400)}</acorn-context>` },
      ]),
      ...assistant(2, 'a', { input: 5, write: 20_000, read: 0, output: 300 }, [
        { type: 'thinking', thinking: SECRET },
        { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: SECRET } },
        { type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: SECRET } },
      ]),
      user(3, [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: SECRET.repeat(100) }]),
      user(8, [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: [{ type: 'text', text: 'done' }] }]),
      ...assistant(9, 'b', { input: 3, write: 1_500, read: 20_005, output: 120 }, [{ type: 'text', text: SECRET }]),
      // The second turn.
      user(100, 'And the docs.'),
      ...assistant(101, 'c', { input: 4, write: 50, read: 21_628, output: 40 }, [{ type: 'text', text: 'ok' }]),
    ]),
  )
  await writeFile(
    join(folder, ref, 'subagents', 'agent-x.meta.json'),
    JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu_agent', description: SECRET }),
  )
  await writeFile(
    join(folder, ref, 'subagents', 'agent-x.jsonl'),
    jsonl([
      user(4, 'Look around.', { isSidechain: true }),
      ...assistant(
        5,
        'sub',
        { input: 2, write: 6_000, read: 0, output: 80 },
        [{ type: 'text', text: SECRET }],
        'claude-haiku-5-5',
      ).map((record) => ({ ...record, isSidechain: true })),
    ]),
  )
}

describe('Claude cost lines', () => {
  let ctx: TestNodeContext
  let db: ReturnType<TestNodeContext['storage']['open']>
  let home: string

  beforeEach(async () => {
    ctx = makeTestNodeContext({ plugin: { name: 'agents' } })
    db = ctx.storage.open()
    home = await mkdtemp(join(tmpdir(), 'acorn-cost-lines-'))
  })
  afterEach(async () => {
    ctx.cleanup()
    await rm(home, { recursive: true, force: true })
  })

  const accounts = { home: (_provider: string, name: string) => join(home, name) }

  // A Claude session on the `work` login, with a finished turn for each pair of times.
  const claudeSession = async (ref: string, turns: Array<[number, number]>) => {
    const store = new AgentStore(db, ctx.core)
    const session = await store.createSession(
      {
        taskId: randomUUID(),
        providerId: 'claude',
        profileId: 'claude-code',
        kind: 'interactive',
        title: 'S',
        config: { account: 'work' },
      },
      PROVIDER,
    )
    await store.setProviderSessionReference(session.id, ref)
    const turnIds = turns.map(([started, completed], index) => {
      const turnId = randomUUID()
      db.insert(schema.agentTurnFacts)
        .values({
          turnId,
          sessionId: session.id,
          taskId: session.taskId,
          projectId: 'project',
          ordinal: index + 1,
          provider: 'claude',
          source: 'interactive',
          status: 'completed',
          startedAt: T0 + started * 1000,
          completedAt: T0 + completed * 1000,
          activeMs: 0,
          approvalWaitMs: 0,
          approvals: 0,
          toolCalls: 0,
          toolFailures: 0,
          longestFailureRun: 0,
          repeatedCalls: 0,
          filesChanged: 0,
          filesRewritten: 0,
          subagents: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          version: TURN_FACTS_VERSION,
        })
        .run()
      return turnId
    })
    return { store, session, turnIds }
  }

  const linesOf = (turnId: string) =>
    db.select().from(agentCostLines).where(eq(agentCostLines.turnId, turnId)).orderBy(agentCostLines.line).all()

  it('reads the session and its subagent, joined by the spawning call', async () => {
    await writeTranscript(join(home, 'work'), 'ref-1')
    const transcript = await readClaudeTranscript(join(home, 'work'), 'ref-1')
    expect(transcript?.threads).toEqual(new Map([['toolu_agent', { parent: 'main', role: 'Explore' }]]))
    expect(transcript?.requests.map((request) => [request.thread, request.model, request.cacheWrite])).toEqual([
      ['main', 'claude-opus-5-5', 20_000],
      ['main', 'claude-opus-5-5', 1_500],
      ['main', 'claude-opus-5-5', 50],
      ['toolu_agent', 'claude-haiku-5-5', 6_000],
    ])
    expect(transcript?.requests[0]).toMatchObject({
      added: [
        { piece: 'acorn-context', chars: 446 },
        { piece: 'you', chars: 14 },
      ],
      calls: [
        { tool: 'Bash', chars: expect.any(Number) },
        { tool: 'Agent', chars: expect.any(Number) },
      ],
    })
    expect(transcript?.requests[1]?.added).toEqual([
      { piece: 'tool', tool: 'Bash', chars: SECRET.length * 100 },
      { piece: 'tool', tool: 'Agent', chars: 4 },
    ])
    expect(transcript?.requests[3]?.added).toEqual([{ piece: 'startup', chars: 12 }])
  })

  it("writes each turn's lines, adding up to its requests, with names and numbers only", async () => {
    await writeTranscript(join(home, 'work'), 'ref-1')
    const { store, session, turnIds } = await claudeSession('ref-1', [
      [0, 50],
      [99, 200],
    ])
    const written = await writeSessionCostLines(db, session.id, { accounts })
    const [first, second] = turnIds.map(linesOf)
    expect(written).toBe(first!.length + second!.length)

    const total = (rows: typeof first, model: string) =>
      rows!
        .filter((row) => row.model === model)
        .reduce(
          (acc, row) => ({
            input: acc.input + row.inputTokens,
            write: acc.write + row.cacheWriteTokens,
            read: acc.read + row.cacheReadTokens,
            output: acc.output + row.outputTokens,
          }),
          { input: 0, write: 0, read: 0, output: 0 },
        )
    // Input counts cache reads and writes, as the turn facts do.
    expect(total(first, 'claude-opus-5-5')).toEqual({ input: 41_513, write: 21_500, read: 20_005, output: 420 })
    expect(total(first, 'claude-haiku-5-5')).toEqual({ input: 6_002, write: 6_000, read: 0, output: 80 })
    expect(total(second, 'claude-opus-5-5')).toEqual({ input: 21_682, write: 50, read: 21_628, output: 40 })

    expect(first!.find((row) => row.thread === 'toolu_agent')).toMatchObject({
      parentThread: 'main',
      role: 'Explore',
      taskId: session.taskId,
      projectId: 'project',
    })
    expect(new Set(first!.map((row) => row.piece))).toEqual(
      new Set(['startup', 'acorn-context', 'you', 'tool', 'output']),
    )
    expect(
      first!
        .filter((row) => row.piece === 'tool')
        .map((row) => row.tool)
        .sort(),
    ).toEqual(['Agent', 'Bash'])
    // One call each, from the tool-use blocks, and none on the other pieces.
    expect(first!.filter((row) => row.piece === 'tool').map((row) => [row.tool, row.calls])).toEqual(
      expect.arrayContaining([
        ['Bash', 1],
        ['Agent', 1],
      ]),
    )
    expect(first!.filter((row) => row.piece !== 'tool').every((row) => row.calls === 0)).toBe(true)
    expect(JSON.stringify([first, second])).not.toContain('private')

    // A rerun gives the same rows, and the backfill finds the session covered.
    await writeSessionCostLines(db, session.id, { accounts })
    expect(turnIds.map(linesOf)).toEqual([first, second])
    expect(await backfillCostLines(db, { accounts })).toEqual({ sessions: 0, lines: 0 })

    await store.deleteSession(session.id)
    expect(db.select().from(agentCostLines).all()).toEqual([])
    expect(db.select().from(agentCostLineSessions).all()).toEqual([])
  })

  it('backfills a session once, and marks one whose transcript is gone', async () => {
    await writeTranscript(join(home, 'work'), 'ref-1')
    const kept = await claudeSession('ref-1', [[0, 50]])
    const gone = await claudeSession('ref-gone', [[0, 50]])
    // The second turn's requests come after the only finished turn, so they wait.
    expect(await backfillCostLines(db, { accounts })).toMatchObject({ sessions: 2 })
    expect(linesOf(kept.turnIds[0]!).length).toBeGreaterThan(0)
    expect(linesOf(gone.turnIds[0]!)).toEqual([])
    expect(await backfillCostLines(db, { accounts })).toEqual({ sessions: 0, lines: 0 })
  })
})
