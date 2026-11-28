import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  makeTestNodeContext,
  makeTestPluginDb,
  type TestNodeContext,
  type TestPluginDb,
} from '@acorn/plugin-api/testkit'
import type { AgentProviderDescriptor } from '../../contract/wire'
import * as schema from '../../node/schema'
import { TURN_FACTS_VERSION } from './turnFacts'
import { AgentStore } from './store'

const provider: AgentProviderDescriptor = {
  id: 'fake',
  profileId: 'fake',
  label: 'Fake',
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

let host: TestNodeContext
let pluginDb: TestPluginDb
let store: AgentStore

const session = async (parentSessionId?: string) =>
  (
    await store.createSession(
      { taskId: 'task', providerId: 'fake', profileId: 'fake', kind: 'interactive', config: {}, parentSessionId },
      provider,
    )
  ).id

const finishedTurn = (sessionId: string, turnId: string, reportedCostUsd: number) =>
  pluginDb.db
    .insert(schema.agentTurnFacts)
    .values({
      turnId,
      sessionId,
      taskId: 'task',
      projectId: null,
      ordinal: 1,
      firstSeq: null,
      provider: 'claude',
      model: null,
      source: 'interactive',
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      activeMs: 1,
      firstOutputMs: null,
      approvalWaitMs: 0,
      approvals: 0,
      toolCalls: 0,
      toolFailures: 0,
      longestFailureRun: 0,
      failureRunSeq: null,
      repeatedCalls: 0,
      repeatRunSeq: null,
      filesChanged: 0,
      filesRewritten: 0,
      subagents: 0,
      peakContextUsed: null,
      contextSize: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reportedCostUsd,
      version: TURN_FACTS_VERSION,
    })
    .run()

beforeEach(() => {
  host = makeTestNodeContext({ plugin: { name: 'agents' } })
  pluginDb = makeTestPluginDb('agents')
  store = new AgentStore(pluginDb.db, host.core)
})

afterEach(() => {
  pluginDb.cleanup()
  host.cleanup()
})

describe('spawnedTurns', () => {
  it('reads the finished turns of children and grandchildren, not the session itself or its siblings', async () => {
    const parent = await session()
    const child = await session(parent)
    const grandchild = await session(child)
    const sibling = await session()
    finishedTurn(parent, 'parent-turn', 1)
    finishedTurn(child, 'child-turn', 2)
    finishedTurn(grandchild, 'grandchild-turn', 3)
    finishedTurn(sibling, 'sibling-turn', 4)

    const turns = await store.spawnedTurns(parent)
    expect(turns.map((turn) => [turn.turnId, turn.reportedCostUsd]).sort()).toEqual([
      ['child-turn', 2],
      ['grandchild-turn', 3],
    ])
    expect(await store.spawnedTurns(sibling)).toEqual([])
  })
})
