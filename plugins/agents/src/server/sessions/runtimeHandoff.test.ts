import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTestNodeContext, type TestNodeContext } from '@acorn/plugin-api/testkit'
import type { AgentConfigOption, AgentInputPart } from '../../contract/wire.ts'
import { AgentDriverRegistry } from '../drivers/registry'
import { FakeAgentDriver } from '../drivers/fake'
import { ManagedAgentRuntime } from './runtime'
import { ManagedAgentEngine, type AgentRuntimeOptions } from './runtimeEngine'

const modelOption: AgentConfigOption = {
  id: 'model',
  label: 'Model',
  category: 'model',
  currentValue: 'big',
  values: [
    { value: 'big', label: 'Big' },
    { value: 'small', label: 'Small' },
  ],
}

const CONTINUE: AgentInputPart[] = [{ type: 'text', text: 'Continue the task from where it stopped.' }]

describe('handing a session off', () => {
  let ctx: TestNodeContext
  let runtime: ManagedAgentRuntime
  let driver: FakeAgentDriver

  beforeEach(() => {
    ctx = makeTestNodeContext({ plugin: { name: 'agents' } })
    vi.spyOn(ctx.core.tasks, 'requireRoot').mockResolvedValue(ctx.dataDir)
    vi.spyOn(ctx.core.tasks, 'workspaceId').mockResolvedValue('workspace')
    driver = new FakeAgentDriver({ holdTurns: true })
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => driver)
    const options: AgentRuntimeOptions = {
      db: ctx.storage.open(),
      dataDir: ctx.dataDir,
      core: ctx.core,
      registry,
      internalEnv: () => ({}),
      secrets: ctx.env.SECRETS,
      currentUserId: () => null,
    }
    runtime = new ManagedAgentRuntime(options, new ManagedAgentEngine(options))
  })
  afterEach(async () => {
    driver.finishTurns()
    await runtime.stop()
    ctx.cleanup()
    vi.restoreAllMocks()
  })

  const createSource = async (config: Record<string, unknown> = {}, kind: 'interactive' | 'workflow' = 'interactive') =>
    runtime.store.createSession(
      {
        taskId: randomUUID(),
        providerId: 'fake',
        profileId: 'fake',
        kind,
        title: 'Migrate the billing tables',
        config: { configOptions: [modelOption], ...config },
      },
      await driver.probe(),
    )
  const enqueue = (sessionId: string, text: string) =>
    runtime.enqueueTurn(sessionId, {
      input: [{ type: 'text', text }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })

  // A source whose first turn hit a usage limit and waits for the reset, with a follow-up behind it.
  const limited = async (config: Record<string, unknown> = {}) => {
    const source = await createSource(config)
    const first = await enqueue(source.id, 'Run the long migration')
    await vi.waitFor(async () => expect((await runtime.store.turn(first.id))?.status).toBe('active'))
    const second = await enqueue(source.id, 'Then update the docs')
    expect(await runtime.store.deferTurnForUsageLimit(first.id, Date.now() + 3_600_000, CONTINUE)).toBeTruthy()
    return { source, first, second }
  }

  it('moves the queued turns across in order and empties the source queue', async () => {
    const { source, first, second } = await limited({
      requestedConfigOptions: { model: 'big' },
      toolCeiling: { maxRisk: 'read' },
      standingContextTold: ['note'],
    })
    // Set once the turn is deferred, because the fake harness has no account to start on.
    const current = await runtime.store.requireSession(source.id)
    await runtime.store.patchSession(source.id, { config: { ...current.config, account: 'work' } })

    const next = await runtime.handoff(source.id, { providerId: 'fake', requestedConfigOptions: { model: 'small' } })

    expect(next).toMatchObject({
      taskId: source.taskId,
      providerId: 'fake',
      kind: 'interactive',
      title: 'Migrate the billing tables',
      parentSessionId: source.id,
      origin: null,
    })
    // Only the allowlist crosses: the source's account, options and harness state stay behind.
    expect(next.config).toMatchObject({
      forkKind: 'handoff',
      forkSourceSessionId: source.id,
      requestedConfigOptions: { model: 'small' },
      toolCeiling: { maxRisk: 'read' },
    })
    expect(next.config.account).toBeUndefined()
    expect(next.config.configOptions).toBeUndefined()
    expect(next.config.standingContextTold).toBeUndefined()
    // The copy rides on the first moved turn, so nothing waits for the composer.
    expect(next.config.pendingForkContext).toBeUndefined()

    const moved = (await runtime.store.snapshot(next.id)).turns
    expect(moved).toHaveLength(2)
    const [context, ...rest] = moved[0]!.input
    expect(context).toMatchObject({ type: 'context', label: 'Handed off from Migrate the billing tables' })
    expect((context as { content: string }).content).toContain(`Acorn session ${source.id}`)
    expect((context as { content: string }).content).toContain('Run the long migration')
    // The deferred turn sends its continuation, not the prompt it first ran with.
    expect(rest).toEqual(CONTINUE)
    expect(moved[1]!.input).toEqual([{ type: 'text', text: 'Then update the docs' }])

    expect((await runtime.store.turn(first.id))?.status).toBe('cancelled')
    expect((await runtime.store.turn(second.id))?.status).toBe('cancelled')
    expect(await runtime.store.queuedTurns(source.id)).toEqual([])
    expect((await runtime.store.requireSession(source.id)).queuedTurns).toBe(0)
  })

  it('leaves the source queue alone when the new session cannot be created', async () => {
    const { source, first, second } = await limited()

    await expect(runtime.handoff(source.id, { providerId: 'fake', account: 'nope' })).rejects.toThrow(
      /no account called 'nope'/,
    )

    const queued = await runtime.store.queuedTurns(source.id)
    expect(queued.map((turn) => turn.id)).toEqual([first.id, second.id])
    expect(queued[0]).toMatchObject({ continuationInput: CONTINUE, stopReason: 'usage_limit' })
  })

  it('puts the copy on the composer when nothing is queued', async () => {
    const source = await createSource()
    const next = await runtime.handoff(source.id, { providerId: 'fake', requestedConfigOptions: { model: 'small' } })
    expect(next.config.pendingForkContext).toMatchObject({ type: 'context', resourceId: source.id })
  })

  it('refuses a handoff to the same harness, account and model', async () => {
    const source = await createSource()
    await expect(runtime.handoff(source.id, { providerId: 'fake' })).rejects.toThrow(/different harness/)
    await expect(
      runtime.handoff(source.id, { providerId: 'fake', requestedConfigOptions: { model: 'big' } }),
    ).rejects.toThrow(/different harness/)
  })

  it('refuses while a turn runs', async () => {
    const source = await createSource()
    const first = await enqueue(source.id, 'Run the long migration')
    await vi.waitFor(async () => expect((await runtime.store.turn(first.id))?.status).toBe('active'))
    await expect(
      runtime.handoff(source.id, { providerId: 'fake', requestedConfigOptions: { model: 'small' } }),
    ).rejects.toThrow(/active turn/)
  })

  it("keeps a phone's mark on the turns it moves and refuses a phone a mode that doesn't ask", async () => {
    const { source, second } = await limited()
    // As the turn route marks a turn a phone without shell access sent.
    await runtime.store.cancelTurn(second.id)
    const phone = await runtime.enqueueTurn(source.id, {
      input: [{ type: 'text', text: 'Sent from the phone' }],
      source: 'interactive',
      effectivePolicy: { fromPhoneWithoutShell: true },
      idempotencyKey: randomUUID(),
    })
    expect(phone.effectivePolicy.fromPhoneWithoutShell).toBe(true)

    await expect(
      runtime.handoff(
        source.id,
        { providerId: 'claude', requestedConfigOptions: { mode: 'bypassPermissions' } },
        { phoneWithoutShell: true },
      ),
    ).rejects.toThrow(/asks before each command/)

    const next = await runtime.handoff(
      source.id,
      { providerId: 'fake', requestedConfigOptions: { model: 'small' } },
      { phoneWithoutShell: true },
    )
    const [first, moved] = (await runtime.store.snapshot(next.id)).turns
    expect(first!.effectivePolicy.fromPhoneWithoutShell).toBeUndefined()
    expect(moved!.effectivePolicy.fromPhoneWithoutShell).toBe(true)
  })

  it('refuses a workflow step', async () => {
    const source = await createSource({}, 'workflow')
    await expect(
      runtime.handoff(source.id, { providerId: 'fake', requestedConfigOptions: { model: 'small' } }),
    ).rejects.toThrow(/Workflow steps/)
  })
})
