import { describe, expect, it } from 'vitest'
import type { AgentSession, AgentSessionSnapshot, AgentTurn } from '../../contract/wire.ts'
import { emptyAgentPricingPreferences } from '../../shared/pricing'
import { sameSessionHeaderProps, sessionHeaderContext } from './sessionHeaderContext'

const session = (): AgentSession => ({
  id: 'session-1',
  taskId: 'task-1',
  providerId: 'codex',
  profileId: 'codex',
  kind: 'interactive',
  driverKind: 'codex',
  driverVersion: '1',
  providerSessionRef: 'thread-1',
  controller: 'acorn',
  runtimeState: 'ready',
  attention: 'none',
  statusAuthority: 'protocol',
  title: 'Session',
  model: null,
  config: {},
  parentSessionId: null,
  parentTurnId: null,
  subagents: [],
  queuedTurns: 0,
  lastEventSeq: 0,
  lastReadSeq: 0,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
})

const turn = (): AgentTurn => ({
  id: 'turn-1',
  sessionId: 'session-1',
  ordinal: 1,
  source: 'interactive',
  status: 'active',
  input: [],
  effectivePolicy: { providerAdvertisedPolicy: [{ category: 'model', value: 'gpt-5.6-terra' }] },
  providerTurnRef: null,
  stopReason: null,
  usage: { inputTokens: 10 },
  error: null,
  attempt: 1,
  createdAt: 1,
  startedAt: 1,
  completedAt: null,
})

describe('agent session header context', () => {
  it('folds the live usage line and resolves the captured model price', () => {
    const row = session()
    const currentTurn = turn()
    const snapshot: AgentSessionSnapshot = {
      session: row,
      turns: [currentTurn],
      events: [
        {
          id: 'event-1',
          sessionId: row.id,
          turnId: currentTurn.id,
          seq: 1,
          schemaVersion: 1,
          event: { type: 'usage', usage: { inputTokens: 100, cachedInputTokens: 20 } },
          searchText: null,
          createdAt: 2,
        },
      ],
      requests: [],
    }
    expect(sessionHeaderContext('task-1', row, snapshot, emptyAgentPricingPreferences())).toMatchObject({
      providerId: 'codex',
      tokenAccounting: 'cumulative',
      costAccounting: 'cumulative',
      turns: [
        {
          turnId: 'turn-1',
          model: 'gpt-5.6-terra',
          usage: { inputTokens: 100, cachedInputTokens: 20 },
          price: { input: 2, output: 12, cacheWrite: 2.5, cacheRead: 0.2 },
        },
      ],
    })
  })

  it('declares independent accounting for a provider whose usage belongs to each turn', () => {
    const row = { ...session(), providerId: 'claude', profileId: 'claude', driverKind: 'acp' }
    expect(sessionHeaderContext('task-1', row, undefined, emptyAgentPricingPreferences())).toMatchObject({
      tokenAccounting: 'per-turn',
      costAccounting: 'per-turn',
    })
  })

  it('attributes a turn-less usage row by seq order, whatever order the array is in', () => {
    const row = session()
    const usage = (seq: number, turnId: string | null, inputTokens: number) => ({
      id: `event-${seq}`,
      sessionId: row.id,
      turnId,
      seq,
      schemaVersion: 1,
      event: { type: 'usage' as const, usage: { inputTokens } },
      searchText: null,
      createdAt: seq,
    })
    const second = { ...turn(), id: 'turn-2', ordinal: 2, usage: null }
    const ordered = [usage(1, 'turn-1', 100), usage(2, 'turn-2', 200), usage(3, null, 300)]
    const header = (events: typeof ordered) =>
      sessionHeaderContext(
        'task-1',
        row,
        { session: row, turns: [turn(), second], events, requests: [] },
        emptyAgentPricingPreferences(),
      )
    expect(header(ordered).turns.map((item) => item.usage.inputTokens)).toEqual([100, 300])
    expect(sameSessionHeaderProps(header([...ordered].reverse()), header(ordered))).toBe(true)
  })

  it("hands on each spawned turn's cache counts, and only a reported cost when it has no tokens", () => {
    const fact = {
      sessionId: 'child-1',
      completedAt: 2,
      outputTokens: 1_000,
      cacheWriteTokens: 0,
    }
    const header = sessionHeaderContext('task-1', session(), undefined, emptyAgentPricingPreferences(), [
      {
        ...fact,
        turnId: 'codex-turn',
        provider: 'codex',
        model: 'gpt-5.6-terra',
        inputTokens: 100_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 5_000,
        reportedCostUsd: null,
      },
      {
        ...fact,
        turnId: 'claude-turn',
        provider: 'claude',
        model: 'claude-opus-5-5',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        reportedCostUsd: 1.5,
      },
    ])
    expect(header.subagentTurns).toEqual([
      {
        turnId: 'codex-turn',
        model: 'gpt-5.6-terra',
        usage: { inputTokens: 100_000, outputTokens: 1_000, cachedInputTokens: 80_000, cacheWriteInputTokens: 5_000 },
        price: { input: 2, output: 12, cacheWrite: 2.5, cacheRead: 0.2 },
      },
      {
        turnId: 'claude-turn',
        model: 'claude-opus-5-5',
        usage: { cost: { amount: 1.5, currency: 'USD' } },
        price: expect.anything(),
      },
    ])
  })
})
