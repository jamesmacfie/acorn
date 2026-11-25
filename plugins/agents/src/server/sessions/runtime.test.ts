import { randomUUID } from 'node:crypto'
import { SecretService, testCoreSeams } from '@acorn/plugin-api/testkit'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentProfileRegistry, configureAcornMcp, type CompiledCoreServices } from '@acorn/plugin-api/node'
import { memoryIdentityStore } from '@acorn/plugin-api/testkit'
import { createCoreServices, type CoreServices } from '@acorn/plugin-api/testkit'
import { makeTestDb, makeTestPluginDb, schema, type TestDb, type TestPluginDb } from '@acorn/plugin-api/testkit'
import {
  catalogueSkills,
  readPackageSkill,
  registerSkill,
  skillDeliveries,
  skillStateStore,
} from '@acorn/plugin-api/testkit'
import type {
  AgentAppApproval,
  AgentInputPart,
  AgentNormalizedEvent,
  AgentProviderDescriptor,
  AgentSession,
} from '../../contract/wire.ts'
import type {
  AgentDriver,
  AgentDriverEvent,
  AgentDriverSession,
  AgentDriverStartOptions,
  AgentDriverTurnOptions,
} from '../drivers/types'
import { AgentDriverRegistry } from '../drivers/registry'
import { FakeAgentDriver } from '../drivers/fake'
import { ManagedAgentRuntime } from './runtime'
import * as agentSchema from '../../node/schema'
import { createSessionControl } from './sessionControl'
import { BIND_CAPABILITY_CALLER } from '@acorn/protocol/plugin/ids.ts'
import type { AgentSessionControl } from '../../contract/sessionExecute'
import { writeAgentConcurrency } from '../concurrencyStore'
import { readAgentSessionDefaults, writeAgentSessionDefaults } from '../sessionDefaultsStore'
import { defaultAgentSessionDefaults } from '../../shared/sessionDefaults'
import { AgentDelegationService } from '../delegation/service'
import { AgentDelegationStore } from '../delegation/store'
import { customAgentRegistry, saveCustomAgent } from '../customAgents'
import type { AgentLifecycleFrame } from '../../contract/lifecycle'
import type { SecretCheckReport } from '@acorn/protocol/secretChecks.ts'

const ENCRYPTION_KEY = '11'.repeat(32)
const SECRETS = new SecretService(ENCRYPTION_KEY)

type Seed = {
  taskId: string
  workspaceId: string
  worktree: string
}

async function seedTask(testDb: TestDb, root: string, projectName = 'runtime-test'): Promise<Seed> {
  const timestamp = Date.now()
  const taskId = randomUUID()
  const workspaceId = randomUUID()
  const worktree = join(root, `worktree-${projectName}`)
  await import('node:fs/promises').then((fs) => fs.mkdir(worktree))
  await testDb.db.insert(schema.workspaces).values({
    id: workspaceId,
    name: 'Test workspace',
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  await testDb.db.insert(schema.projects).values({
    id: `project-${projectName}`,
    name: projectName,
    path: worktree,
    workspaceId,
    sort: 0,
    hidden: false,
    vcs: 'git',
    defaultBranch: 'main',
    remoteUrl: null,
    githubOwner: 'acorn',
    githubName: projectName,
    githubRepoId: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  await testDb.db.insert(schema.tasks).values({
    id: taskId,
    title: 'Runtime test',
    origin: 'local',
    projectId: `project-${projectName}`,
    branch: 'test',
    worktreePath: worktree,
    status: 'active',
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  return { taskId, workspaceId, worktree }
}

const descriptor = (id: string): AgentProviderDescriptor => ({
  id,
  profileId: id,
  label: `Test ${id}`,
  driverKind: 'acp',
  driverVersion: 'test-1',
  installed: true,
  authenticated: true,
  statusAuthority: 'protocol',
  capabilities: ['streaming_messages', 'permissions', 'resume'],
  configOptions: [],
  commands: [],
  skills: [],
  diagnostics: [],
})

class RequestDriver implements AgentDriver {
  readonly providerId = 'request-test'
  readonly profileId = 'request-test'
  resolutions = 0

  constructor(private readonly approval?: AgentAppApproval) {}

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    const providerSessionRef = options.session.providerSessionRef ?? randomUUID()
    let ready = true
    const approval = this.approval
    await options.onEvent({ type: 'session_metadata', providerSessionRef })
    await options.onEvent({ type: 'session_state', state: 'ready' })
    return {
      providerSessionRef,
      get ready() {
        return ready
      },
      async sendTurn() {
        ready = false
        await options.onEvent({
          type: 'request',
          requestId: 'permission-1',
          kind: 'permission',
          title: 'Run the test command?',
          options: [{ id: 'allow-once', label: 'Allow once', kind: 'allow_once' }],
          ...(approval ? { approval } : {}),
        })
        return { providerTurnRef: 'provider-turn-1' }
      },
      async cancel() {
        ready = true
      },
      resolveRequest: async () => {
        this.resolutions++
        await new Promise((resolve) => setTimeout(resolve, 20))
        ready = true
        await options.onEvent({ type: 'turn_completed', stopReason: 'end_turn' })
      },
      async stop() {
        ready = false
      },
    }
  }
}

class SafeRetryDriver implements AgentDriver {
  readonly providerId = 'retry-test'
  readonly profileId = 'retry-test'
  attempts = 0

  constructor(private readonly failure: 'once' | 'always' | 'after_response' = 'once') {}

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  classifyTurnFailure(): 'safe_transient' {
    return 'safe_transient'
  }

  async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    const providerSessionRef = randomUUID()
    let ready = true
    await options.onEvent({ type: 'session_metadata', providerSessionRef })
    await options.onEvent({ type: 'session_state', state: 'ready' })
    return {
      providerSessionRef,
      get ready() {
        return ready
      },
      sendTurn: async () => {
        this.attempts++
        if (this.failure === 'after_response') {
          await options.onEvent({ type: 'assistant_message', text: 'Provider accepted input.' })
          throw new Error('transient after provider acceptance')
        }
        if (this.failure === 'always' || this.attempts === 1) {
          throw new Error('transient before provider acceptance')
        }
        ready = false
        await options.onEvent({ type: 'assistant_message', text: 'Recovered safely.' })
        await options.onEvent({ type: 'turn_completed', stopReason: 'end_turn' })
        ready = true
        return {}
      },
      async cancel() {
        ready = true
      },
      async resolveRequest() {
        throw new Error('No request is pending.')
      },
      async stop() {
        ready = false
      },
    }
  }
}

class UsageLimitDriver implements AgentDriver {
  readonly providerId = 'usage-limit-test'
  readonly profileId = 'usage-limit-test'
  attempts: AgentDriverTurnOptions[] = []

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    let active = false
    await options.onEvent({ type: 'session_metadata', providerSessionRef: 'usage-limit-session' })
    await options.onEvent({ type: 'session_state', state: 'ready' })
    return {
      providerSessionRef: 'usage-limit-session',
      get ready() {
        return !active
      },
      sendTurn: async (turn) => {
        active = true
        this.attempts.push(turn)
        if (this.attempts.length === 1) {
          await options.onEvent({ type: 'assistant_message', text: 'Work completed before the limit.' })
          await options.onEvent({
            type: 'error',
            code: 'claude_turn_failed',
            message: "Internal error: You've hit your session limit · resets 1:10pm (Pacific/Auckland)",
            retryable: false,
          })
          active = false
          throw new Error("Internal error: You've hit your session limit · resets 1:10pm (Pacific/Auckland)")
        }
        await options.onEvent({ type: 'assistant_message', text: 'Finished after reset.' })
        await options.onEvent({ type: 'turn_completed', stopReason: 'end_turn' })
        active = false
        return {}
      },
      async cancel() {
        active = false
      },
      async resolveRequest() {},
      async stop() {
        active = false
      },
    }
  }
}

/** Blocks inside start() until the test releases it, so a pump scan can be held mid-pass. */
class GatedStartDriver implements AgentDriver {
  readonly providerId = 'gated-start'
  readonly profileId = 'gated-start'
  #entered!: () => void
  #release!: (error: Error) => void
  readonly entered = new Promise<void>((resolve) => {
    this.#entered = resolve
  })
  readonly #gate = new Promise<never>((_, reject) => {
    this.#release = reject
  })

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  release(): void {
    this.#release(new Error('provider never came up'))
  }

  async start(): Promise<AgentDriverSession> {
    this.#entered()
    return this.#gate
  }
}

class FailingStartDriver implements AgentDriver {
  readonly providerId = 'failing-start'
  readonly profileId = 'failing-start'
  noProviderExecutionHistory: boolean | null = null

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    this.noProviderExecutionHistory = options.noProviderExecutionHistory
    throw new Error('provider account is unavailable')
  }
}

/** Holds the provider handshake open so creation acknowledgement and readiness can be asserted
 * independently. The real Claude and Codex drivers spend this interval negotiating their protocol
 * sessions; a test gate makes that delay deterministic. */
class DeferredStartDriver implements AgentDriver {
  readonly providerId = 'deferred-start'
  readonly profileId = 'deferred-start'
  stops = 0
  #entered!: () => void
  #release!: () => void
  readonly entered = new Promise<void>((resolve) => {
    this.#entered = resolve
  })
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve
  })

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  release(): void {
    this.#release()
  }

  async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    const providerSessionRef = randomUUID()
    await options.onEvent({ type: 'session_state', state: 'connecting' })
    this.#entered()
    await this.#gate
    await options.onEvent({ type: 'session_metadata', providerSessionRef })
    await options.onEvent({ type: 'session_state', state: 'ready' })
    return {
      providerSessionRef,
      ready: true,
      async sendTurn() {
        return {}
      },
      async cancel() {},
      async resolveRequest() {},
      stop: async () => {
        this.stops++
      },
    }
  }
}

/** Keeps streaming after the prompt call it was answering has already returned. Claude Code can do this
 *  minutes past an `end_turn`, and the trailing message must not strand the session in 'working'. */
class TrailingEventDriver extends FakeAgentDriver {
  #emit: AgentDriverStartOptions['onEvent'] | null = null

  override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    this.#emit = options.onEvent
    return super.start(options)
  }

  async push(event: AgentDriverEvent): Promise<void> {
    await this.#emit?.(event)
  }
}

/** Spawns one backgrounded subagent inside its turn, then lets the turn complete while that child is
 *  still "running" — the shape Claude Code's `run_in_background` Agent call produces. `push` stands in
 *  for the child's own later completion summary, which the real adapter only streams on a later turn. */
class BackgroundSubagentDriver extends FakeAgentDriver {
  #emit: AgentDriverStartOptions['onEvent'] | null = null

  override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    this.#emit = options.onEvent
    const providerSessionRef = options.session.providerSessionRef ?? `fake-${randomUUID()}`
    let active = false
    let stopped = false
    await options.onEvent({ type: 'session_metadata', providerSessionRef })
    await options.onEvent({ type: 'session_state', state: 'ready' })
    return {
      providerSessionRef,
      get ready() {
        return !active && !stopped
      },
      async sendTurn(turn: AgentDriverTurnOptions) {
        active = true
        await options.onEvent({
          type: 'subagent',
          subagent: { id: 'sub-bg', title: 'Recon the sessions folder', status: 'running', background: true },
        })
        await options.onEvent({ type: 'turn_completed', stopReason: 'end_turn' })
        active = false
        return { providerTurnRef: `fake-turn-${turn.turn.id}` }
      },
      async cancel() {
        active = false
      },
      async resolveRequest() {},
      async stop() {
        stopped = true
      },
    }
  }

  async push(event: AgentNormalizedEvent): Promise<void> {
    await this.#emit?.(event)
  }
}

/** Holds a turn open until the provider is stopped, the way a real agent in the middle of a task does.
 *  One instance serves every session, so it can say which sessions it was asked to stop and what each
 *  start resumed. */
class LongTurnDriver implements AgentDriver {
  readonly providerId = 'long-turn'
  readonly profileId = 'long-turn'
  readonly starts: AgentDriverStartOptions[] = []
  readonly stopped: string[] = []
  holdTurns = true

  async probe(): Promise<AgentProviderDescriptor> {
    return descriptor(this.providerId)
  }

  async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
    this.starts.push(options)
    const providerSessionRef = options.session.providerSessionRef ?? randomUUID()
    let active = false
    let release: ((error: Error) => void) | null = null
    await options.onEvent({ type: 'session_metadata', providerSessionRef })
    await options.onEvent({ type: 'session_state', state: 'ready' })
    return {
      providerSessionRef,
      get ready() {
        return !active
      },
      sendTurn: async () => {
        active = true
        if (this.holdTurns)
          await new Promise<never>((_, reject) => {
            release = reject
          })
        await options.onEvent({ type: 'assistant_message', text: 'Picked up where it left off.' })
        await options.onEvent({ type: 'turn_completed', stopReason: 'end_turn' })
        active = false
        return {}
      },
      async cancel() {},
      async resolveRequest() {},
      stop: async () => {
        this.stopped.push(options.session.id)
        release?.(new Error('Agent protocol process stopped.'))
      },
    }
  }
}

describe('managed agent runtime conformance', () => {
  // Two real databases, matching the shape of the thing under test. `testDb` is core's, holding the
  // workspace, project, and task rows seedTask writes, which the runtime reaches through CoreServices.
  // `pluginDb` is this plugin's own migrated file, holding every `agent_*` table and the
  // `agent_events_fts` virtual table the workspace search case exercises.
  //
  // The workspace-scoping case below is the load-bearing one: it passes through an id round trip across
  // these two. If `idsForWorkspace` ever returned the wrong set, or fell back to unfiltered on an empty
  // workspace, this is what fails.
  let testDb: TestDb
  let pluginDb: TestPluginDb
  let core: CompiledCoreServices
  let dataDir: string
  let runtime: ManagedAgentRuntime | null
  let disposeProfile: (() => void) | null

  beforeEach(async () => {
    testDb = makeTestDb()
    pluginDb = makeTestPluginDb('agents')
    core = createCoreServices({
      secrets: SECRETS,
      db: testDb.db,
      activeIdentity: memoryIdentityStore(),
      ...testCoreSeams(),
    })
    dataDir = await mkdtemp(join(tmpdir(), 'acorn-managed-runtime-'))
    runtime = null
    disposeProfile = null
  })

  afterEach(async () => {
    await runtime?.stop()
    disposeProfile?.()
    pluginDb.cleanup()
    testDb.cleanup()
    await rm(dataDir, { recursive: true, force: true })
  })

  const registerTitleProfile = (id: string) => {
    disposeProfile = agentProfileRegistry.register({
      id,
      label: 'Title test',
      kind: 'agent',
      command: '/bin/true',
      backendPreference: 'node-pty',
      transport: 'pty',
      aiArgv: (command, options) => ({ file: command, args: [options.prompt] }),
    })
  }

  it('imports and exports a historical transcript through the product facade', async () => {
    const { taskId } = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const session = await runtime.importTranscript({
      taskId,
      providerId: 'fake',
      profileId: 'fake',
      content: '# Prior work\n\n## User\n\nCheck the queue\n\n## Assistant\n\nThe queue is clear.',
    })
    expect(session.kind).toBe('imported')
    expect(session.controller).toBe('external')
    const exported = await runtime.exportSession(session.id, 'json')
    expect(JSON.parse(exported.content).turns).toHaveLength(1)
    await expect(runtime.verifyImportedResume(session.id)).rejects.toThrow('no provider session reference')
  })

  it('checks the serialized export, and a redacted copy leaves the stored session alone', async () => {
    const { taskId } = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    // Assembled at runtime and never issued.
    const token = 'ghp' + '_' + 'Q7r8S9t0U1v2W3x4Y5z6A7b8C9d0E1f2G3h4'
    const admitted: SecretCheckReport[] = []
    let blocking = false
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      core: {
        ...core,
        secretPublication: {
          enabled: async () => blocking,
          admit: async ({ operation, report }) => {
            admitted.push(report)
            return report.counts.high ? { decisionId: 'd'.repeat(64), operation, reason: 'findings', report } : null
          },
        },
      },
    })
    const session = await runtime.importTranscript({
      taskId,
      providerId: 'fake',
      profileId: 'fake',
      content: `# Prior work\n\n## User\n\nUse ${token} for the "deploy"\n\n## Assistant\n\nDone.`,
    })

    expect((await runtime.exportSession(session.id, 'markdown')).content).toContain(token)
    expect(admitted).toEqual([])
    blocking = true
    await expect(runtime.exportSession(session.id, 'json')).rejects.toThrow(
      /secret check blocked this export: \d+ likely secrets \(github-token at original json export:\d+.*\)\. Choose an export without secrets from the session menu instead/,
    )
    expect(JSON.stringify(admitted)).not.toContain(token.slice(4))

    const redacted = await runtime.exportSession(session.id, 'json', 'redacted')
    expect(redacted.content).not.toContain(token)
    expect(JSON.stringify(JSON.parse(redacted.content).turns)).toContain('[redacted secret] for the \\"deploy\\"')
    // Keys are redacted too: tool inputs and provider payloads carry caller-chosen key names.
    const store = runtime.store as unknown as { exportSnapshot: (id: string) => Promise<unknown> }
    const original = store.exportSnapshot.bind(runtime.store)
    store.exportSnapshot = async (id) => ({ ...((await original(id)) as object), extra: { [token]: 'value' } })
    expect((await runtime.exportSession(session.id, 'json', 'redacted')).content).not.toContain(token)
    store.exportSnapshot = original
    // Same bytes apart from the export time, same digest: an allowance survives the re-export.
    expect((await runtime.exportSession(session.id, 'json', 'redacted')).digest).toBe(redacted.digest)
    blocking = false
    expect((await runtime.exportSession(session.id, 'markdown')).content).toContain(token)
  })

  it('shows the worktree failure when a new session cannot get its task root', async () => {
    const seed = await seedTask(testDb, dataDir)
    core.tasks.requireRoot = vi.fn().mockRejectedValue(new Error('Git could not create the worktree.'))
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    await expect(
      runtime.acceptSession({
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      }),
    ).rejects.toThrow('Git could not create the worktree.')
  })

  it('acknowledges an interactive session once durable while its provider keeps connecting', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new DeferredStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const opening = runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    await driver.entered
    const result = await Promise.race([
      opening.then((session) => ({ kind: 'accepted' as const, session })),
      new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 50)),
    ])
    driver.release()

    expect(result.kind).toBe('accepted')
    if (result.kind !== 'accepted') return
    expect(result.session.runtimeState).toBe('creating')
    expect((await runtime.store.requireSession(result.session.id)).runtimeState).toBe('connecting')
    expect((await runtime.wait(result.session.id, 0, 'ready', 2_000)).session.runtimeState).toBe('ready')
  })

  it('acknowledges a delegated session and its first turn while the provider keeps connecting', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new DeferredStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const session = await runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'delegated',
      config: { toolCeiling: { allow: ['agent_read'] } },
    })
    await driver.entered
    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Report without waiting for startup.' }],
      source: 'delegation',
      effectivePolicy: {},
      idempotencyKey: 'delegated-first-turn',
    })

    expect(session.runtimeState).toBe('creating')
    expect(turn).toMatchObject({ source: 'delegation', status: 'queued' })
    driver.release()
    expect((await runtime.wait(session.id, 0, 'ready', 2_000)).session.runtimeState).toBe('ready')
  })

  it('mints a sandboxed start a token that stops at write tools', async () => {
    // Every execute tool runs outside Claude Code's sandbox, so a session in the read block can't reach one.
    class SandboxedDriver extends DeferredStartDriver {
      readonly readBlock = true
      blocked: unknown
      override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
        this.blocked = options.readBlock
        return super.start(options)
      }
    }
    const seed = await seedTask(testDb, dataDir)
    await writeAgentSessionDefaults(core.prefs, 'owner', { ...defaultAgentSessionDefaults(), blockDataRootReads: true })
    // A blocked start needs the file guard, which sits beside the MCP entry.
    configureAcornMcp('acorn-dev', { command: '/app/node', args: ['/app/helper/mcp.js'], env: {} })
    const registry = new AgentDriverRegistry()
    const driver = new SandboxedDriver()
    registry.registerNative(driver.providerId, () => driver)
    const minted: unknown[] = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: (claims) => (minted.push(claims), {}),
      secrets: SECRETS,
      currentUserId: () => 'owner',
      registry,
    })

    await runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'delegated',
      config: { toolCeiling: { allow: ['run_start', 'notes_write'], maxRisk: 'execute' } },
    })
    await driver.entered
    driver.release()

    expect(driver.blocked).toMatchObject({ fileGuard: { command: '/app/node', args: ['/app/helper/file-guard.js'] } })
    expect(minted).toContainEqual(
      expect.objectContaining({ toolCeiling: { allow: ['run_start', 'notes_write'], maxRisk: 'write' } }),
    )
  })

  it("starts an untrusted project's session locked down and kept out of the data folder, whatever the switch says", async () => {
    class LockingDriver extends DeferredStartDriver {
      readonly readBlock = true
      readonly untrusted = true
      options: AgentDriverStartOptions | null = null
      override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
        this.options = options
        return super.start(options)
      }
    }
    const seed = await seedTask(testDb, dataDir)
    await testDb.db.update(schema.projects).set({ trusted: false })
    configureAcornMcp('acorn-dev', { command: '/app/node', args: ['/app/helper/mcp.js'], env: {} })
    const registry = new AgentDriverRegistry()
    const driver = new LockingDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => 'owner',
      registry,
    })

    await runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    await driver.entered
    driver.release()

    expect(driver.options).toMatchObject({
      untrusted: true,
      readBlock: { fileGuard: { command: '/app/node' } },
      attendanceInstructions: expect.stringContaining('This repository is untrusted.'),
    })
  })

  it.each(['created by a loaded plugin', 'moved to another folder'])(
    'locks down a session in a project %s, until the owner trusts it',
    async (how) => {
      class LockingDriver extends DeferredStartDriver {
        readonly untrusted = true
        options: AgentDriverStartOptions | null = null
        override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
          this.options = options
          return super.start(options)
        }
      }
      const startOptions = async (taskId: string) => {
        await runtime?.stop()
        const registry = new AgentDriverRegistry()
        const driver = new LockingDriver()
        registry.registerNative(driver.providerId, () => driver)
        runtime = new ManagedAgentRuntime({
          db: pluginDb.db,
          dataDir,
          core,
          internalEnv: () => ({}),
          secrets: SECRETS,
          currentUserId: () => 'owner',
          registry,
        })
        await runtime.acceptSession({
          taskId,
          providerId: driver.providerId,
          profileId: driver.profileId,
          kind: 'interactive',
          config: {},
        })
        await driver.entered
        driver.release()
        return driver.options
      }
      const seed = await seedTask(testDb, dataDir)
      const folder = join(dataDir, 'plugin-folder')
      await mkdir(folder)
      let projectId = 'project-runtime-test'
      if (how === 'moved to another folder') {
        // Through core's own service, with no holder: even a built-in's move needs fresh trust.
        await core.projects.update(projectId, { path: folder })
      } else {
        projectId = (await core.projects.create({ name: 'plugin-made', path: folder }, 'loaded-plugin')).id
        await testDb.db.update(schema.tasks).set({ projectId }).where(eq(schema.tasks.id, seed.taskId))
      }
      expect((await core.projects.byId(projectId))?.trusted).toBe(false)
      expect(await startOptions(seed.taskId)).toMatchObject({ untrusted: true })

      // What the device-only trust route writes.
      await testDb.db.update(schema.projects).set({ trusted: true }).where(eq(schema.projects.id, projectId))
      expect((await startOptions(seed.taskId))?.untrusted).toBeFalsy()
    },
  )

  it("refuses a harness that can't lock down in an untrusted project", async () => {
    const seed = await seedTask(testDb, dataDir)
    await testDb.db.update(schema.projects).set({ trusted: false })
    const registry = new AgentDriverRegistry()
    const driver = new DeferredStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const accepted = await runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    const failed = await runtime.wait(accepted.id, 0, 'stopped', 2_000)

    expect(failed.session.runtimeState).toBe('failed')
    expect(driver.stops).toBe(0)
    expect(
      failed.events.some((record) => record.event.type === 'error' && record.event.code === 'provider_start_failed'),
    ).toBe(true)
  })

  it('does not miss a condition committed between the initial wait snapshot and subscription', async () => {
    const seed = await seedTask(testDb, dataDir)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'delegated',
        config: {},
      },
      descriptor('fake'),
    )
    const { turn } = await runtime.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Finish during the wait setup window.' }],
      source: 'delegation',
      effectivePolicy: {},
      idempotencyKey: 'wait-setup-race',
    })
    const snapshot = runtime.store.waitFacts.bind(runtime.store)
    let firstRead = true
    runtime.store.waitFacts = async (...args) => {
      const result = await snapshot(...args)
      if (firstRead) {
        firstRead = false
        await runtime!.store.recordEvent(session.id, turn.id, {
          type: 'turn_completed',
          stopReason: 'end_turn',
        })
      }
      return result
    }

    const result = await Promise.race([
      runtime.wait(session.id, 0, 'turn_completed', 1_000),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ])

    expect(result).not.toBeNull()
    expect(result?.events.some((record) => record.event.type === 'turn_completed')).toBe(true)
  })

  it('settles an acknowledged interactive session when provider startup fails', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new FailingStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const accepted = await runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    const failed = await runtime.wait(accepted.id, 0, 'stopped', 2_000)

    expect(accepted.runtimeState).toBe('creating')
    expect(failed.session.runtimeState).toBe('failed')
    expect(
      failed.events.some((record) => record.event.type === 'error' && record.event.code === 'provider_start_failed'),
    ).toBe(true)
  })

  it('keeps the internal creation contract blocked until the provider is ready', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new DeferredStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    let settled = false
    const opening = runtime
      .createSession({
        taskId: seed.taskId,
        providerId: driver.providerId,
        profileId: driver.profileId,
        kind: 'workflow',
        config: {},
      })
      .then((session) => {
        settled = true
        return session
      })
    await driver.entered
    await Promise.resolve()
    expect(settled).toBe(false)

    driver.release()
    expect((await opening).runtimeState).toBe('ready')
  })

  it('joins an acknowledged session startup before runtime shutdown completes', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new DeferredStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    await runtime.acceptSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    await driver.entered
    let stopped = false
    const stopping = runtime.stop().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)

    driver.release()
    await stopping
    expect(driver.stops).toBe(1)
    runtime = null
  })

  it('persists a provider transcript before publishing ordered events', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    const published: number[] = []
    const searchTexts: unknown[] = []
    const lifecycle: AgentLifecycleFrame[] = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      publish: (frame) => {
        if (frame.channel === 'agent:event') published.push(frame.event.seq)
        if (frame.channel === 'agent:event' && 'searchText' in frame.event) searchTexts.push(frame.event.searchText)
        if (frame.channel.startsWith('plugin:agents:')) lifecycle.push(frame as AgentLifecycleFrame)
      },
    })

    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Exercise the protocol.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })
    const snapshot = await runtime.wait(session.id, 0, 'turn_completed', 2_000)

    expect(snapshot.session.providerSessionRef).toMatch(/^fake-/)
    expect(snapshot.session.runtimeState).toBe('ready')
    expect(snapshot.turns.find((candidate) => candidate.id === turn.id)?.status).toBe('completed')
    expect(snapshot.events.map((event) => event.seq)).toEqual(snapshot.events.map((_, index) => index + 1))
    expect(published).toEqual([...published].sort((a, b) => a - b))
    expect(snapshot.events.some((event) => event.event.type === 'assistant_message')).toBe(true)
    // The socket leaves the search text out; the node's own readers, like this wait, keep it.
    expect(searchTexts).toEqual([])
    expect(snapshot.events.some((event) => typeof event.searchText === 'string')).toBe(true)
    expect(lifecycle.filter((frame) => frame.channel === 'plugin:agents:turn-changed')).toEqual([
      {
        channel: 'plugin:agents:turn-changed',
        taskId: seed.taskId,
        sessionId: session.id,
        turnId: turn.id,
        source: 'interactive',
        status: 'queued',
        attempt: 0,
      },
      {
        channel: 'plugin:agents:turn-changed',
        taskId: seed.taskId,
        sessionId: session.id,
        turnId: turn.id,
        source: 'interactive',
        status: 'dispatching',
        attempt: 1,
      },
      {
        channel: 'plugin:agents:turn-changed',
        taskId: seed.taskId,
        sessionId: session.id,
        turnId: turn.id,
        source: 'interactive',
        status: 'active',
        attempt: 1,
      },
      {
        channel: 'plugin:agents:turn-changed',
        taskId: seed.taskId,
        sessionId: session.id,
        turnId: turn.id,
        source: 'interactive',
        status: 'completed',
        attempt: 1,
      },
    ])
  })

  it("writes a finished turn's facts within a second, then publishes turn-facts", async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    const announced: Array<{ frame: AgentLifecycleFrame; stored: boolean }> = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      publish: (frame) => {
        if (frame.channel !== 'plugin:agents:turn-facts') return
        const stored = pluginDb.db
          .select()
          .from(agentSchema.agentTurnFacts)
          .where(eq(agentSchema.agentTurnFacts.turnId, frame.turnId))
          .get()
        announced.push({ frame, stored: stored !== undefined })
      },
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Exercise the protocol.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })
    await runtime.wait(session.id, 0, 'turn_completed', 2_000)

    await vi.waitFor(() => expect(announced).toHaveLength(1), { timeout: 1_000 })
    expect(announced[0]).toEqual({
      frame: { channel: 'plugin:agents:turn-facts', taskId: seed.taskId, sessionId: session.id, turnId: turn.id },
      stored: true,
    })
  })

  it('sends the session row when a recorded event changes it, not after every event', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new TrailingEventDriver()
    registry.registerNative('fake', () => driver)
    const frames: { channel: string; session?: { runtimeState: string; attention: string; lastEventSeq: number } }[] =
      []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      publish: (frame) => void frames.push(frame as (typeof frames)[number]),
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Exercise the protocol.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })
    await runtime.wait(session.id, 0, 'turn_completed', 2_000)

    // A reply streaming in after the turn settled: the first fragment marks the session unread, and
    // the forty after it change nothing on the row but its sequence and clock.
    frames.length = 0
    for (let index = 0; index < 41; index++) await driver.push({ type: 'assistant_message', text: `part ${index} ` })
    const rows = frames.filter((frame) => frame.channel === 'agent:session')
    expect(frames.filter((frame) => frame.channel === 'agent:event')).toHaveLength(41)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.session).toMatchObject({ runtimeState: 'ready', attention: 'unread' })

    // A write that changes the row outside an event still reaches clients, once, through its own
    // broadcast; and the next change an event makes is still sent, even though it restores what the
    // last event-driven frame said.
    frames.length = 0
    await runtime.patchSession(session.id, { lastReadSeq: 1_000 })
    await driver.push({ type: 'assistant_message', text: 'and one more' })
    expect(
      frames.filter((frame) => frame.channel === 'agent:session').map((frame) => frame.session!.attention),
    ).toEqual(['none', 'unread'])
  })

  it('sends every tool update on the socket and stores the call as two rows', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new TrailingEventDriver()
    registry.registerNative('fake', () => driver)
    const frames: AgentNormalizedEvent[] = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      publish: (frame) => {
        if (frame.channel === 'agent:event' && frame.event.event.type === 'tool') frames.push(frame.event.event)
      },
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Exercise the protocol.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })
    await runtime.wait(session.id, 0, 'turn_completed', 2_000)

    const updates: AgentNormalizedEvent[] = [
      { type: 'tool', tool: { id: 'cmd', title: 'Build', status: 'running', input: 'pnpm build' } },
      { type: 'tool', tool: { id: 'cmd', title: '', output: 'one\n', outputAppend: true } },
      { type: 'tool', tool: { id: 'cmd', title: '', output: 'two\n', outputAppend: true } },
      { type: 'tool', tool: { id: 'cmd', title: '', status: 'completed' } },
    ]
    for (const update of updates) await driver.push(update)
    expect(frames).toEqual(updates)
    const stored = (await runtime.store.exportSnapshot(session.id)).events.filter(
      (record) => record.event.type === 'tool',
    )
    expect(stored.map((record) => record.event)).toEqual([
      updates[0],
      {
        type: 'tool',
        tool: { id: 'cmd', title: 'Build', status: 'completed', input: 'pnpm build', output: 'one\ntwo\n' },
      },
    ])
  })

  it('holds a settled session settled when the provider streams past its turn', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new TrailingEventDriver()
    registry.registerNative('fake', () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Exercise the protocol.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })
    const completed = await runtime.wait(session.id, 0, 'turn_completed', 2_000)
    expect(completed.session.runtimeState).toBe('ready')

    // A zero timeout makes wait() a plain read of the current snapshot.
    const read = () => runtime!.wait(session.id, 0, 'ready', 0)

    await driver.push({ type: 'assistant_message', text: 'One more thing.' })
    const trailing = await read()

    // The message lands in the transcript and marks the session unread, but it does not claim work is
    // in flight. Nothing would clear that claim: turn_completed only fires as sendTurn's return value.
    expect(trailing.events.at(-1)?.event).toMatchObject({ type: 'assistant_message' })
    expect(trailing.session.runtimeState).toBe('ready')
    expect(trailing.session.attention).toBe('unread')

    // And Stop settles a session that reports work with no turn to cancel, instead of returning
    // quietly and leaving 'working' to block every later dispatch.
    await driver.push({ type: 'session_state', state: 'working' })
    expect((await read()).session.runtimeState).toBe('working')
    await runtime.cancelTurn(session.id)
    expect((await read()).session.runtimeState).toBe('ready')
  })

  it('shows work the provider starts itself between turns, and holds the queue behind it', async () => {
    const seed = await seedTask(testDb, dataDir)
    const cancel = vi.fn(async () => {})
    class SelfWakingDriver extends TrailingEventDriver {
      override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
        const handle = await super.start(options)
        const original = handle.cancel.bind(handle)
        return Object.assign(handle, { cancel: async () => (await cancel(), original()) })
      }
    }
    const driver = new SelfWakingDriver({ holdTurns: true })
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    const enqueue = () =>
      runtime!.enqueueTurn(session.id, {
        input: [{ type: 'text', text: 'Go.' }],
        source: 'interactive',
        effectivePolicy: { providerDefault: true },
        idempotencyKey: randomUUID(),
      })
    const read = () => runtime!.wait(session.id, 0, 'ready', 0)
    const activity = (busy: boolean) => driver.push({ type: 'provider_activity', busy, acornTurnId: null })

    // While a turn of ours runs, the provider's own idle can't settle the session.
    await enqueue()
    await vi.waitFor(async () => expect((await read()).session.runtimeState).toBe('working'))
    await activity(false)
    expect((await read()).session.runtimeState).toBe('working')
    driver.finishTurns()
    await vi.waitFor(async () => expect((await read()).session.runtimeState).toBe('ready'))

    // Between turns, it shows as working, and a queued message waits for it to finish.
    await activity(true)
    expect((await read()).session.runtimeState).toBe('working')
    const queued = await enqueue()
    const started = async () => (await read()).events.some((record) => record.turnId === queued.id)
    expect(await started()).toBe(false)
    await activity(false)
    await vi.waitFor(async () => expect(await started()).toBe(true))
    driver.finishTurns()
    await vi.waitFor(async () => expect((await read()).session.runtimeState).toBe('ready'))

    // Stop interrupts the provider, not just the session's state.
    await activity(true)
    await runtime.cancelTurn(session.id)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect((await read()).session.runtimeState).toBe('ready')
  })

  it('cancels only children in the session roster without changing the parent lifecycle', async () => {
    const seed = await seedTask(testDb, dataDir)
    const cancelChild = vi.fn(async (_id: string) => {})
    const cancelParent = vi.fn(async () => {})
    class ChildControlDriver extends TrailingEventDriver {
      override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
        return { ...(await super.start(options)), cancelSubagent: cancelChild, cancel: cancelParent }
      }
    }
    const driver = new ChildControlDriver()
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    await driver.push({ type: 'subagent', subagent: { id: 'child-1', title: 'Child', status: 'running' } })
    await driver.push({ type: 'subagent', subagent: { id: 'child-2', title: 'Sibling', status: 'running' } })
    await runtime.cancelSubagent(session.id, 'child-1')
    expect(cancelChild.mock.calls).toEqual([['child-1']])
    expect(cancelParent).not.toHaveBeenCalled()
    expect((await runtime.store.requireSession(session.id)).runtimeState).toBe('ready')
    await expect(runtime.cancelSubagent(session.id, 'foreign-child')).rejects.toThrow('Subagent not found')
    expect(cancelChild).toHaveBeenCalledOnce()
    await runtime.stop()
    await expect(runtime.cancelSubagent(session.id, 'child-1')).rejects.toThrow('unavailable')
    expect(cancelChild).toHaveBeenCalledOnce()
  })

  it('keeps a backgrounded subagent running while it streams, quiets it when it goes silent', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new BackgroundSubagentDriver()
    registry.registerNative('fake', () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      // The real window is a minute. This test is about the mechanism, not the duration.
      subagentQuietMs: 120,
    })

    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Recon in the background.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })

    const completed = await runtime.wait(session.id, 0, 'turn_completed', 2_000)
    expect(completed.session.runtimeState).toBe('ready')
    const rosterWhen = async (status: string) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const roster = (await runtime!.wait(session.id, 0, 'ready', 0)).session.subagents
        if (roster[0]?.status === status) return roster
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      return (await runtime!.wait(session.id, 0, 'ready', 0)).session.subagents
    }

    // The turn is over and the child is still working. The end of a turn says nothing about a child
    // that was backgrounded precisely so it could outlive one, so the row keeps its spinner.
    await driver.push({ type: 'tool', tool: { id: 'ls-1', title: 'ls', subagentId: 'sub-bg' } })
    expect(await rosterWhen('running')).toEqual([
      expect.objectContaining({ id: 'sub-bg', status: 'running', background: true }),
    ])

    // Its own traffic is the only report a background child files, so silence is the only end anyone
    // can observe. A quiet window with nothing in it settles the row.
    expect(await rosterWhen('idle')).toEqual([
      expect.objectContaining({ id: 'sub-bg', status: 'idle', background: true }),
    ])

    // And a child that speaks again has disproved the guess, so the row goes back to running.
    await driver.push({ type: 'tool', tool: { id: 'ls-2', title: 'ls', subagentId: 'sub-bg' } })
    expect(await rosterWhen('running')).toEqual([
      expect.objectContaining({ id: 'sub-bg', status: 'running', background: true }),
    ])

    // The child's real completion summary, when it finally arrives, still folds the row to done.
    await driver.push({
      type: 'subagent',
      subagent: { id: 'sub-bg', status: 'completed', providerAgentRef: 'a97', durationMs: 51_000 },
    })
    expect(await rosterWhen('completed')).toEqual([
      expect.objectContaining({ id: 'sub-bg', status: 'completed', durationMs: 51_000 }),
    ])

    // A settled row stays settled. A tool call that arrives after the summary is late, not alive.
    await driver.push({ type: 'tool', tool: { id: 'ls-3', title: 'ls', subagentId: 'sub-bg' } })
    expect((await runtime.wait(session.id, 0, 'ready', 0)).session.subagents).toEqual([
      expect.objectContaining({ id: 'sub-bg', status: 'completed' }),
    ])
  })

  it('acknowledges a durable queued turn even when provider startup fails afterward', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new FailingStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: driver.providerId,
        profileId: driver.profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(driver.providerId),
    )

    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Keep this queued.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    const failed = await runtime.wait(session.id, 0, 'stopped', 2_000)

    expect(turn.status).toBe('queued')
    expect(driver.noProviderExecutionHistory).toBe(true)
    expect(failed.session.runtimeState).toBe('failed')
    expect(failed.turns.find((candidate) => candidate.id === turn.id)?.status).toBe('queued')
    expect(
      failed.events.some((record) => record.event.type === 'error' && record.event.code === 'provider_start_failed'),
    ).toBe(true)
    expect(await runtime.store.hasProviderExecutionHistory(session.id)).toBe(false)

    await runtime.store.startTurn(turn.id)
    expect(await runtime.store.hasProviderExecutionHistory(session.id)).toBe(true)
  })

  it('generates a first-turn title in the background and preserves a concurrent user rename', async () => {
    const seed = await seedTask(testDb, dataDir)
    const profileId = 'title-generation-race'
    registerTitleProfile(profileId)
    let resolveGeneration!: (value: Awaited<ReturnType<CoreServices['models']['generateText']>>) => void
    const generation = new Promise<Awaited<ReturnType<CoreServices['models']['generateText']>>>((resolve) => {
      resolveGeneration = resolve
    })
    const generateText = vi.fn(() => generation)
    core.models.generateText = generateText
    const published: Array<{ channel: string; [key: string]: unknown }> = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => 'owner',
      registry: new AgentDriverRegistry(),
      publish: (frame) => published.push(frame),
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: profileId,
        profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(profileId),
    )
    const key = randomUUID()

    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Please implement generated session naming now' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: key,
    })
    expect(turn.ordinal).toBe(0)
    expect((await runtime.store.requireSession(session.id)).title).toBe('Please implement generated session naming now')
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'owner',
        backendId: `harness:${profileId}`,
        timeoutMs: 30_000,
        input: expect.objectContaining({
          maxOutputTokens: 64,
          prompt: 'First user request:\nPlease implement generated session naming now',
        }),
      }),
    )
    expect(
      published.some(
        (frame) =>
          frame.channel === 'agent:session' &&
          (frame.session as { title?: string }).title === 'Please implement generated session naming now',
      ),
    ).toBe(true)

    await runtime.patchSession(session.id, { title: 'My chosen title' })
    resolveGeneration({
      text: 'Generated title should lose',
      providerId: profileId,
      backendId: `harness:${profileId}`,
      modelId: 'default',
    })
    await vi.waitFor(async () => {
      expect((await runtime!.store.requireSession(session.id)).title).toBe('My chosen title')
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Please implement generated session naming now' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: key,
    })
    expect(generateText).toHaveBeenCalledTimes(1)
  })

  it('publishes a generated title after the fallback', async () => {
    const seed = await seedTask(testDb, dataDir)
    const profileId = 'title-generation-success'
    registerTitleProfile(profileId)
    core.models.generateText = vi.fn(async () => ({
      text: 'Generated session naming',
      providerId: profileId,
      backendId: `harness:${profileId}`,
      modelId: 'default',
    }))
    const titles: string[] = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => 'owner',
      registry: new AgentDriverRegistry(),
      publish: (frame) => {
        if (frame.channel === 'agent:session') titles.push(frame.session.title)
      },
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: profileId,
        profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(profileId),
    )
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Please implement generated session naming now' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    await vi.waitFor(async () => {
      expect((await runtime!.store.requireSession(session.id)).title).toBe('Generated session naming')
    })
    expect(titles).toEqual(
      expect.arrayContaining(['Please implement generated session naming now', 'Generated session naming']),
    )
  })

  it('regenerates from the first durable prompt without overwriting a concurrent user rename', async () => {
    const seed = await seedTask(testDb, dataDir)
    const profileId = 'title-regeneration'
    registerTitleProfile(profileId)
    let resolveFirst!: (value: Awaited<ReturnType<CoreServices['models']['generateText']>>) => void
    const firstGeneration = new Promise<Awaited<ReturnType<CoreServices['models']['generateText']>>>((resolve) => {
      resolveFirst = resolve
    })
    core.models.generateText = vi
      .fn()
      .mockImplementationOnce(() => firstGeneration)
      .mockResolvedValueOnce({
        text: 'Regenerated session title',
        providerId: profileId,
        backendId: `harness:${profileId}`,
        modelId: 'default',
      })
    const titles: string[] = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => 'owner',
      registry: new AgentDriverRegistry(),
      publish: (frame) => {
        if (frame.channel === 'agent:session') titles.push(frame.session.title)
      },
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: profileId,
        profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(profileId),
    )
    await runtime.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Build a durable manual title regeneration command' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })

    const superseded = runtime.regenerateTitle(session.id)
    await vi.waitFor(() => expect(core.models.generateText).toHaveBeenCalledTimes(1))
    await runtime.patchSession(session.id, { title: 'My title wins' })
    resolveFirst({
      text: 'Discard this generated title',
      providerId: profileId,
      backendId: `harness:${profileId}`,
      modelId: 'default',
    })
    expect((await superseded).title).toBe('My title wins')

    const regenerated = await runtime.regenerateTitle(session.id)
    expect(regenerated.title).toBe('Regenerated session title')
    expect(core.models.generateText).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          prompt: 'First user request:\nBuild a durable manual title regeneration command',
        }),
      }),
    )
    expect(titles).toContain('Regenerated session title')
  })

  it('allows a slow one-shot CLI to finish without delaying the accepted turn', async () => {
    vi.useFakeTimers()
    try {
      const seed = await seedTask(testDb, dataDir)
      const profileId = 'title-generation-slow-success'
      registerTitleProfile(profileId)
      core.models.generateText = vi.fn(
        () =>
          new Promise<Awaited<ReturnType<CoreServices['models']['generateText']>>>((resolve) => {
            setTimeout(
              () =>
                resolve({
                  text: 'Generated after CLI startup',
                  providerId: profileId,
                  backendId: `harness:${profileId}`,
                  modelId: 'default',
                }),
              10_000,
            )
          }),
      )
      runtime = new ManagedAgentRuntime({
        db: pluginDb.db,
        dataDir,
        core,
        internalEnv: () => ({}),
        secrets: SECRETS,
        currentUserId: () => 'owner',
        registry: new AgentDriverRegistry(),
      })
      const session = await runtime.store.createSession(
        {
          taskId: seed.taskId,
          providerId: profileId,
          profileId,
          kind: 'interactive',
          config: {},
        },
        descriptor(profileId),
      )

      await runtime.enqueueTurn(session.id, {
        input: [{ type: 'text', text: 'Allow enough time for title generation' }],
        source: 'interactive',
        effectivePolicy: {},
        idempotencyKey: randomUUID(),
      })
      expect((await runtime.store.requireSession(session.id)).title).toBe('Allow enough time for title generation')

      await vi.advanceTimersByTimeAsync(10_000)
      expect((await runtime.store.requireSession(session.id)).title).toBe('Generated after CLI startup')
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts owned title work during shutdown', async () => {
    const seed = await seedTask(testDb, dataDir)
    const profileId = 'title-generation-shutdown'
    registerTitleProfile(profileId)
    const generateText = vi.fn(
      ({ input }: Parameters<CoreServices['models']['generateText']>[0]) =>
        new Promise<never>((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => reject(input.signal?.reason), { once: true })
        }),
    )
    core.models.generateText = generateText
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => 'owner',
      registry: new AgentDriverRegistry(),
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: profileId,
        profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(profileId),
    )
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Keep the fallback when runtime stops' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    expect(generateText).toHaveBeenCalledTimes(1)
    await runtime.stop()
    expect((await runtime.store.requireSession(session.id)).title).toBe('Keep the fallback when runtime stops')
    runtime = null
  })

  it('edits, reorders, and removes durable queued turns', async () => {
    const seed = await seedTask(testDb, dataDir)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      },
      descriptor('fake'),
    )
    const { turn: first } = await runtime.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'First prompt.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    const { turn: second } = await runtime.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Second prompt.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })

    await runtime.patchQueuedTurn(session.id, second.id, {
      input: [{ type: 'text', text: 'Edited second prompt.' }],
    })
    await runtime.patchQueuedTurn(session.id, first.id, { ordinal: 1 })
    let snapshot = await runtime.store.snapshot(session.id)
    expect(snapshot.turns.map((turn) => turn.id)).toEqual([second.id, first.id])
    expect(snapshot.turns[0]?.input).toEqual([{ type: 'text', text: 'Edited second prompt.' }])

    await runtime.cancelTurn(session.id, first.id)
    snapshot = await runtime.store.snapshot(session.id)
    expect(snapshot.turns.find((turn) => turn.id === first.id)?.status).toBe('cancelled')
    expect(snapshot.turns.filter((turn) => turn.status === 'queued').map((turn) => turn.id)).toEqual([second.id])
  })

  it('deletes local history without starting a provider that has no resumable session', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new FailingStartDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: driver.providerId,
        profileId: driver.profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(driver.providerId),
    )

    await expect(runtime.deleteSession(session.id)).resolves.toEqual({
      local: 'deleted',
      provider: 'unsupported',
    })
    expect(driver.noProviderExecutionHistory).toBeNull()
    await expect(runtime.store.requireSession(session.id)).rejects.toThrow('Managed agent session not found')
  })

  // Archiving a task retires its agents (docs/managed-agents/client-surfaces.md § Retired and archived sessions).
  it('retires the sessions of an archived task from the live list', async () => {
    const seed = await seedTask(testDb, dataDir)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      },
      descriptor('fake'),
    )

    const before = await runtime.store.listSessions({ archived: false })
    expect(before.sessions.map((row) => row.id)).toEqual([session.id])

    await testDb.db.update(schema.tasks).set({ status: 'archived' }).where(eq(schema.tasks.id, seed.taskId))

    const live = await runtime.store.listSessions({ archived: false })
    const archived = await runtime.store.listSessions({ archived: true })
    expect(live.sessions).toEqual([])
    expect(archived.sessions.map((row) => row.id)).toEqual([session.id])
    // Exempt: a pinned task id is the task pane looking at its own task (docs/managed-agents/client-surfaces.md
    // § Retired and archived sessions).
    const pinned = await runtime.store.listSessions({ taskId: seed.taskId, archived: false })
    expect(pinned.sessions.map((row) => row.id)).toEqual([session.id])
  })

  it('stops the provider processes of an archived task and resumes them after a restore', async () => {
    const archived = await seedTask(testDb, dataDir, 'archived')
    const other = await seedTask(testDb, dataDir, 'other')
    const registry = new AgentDriverRegistry()
    const driver = new LongTurnDriver()
    registry.registerNative('long-turn', () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const create = (taskId: string) =>
      runtime!.createSession({
        taskId,
        providerId: 'long-turn',
        profileId: 'long-turn',
        kind: 'interactive',
        config: {},
      })
    const working = await create(archived.taskId)
    const idle = await create(archived.taskId)
    const bystander = await create(other.taskId)
    const prompt = (sessionId: string, text: string) =>
      runtime!.enqueueTurn(sessionId, {
        input: [{ type: 'text', text }],
        source: 'interactive',
        effectivePolicy: { providerDefault: true },
        idempotencyKey: randomUUID(),
      })
    const turn = await prompt(working.id, 'Keep going.')
    await vi.waitFor(async () => expect((await runtime!.store.turn(turn.id))?.status).toBe('active'))
    await vi.waitFor(async () => expect((await runtime!.store.requireSession(idle.id)).runtimeState).toBe('ready'))
    await vi.waitFor(async () => expect((await runtime!.store.requireSession(bystander.id)).runtimeState).toBe('ready'))

    await runtime.upkeep.stopTaskSessions(archived.taskId)

    expect([...driver.stopped].sort()).toEqual([working.id, idle.id].sort())
    const stopped = await runtime.store.snapshot(working.id)
    expect(stopped.session.runtimeState).toBe('stopped')
    // Interrupted, not left active, and not retried when its send failed as the process went away.
    expect(stopped.turns.map((row) => [row.id, row.status])).toEqual([[turn.id, 'interrupted']])
    expect(stopped.events.at(-1)?.event).toEqual({
      type: 'session_state',
      state: 'stopped',
      detail: 'The provider process stopped when this task was archived. Restore the task and send a prompt to resume.',
    })
    expect((await runtime.store.requireSession(idle.id)).runtimeState).toBe('stopped')
    expect((await runtime.store.requireSession(bystander.id)).runtimeState).toBe('ready')

    // Restored: the next prompt starts the provider again on the conversation it had.
    driver.holdTurns = false
    const startsBefore = driver.starts.length
    await prompt(working.id, 'Carry on.')
    const resumed = await runtime.wait(working.id, 0, 'turn_completed', 2_000)
    expect(driver.starts.slice(startsBefore).map((start) => start.session.id)).toEqual([working.id])
    expect(driver.starts.at(-1)!.session.providerSessionRef).toBe(stopped.session.providerSessionRef)
    expect(resumed.turns.at(-1)?.status).toBe('completed')
    expect(driver.stopped).not.toContain(bystander.id)
  })

  it('counts queued turns onto list rows', async () => {
    const seed = await seedTask(testDb, dataDir)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const session = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      },
      descriptor('fake'),
    )

    const empty = await runtime.store.listSessions({ taskId: seed.taskId })
    expect(empty.sessions[0]?.queuedTurns).toBe(0)

    const { turn: first } = await runtime.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'first follow-up' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: 'queued-one',
    })
    await runtime.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'second follow-up' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: 'queued-two',
    })

    const listed = await runtime.store.listSessions({ taskId: seed.taskId })
    expect(listed.sessions[0]?.queuedTurns).toBe(2)

    // A turn leaving the queue drops the count, so the mark clears.
    await runtime.store.cancelTurn(first.id)
    const afterCancel = await runtime.store.listSessions({ taskId: seed.taskId })
    expect(afterCancel.sessions[0]?.queuedTurns).toBe(1)
  })

  it('scopes session lists and full-text search to one workspace', async () => {
    const firstSeed = await seedTask(testDb, dataDir, 'workspace-one')
    const secondSeed = await seedTask(testDb, dataDir, 'workspace-two')
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const first = await runtime.store.createSession(
      {
        taskId: firstSeed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      },
      descriptor('fake'),
    )
    const second = await runtime.store.createSession(
      {
        taskId: secondSeed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      },
      descriptor('fake'),
    )
    await runtime.store.recordEvent(first.id, null, {
      type: 'assistant_message',
      text: 'shared workspace needle',
    })
    await runtime.store.recordEvent(second.id, null, {
      type: 'assistant_message',
      text: 'shared workspace needle',
    })

    const listed = await runtime.store.listSessions({ workspaceId: firstSeed.workspaceId })
    const searched = await runtime.store.searchSessions('workspace needle', {
      workspaceId: firstSeed.workspaceId,
    })
    expect(listed.sessions.map((session) => session.id)).toEqual([first.id])
    expect(searched.map((session) => session.id)).toEqual([first.id])
  })

  it('durably claims a provider request so concurrent responses are sent once', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new RequestDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Ask first.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    await runtime.wait(session.id, 0, 'attention', 2_000)

    const key = randomUUID()
    await Promise.all([
      runtime.resolveRequest(session.id, 'permission-1', { optionId: 'allow-once' }, key),
      runtime.resolveRequest(session.id, 'permission-1', { optionId: 'allow-once' }, key),
    ])

    expect(driver.resolutions).toBe(1)
    expect((await runtime.store.request(session.id, 'permission-1'))?.status).toBe('resolved')
  })

  // The answer is checked against the request the node stored, not against the client's buttons.
  it('refuses a choice the request never offered and leaves the request open', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const approval: AgentAppApproval = {
      connector: 'Computer Use',
      app: { id: 'com.acorn.desktop.agent-test', name: 'Acorn Agent Test' },
      scopes: ['session'],
    }
    const driver = new RequestDriver(approval)
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Ask first.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    await runtime.wait(session.id, 0, 'attention', 2_000)
    expect((await runtime.store.request(session.id, 'permission-1'))?.payload.approval).toEqual(approval)

    await expect(
      runtime.resolveRequest(session.id, 'permission-1', { optionId: 'acceptAlways' }, randomUUID()),
    ).rejects.toThrow('That choice was not offered for this request.')
    expect(driver.resolutions).toBe(0)
    expect((await runtime.store.request(session.id, 'permission-1'))?.status).toBe('pending')

    await runtime.resolveRequest(session.id, 'permission-1', { optionId: 'allow-once' }, randomUUID())
    expect(driver.resolutions).toBe(1)
  })

  it('retries only a driver-classified transient turn with no accepted response', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new SafeRetryDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Retry safely.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    const snapshot = await runtime.wait(session.id, 0, 'turn_completed', 2_000)

    expect(driver.attempts).toBe(2)
    expect(snapshot.turns.find((candidate) => candidate.id === turn.id)?.attempt).toBe(2)
    expect(
      snapshot.events.some((record) => record.event.type === 'diagnostic' && record.event.message.includes('retrying')),
    ).toBe(true)
  })

  it.each([
    { failure: 'after_response' as const, attempts: 1 },
    { failure: 'always' as const, attempts: 3 },
  ])('stops safe retry after $failure at $attempts attempt(s)', async ({ failure, attempts }) => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new SafeRetryDriver(failure)
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: driver.providerId,
      profileId: driver.profileId,
      kind: 'interactive',
      config: {},
    })
    const turn = await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Retry only when safe.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    await vi.waitFor(async () => expect((await runtime!.store.turn(turn.id))?.status).toBe('failed'))
    expect(driver.attempts).toBe(attempts)
    expect((await runtime.store.turn(turn.id))?.attempt).toBe(attempts)
  })

  it('keeps a usage-limited turn open and continues that same turn after the reset', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const driver = new UsageLimitDriver()
    registry.registerNative(driver.providerId, () => driver)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      usageLimitResetAt: async () => Date.now() + 20,
      usageContinuationGraceMs: 0,
    })
    const session = await runtime.createSession(
      {
        taskId: seed.taskId,
        providerId: driver.providerId,
        profileId: driver.profileId,
        kind: 'workflow',
        config: {},
      },
      randomUUID(),
      'autonomous',
    )
    const originalInput = [{ type: 'text' as const, text: 'Complete the whole task.' }]
    const turn = await runtime.enqueueTurn(session.id, {
      input: originalInput,
      source: 'workflow',
      effectivePolicy: { effort: 'high' },
      idempotencyKey: randomUUID(),
    })
    const snapshot = await runtime.wait(session.id, 0, 'turn_completed', 2_000)
    const completed = snapshot.turns.find((candidate) => candidate.id === turn.id)
    const messages = snapshot.events.flatMap((record) => (record.event.type === 'user_message' ? [record.event] : []))

    expect(driver.attempts).toHaveLength(2)
    expect(driver.attempts[0]?.input.slice(1)).toEqual(originalInput)
    expect(driver.attempts[0]?.input[0]).toMatchObject({ text: expect.stringContaining('Nobody is waiting') })
    expect(driver.attempts[1]?.input[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Continue the task'),
    })
    expect(completed).toMatchObject({
      status: 'completed',
      attempt: 2,
      input: originalInput,
      effectivePolicy: expect.objectContaining({ attendance: 'autonomous' }),
    })
    expect(completed?.continuationInput).toBeNull()
    expect(completed?.notBefore).toBeNull()
    expect(messages).toEqual([
      expect.objectContaining({ text: 'Complete the whole task.' }),
      expect.objectContaining({ automatic: true, text: expect.stringContaining('Continue the task') }),
    ])
    expect(
      snapshot.events.some(
        (record) =>
          record.event.type === 'diagnostic' && record.event.message.includes('continue this turn automatically'),
      ),
    ).toBe(true)
    expect(snapshot.events.some((record) => record.event.type === 'error')).toBe(false)
  })

  it('dispatches a turn that arrives while a fruitless pump scan is in flight', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const gated = new GatedStartDriver()
    registry.registerNative('fake', () => new FakeAgentDriver())
    registry.registerNative(gated.providerId, () => gated)
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const live = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: {},
    })
    // Queued through the store, so the only thing that can dispatch it is the scan reconcile starts.
    const stuck = await runtime.store.createSession(
      {
        taskId: seed.taskId,
        providerId: gated.providerId,
        profileId: gated.profileId,
        kind: 'interactive',
        config: {},
      },
      descriptor(gated.providerId),
    )
    await runtime.store.enqueueTurn(stuck.id, {
      input: [{ type: 'text', text: 'Never starts.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })

    await runtime.reconcile()
    await gated.entered

    // The scan is parked inside the gated provider's start, holding a queue snapshot that predates
    // this turn. Its own pump call finds the scan already running and cannot start a second one.
    const turn = await runtime.enqueueTurn(live.id, {
      input: [{ type: 'text', text: 'Arrives mid-scan.' }],
      source: 'interactive',
      effectivePolicy: {},
      idempotencyKey: randomUUID(),
    })
    gated.release()

    const snapshot = await runtime.wait(live.id, 0, 'turn_completed', 2_000)
    expect(snapshot.turns.find((candidate) => candidate.id === turn.id)?.status).toBe('completed')
  })

  it('names each reconcile step as it finishes, in order', async () => {
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const steps: string[] = []
    await runtime.reconcile((step) => steps.push(step))
    expect(steps).toEqual([
      'unsettled',
      'subagents',
      'steering',
      'commands',
      'background',
      'followups',
      'attachments',
      'skills',
      'webhooks',
      'goals',
    ])
  })

  it('reconciles an active turn and continues a durable queued turn after restart', async () => {
    const seed = await seedTask(testDb, dataDir)
    const beforeRestart = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry: new AgentDriverRegistry(),
    })
    const session = await beforeRestart.store.createSession(
      {
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'delegated',
        config: {},
      },
      descriptor('fake'),
    )
    const { turn: active } = await beforeRestart.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Was active before restart.' }],
      source: 'delegation',
      effectivePolicy: {},
      idempotencyKey: 'restart-active',
    })
    await beforeRestart.store.startTurn(active.id)
    await beforeRestart.store.recordEvent(session.id, active.id, {
      type: 'diagnostic',
      level: 'warning',
      message: 'Preserve me.',
    })
    await beforeRestart.store.recordEvent(session.id, active.id, { type: 'session_state', state: 'working' })
    await beforeRestart.store.recordEvent(session.id, active.id, {
      type: 'request',
      requestId: 'restart-question',
      kind: 'question',
      title: 'This request did not survive the restart',
    })
    const { turn: queued } = await beforeRestart.store.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Continue after restart.' }],
      source: 'delegation',
      effectivePolicy: {},
      idempotencyKey: 'restart-queued',
    })

    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    const lifecycle: AgentLifecycleFrame[] = []
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
      publish: (frame) => {
        if (frame.channel.startsWith('plugin:agents:')) lifecycle.push(frame as AgentLifecycleFrame)
      },
    })
    await runtime.reconcile()
    const snapshot = await runtime.wait(session.id, 2, 'turn_completed', 2_000)

    expect(snapshot.turns.find((turn) => turn.id === active.id)?.status).toBe('interrupted')
    expect(snapshot.turns.find((turn) => turn.id === queued.id)?.status).toBe('completed')
    expect(lifecycle).toContainEqual({
      channel: 'plugin:agents:turn-changed',
      taskId: seed.taskId,
      sessionId: session.id,
      turnId: active.id,
      source: 'delegation',
      status: 'interrupted',
      attempt: 1,
    })
    expect(lifecycle).toContainEqual({
      channel: 'plugin:agents:request-changed',
      taskId: seed.taskId,
      sessionId: session.id,
      requestId: 'restart-question',
      kind: 'question',
      status: 'expired',
    })
    expect(
      (await runtime.store.eventsForTurn(active.id)).some(
        (record) => record.event.type === 'diagnostic' && record.event.message === 'Preserve me.',
      ),
    ).toBe(true)
  })

  it('gates dispatch on the stored concurrency limits and drains when they are raised', async () => {
    const seed = await seedTask(testDb, dataDir)
    const owner = 'owner-1'
    const registry = new AgentDriverRegistry()
    const driver = new RequestDriver()
    registry.registerNative(driver.providerId, () => driver)
    await writeAgentConcurrency(core.prefs, owner, { provider: 1, workspace: 3 })
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => owner,
      registry,
    })
    const open = async () =>
      runtime!.createSession({
        taskId: seed.taskId,
        providerId: driver.providerId,
        profileId: driver.profileId,
        kind: 'interactive',
        config: {},
      })
    const first = await open()
    const second = await open()
    const prompt = (sessionId: string) =>
      runtime!.enqueueTurn(sessionId, {
        input: [{ type: 'text', text: 'Take the slot.' }],
        source: 'interactive',
        effectivePolicy: {},
        idempotencyKey: randomUUID(),
      })

    // The first turn holds the one provider slot: this driver waits on a permission and does not finish.
    await prompt(first.id)
    await runtime.wait(first.id, 0, 'attention', 2_000)

    const queued = await prompt(second.id)
    // Resolves on the timeout with whatever the session has, which is the point: nothing happened.
    const blocked = await runtime.wait(second.id, 0, 'attention', 150)
    expect(blocked.turns.find((turn) => turn.id === queued.id)?.status).toBe('queued')

    await writeAgentConcurrency(core.prefs, owner, { provider: 2, workspace: 3 })
    runtime.drainQueue()

    const dispatched = await runtime.wait(second.id, 0, 'attention', 2_000)
    expect(dispatched.turns.find((turn) => turn.id === queued.id)?.status).toBe('active')
  })

  it('writes a transcript row when the model or reasoning level changes', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => new FakeAgentDriver())
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })

    const configOptions = [
      {
        id: 'model',
        label: 'Model',
        category: 'model',
        currentValue: 'sonnet',
        values: [
          { value: 'sonnet', label: 'Sonnet 5' },
          { value: 'opus', label: 'Opus 5' },
        ],
      },
      {
        id: 'reasoning',
        label: 'Reasoning effort',
        category: 'reasoning',
        currentValue: 'medium',
        values: [
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ],
      },
      {
        id: 'mode',
        label: 'Mode',
        category: 'mode',
        currentValue: 'default',
        values: [
          { value: 'default', label: 'Default' },
          { value: 'plan', label: 'Plan' },
        ],
      },
    ]
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { configOptions },
    })
    await runtime.patchSession(session.id, {
      config: {
        configOptions: [
          { ...configOptions[0], currentValue: 'opus' },
          { ...configOptions[1], currentValue: 'high' },
          { ...configOptions[2], currentValue: 'plan' },
        ],
      },
    })

    const snapshot = await runtime.store.snapshot(session.id, 0)
    const messages = snapshot.events.flatMap((record) =>
      record.event.type === 'diagnostic' ? [record.event.message] : [],
    )
    expect(messages).toContain('Model changed to Opus 5')
    expect(messages).toContain('Reasoning effort changed to High')
    expect(messages).toContain('Mode changed to Plan')

    // Re-patching the same values is not a change, so it must not add another row.
    await runtime.patchSession(session.id, {
      config: {
        configOptions: [
          { ...configOptions[0], currentValue: 'opus' },
          { ...configOptions[1], currentValue: 'high' },
          { ...configOptions[2], currentValue: 'plan' },
        ],
      },
    })
    const after = await runtime.store.snapshot(session.id, 0)
    expect(after.events.filter((record) => record.event.type === 'diagnostic')).toHaveLength(3)
  })

  // Three advertised options, matching what a provider reports when a session starts. Seeded through
  // `config` because FakeAgentDriver advertises none of its own, and its `session_metadata` carries no
  // `configOptions`, so what is seeded here is what the session runs with.
  const advertised = () => [
    {
      id: 'model',
      label: 'Model',
      category: 'model' as const,
      currentValue: 'sonnet',
      values: [
        { value: 'sonnet', label: 'Sonnet 5' },
        { value: 'opus', label: 'Opus 5' },
      ],
    },
    {
      id: 'reasoning',
      label: 'Reasoning effort',
      category: 'reasoning' as const,
      currentValue: 'medium',
      values: [
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    },
    {
      id: 'mode',
      label: 'Mode',
      category: 'mode' as const,
      currentValue: 'default',
      values: [
        { value: 'default', label: 'Default' },
        { value: 'plan', label: 'Plan' },
      ],
    },
  ]

  const defaultsRuntime = (owner: string, driver: () => AgentDriver = () => new FakeAgentDriver()) =>
    new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => owner,
      registry: (() => {
        const registry = new AgentDriverRegistry()
        registry.registerNative('fake', driver)
        return registry
      })(),
    })

  it('lets a plugin pick an advertised option through the picker path, named in the transcript and not remembered', async () => {
    const seed = await seedTask(testDb, dataDir)
    const owner = 'owner-plugin-config'
    runtime = defaultsRuntime(owner)
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { configOptions: advertised() },
    })
    const rows: AgentSession[] = []
    runtime.frames.subscribe((frame) => {
      if (frame.channel === 'agent:session') rows.push(frame.session)
    })
    // What the host hands a loaded plugin (node-core's scopeCapabilities).
    const bound = (
      createSessionControl(runtime) as AgentSessionControl & {
        [BIND_CAPABILITY_CALLER]: (id: string) => AgentSessionControl
      }
    )[BIND_CAPABILITY_CALLER]('acorn-session-meter')

    await bound.setConfig(seed.taskId, session.id, 'reasoning', 'high')
    const effort = (config: Record<string, unknown>) =>
      (config.configOptions as Array<{ id: string; currentValue: string }>).find((option) => option.id === 'reasoning')
        ?.currentValue
    expect(effort((await runtime.store.requireSession(session.id)).config)).toBe('high')
    // The row every client's picker reads.
    expect(effort(rows.at(-1)!.config)).toBe('high')
    const messages = (await runtime.store.snapshot(session.id, 0)).events.flatMap((record) =>
      record.event.type === 'diagnostic' ? [record.event.message] : [],
    )
    expect(messages).toContain('Reasoning effort changed to High by acorn-session-meter')
    expect((await readAgentSessionDefaults(core.prefs, owner)).last).toEqual({})

    await expect(bound.setConfig(seed.taskId, session.id, 'temperature', 'hot')).rejects.toThrow(
      "did not advertise option 'temperature'",
    )
    await expect(bound.setConfig(seed.taskId, session.id, 'reasoning', 'max')).rejects.toThrow(
      "did not advertise value 'max'",
    )
    await expect(bound.setConfig('another-task', session.id, 'reasoning', 'medium')).rejects.toThrow(
      'not found for this task',
    )
    await runtime.store.setController(session.id, 'terminal')
    await expect(bound.setConfig(seed.taskId, session.id, 'reasoning', 'medium')).rejects.toThrow(
      'controlled by terminal',
    )
    await runtime.store.setController(session.id, 'acorn')
    await runtime.patchSession(session.id, { archived: true })
    await expect(bound.setConfig(seed.taskId, session.id, 'reasoning', 'medium')).rejects.toThrow('Archived')
    expect(effort((await runtime.store.requireSession(session.id)).config)).toBe('high')
  })

  it('starts a new session on the pinned defaults, and does not treat that as a change to carry forward', async () => {
    const seed = await seedTask(testDb, dataDir)
    const owner = 'owner-defaults'
    await writeAgentSessionDefaults(core.prefs, owner, {
      ...defaultAgentSessionDefaults(),
      continueAfterUsageLimit: true,
      stopIdleAfterMinutes: 30,
      keepArchivedHistoryDays: 0,
      followLastSession: false,
      pinned: { fake: { model: 'opus', reasoning: 'nonsense' } },
      last: {},
      inline: { providerId: null, pinned: {} },
    })
    runtime = defaultsRuntime(owner)

    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { configOptions: advertised() },
    })

    const options = session.config.configOptions as Array<{ id: string; currentValue: string }>
    expect(options.find((option) => option.id === 'model')?.currentValue).toBe('opus')
    // 'nonsense' is not one of the values the provider advertised, so the provider's own choice stands.
    expect(options.find((option) => option.id === 'reasoning')?.currentValue).toBe('medium')
    const startupEvents = (await runtime.store.snapshot(session.id, 0)).events
    expect(
      startupEvents.flatMap((record) => (record.event.type === 'diagnostic' ? [record.event.message] : [])),
    ).toContain('Model changed to Opus 5')
    expect(
      startupEvents.findLastIndex((record) => record.event.type === 'session_state' && record.event.state === 'ready'),
    ).toBeGreaterThan(
      startupEvents.findIndex(
        (record) => record.event.type === 'diagnostic' && record.event.message === 'Model changed to Opus 5',
      ),
    )
    // Applying a stored default is not the owner switching anything.
    expect((await readAgentSessionDefaults(core.prefs, owner)).last).toEqual({})
  })

  it('applies a spawned child’s resolved settings before its first turn without changing ordinary session defaults', async () => {
    const seed = await seedTask(testDb, dataDir)
    const owner = 'owner-spawn-defaults'
    await writeAgentSessionDefaults(core.prefs, owner, {
      ...defaultAgentSessionDefaults(),
      spawned: { mode: 'explicit', profileId: 'fake', pinned: { fake: { model: 'opus', reasoning: 'high' } } },
    })
    const sentSettings: Record<string, string>[] = []
    class AdvertisingDriver extends FakeAgentDriver {
      override async start(options: AgentDriverStartOptions) {
        let configOptions = advertised()
        await options.onEvent({ type: 'session_metadata', configOptions })
        const handle = await super.start(options)
        return {
          ...handle,
          async setConfig(id: string, value: string) {
            configOptions = configOptions.map((option) =>
              option.id === id ? { ...option, currentValue: value } : option,
            )
            return configOptions
          },
          async sendTurn(input: Parameters<typeof handle.sendTurn>[0]) {
            sentSettings.push(Object.fromEntries(configOptions.map((option) => [option.id, option.currentValue])))
            return handle.sendTurn(input)
          },
        }
      }
    }
    runtime = defaultsRuntime(owner, () => new AdvertisingDriver())
    const parent = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { configOptions: advertised() },
    })
    const delegation = new AgentDelegationService(runtime, new AgentDelegationStore(pluginDb.db), async () => [])
    const spawned = await delegation.spawn(
      { title: 'Child', prompt: 'Inspect.', isolation: 'shared' },
      {
        taskId: seed.taskId,
        sessionId: parent.id,
        callId: 'spawn-settings',
        userLogin: owner,
      },
    )
    await vi.waitFor(async () => expect((await runtime!.store.turn(spawned.turnId!))?.status).toBe('completed'))
    const child = await runtime.store.requireSession(spawned.sessionId!)
    const options = child.config.configOptions as Array<{ id: string; currentValue: string }>
    expect(options.find((option) => option.id === 'model')?.currentValue).toBe('opus')
    expect(options.find((option) => option.id === 'reasoning')?.currentValue).toBe('high')
    expect(sentSettings).toEqual([{ model: 'opus', reasoning: 'high', mode: 'default' }])
    expect((await runtime.store.turn(spawned.turnId!))?.effectivePolicy.configOptions).toEqual({
      model: 'opus',
      reasoning: 'high',
    })
    expect((await readAgentSessionDefaults(core.prefs, owner)).last).toEqual({})
  })

  it('carries an in-session switch onto the next session of that provider while following is on', async () => {
    const seed = await seedTask(testDb, dataDir)
    const owner = 'owner-following'
    runtime = defaultsRuntime(owner)

    const first = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { configOptions: advertised() },
    })
    await runtime.patchSession(first.id, {
      config: {
        configOptions: advertised().map((option) => {
          if (option.id === 'reasoning') return { ...option, currentValue: 'high' }
          if (option.id === 'mode') return { ...option, currentValue: 'plan' }
          return option
        }),
      },
    })
    expect((await readAgentSessionDefaults(core.prefs, owner)).last).toEqual({
      fake: { reasoning: 'high', mode: 'plan' },
    })

    const second = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { configOptions: advertised() },
    })
    expect(
      (second.config.configOptions as Array<{ id: string; currentValue: string }>).find(
        (option) => option.id === 'reasoning',
      )?.currentValue,
    ).toBe('high')
    expect(
      (second.config.configOptions as Array<{ id: string; currentValue: string }>).find(
        (option) => option.id === 'mode',
      )?.currentValue,
    ).toBe('plan')

    // A workflow step names the model it wants in its own policy, and a fork continues the session it
    // came from, so neither takes the owner's interactive picks.
    for (const input of [{ kind: 'workflow' as const }, { kind: 'interactive' as const, parentSessionId: first.id }]) {
      const session = await runtime.createSession({
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        config: { configOptions: advertised() },
        ...input,
      })
      expect(
        (session.config.configOptions as Array<{ id: string; currentValue: string }>).find(
          (option) => option.id === 'reasoning',
        )?.currentValue,
      ).toBe('medium')
      expect(
        (session.config.configOptions as Array<{ id: string; currentValue: string }>).find(
          (option) => option.id === 'mode',
        )?.currentValue,
      ).toBe('default')
    }
  })

  it('starts a custom agent on its own options over the owner’s defaults, and keeps what it started with', async () => {
    const seed = await seedTask(testDb, dataDir)
    const owner = 'owner-custom-agent'
    await writeAgentSessionDefaults(core.prefs, owner, {
      ...defaultAgentSessionDefaults(),
      continueAfterUsageLimit: true,
      stopIdleAfterMinutes: 30,
      keepArchivedHistoryDays: 0,
      followLastSession: false,
      pinned: { fake: { model: 'opus', reasoning: 'medium' } },
      last: {},
      inline: { providerId: null, pinned: {} },
    })
    const agent = await saveCustomAgent(core.prefs, owner, null, {
      name: 'Bug reviewer',
      providerId: 'fake',
      profileId: 'fake',
      options: { reasoning: 'high', mode: 'plan' },
      instructions: 'Review for correctness only.',
      maxToolRisk: 'read',
    })
    runtime = defaultsRuntime(owner)

    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      customAgentId: agent.id,
      // A snapshot already in `config` is replaced by the one the node reads from the agent.
      config: { configOptions: advertised(), customAgent: { id: agent.id, name: 'x', instructions: 'Stale.' } },
    })

    const value = (id: string) =>
      (session.config.configOptions as Array<{ id: string; currentValue: string }>).find((option) => option.id === id)
        ?.currentValue
    // The agent names reasoning and mode; the model it leaves alone follows the owner's pin.
    expect([value('model'), value('reasoning'), value('mode')]).toEqual(['opus', 'high', 'plan'])
    expect(session.config.customAgent).toEqual({
      id: agent.id,
      name: 'Bug reviewer',
      instructions: 'Review for correctness only.',
    })
    expect(session.config.toolCeiling).toEqual({ maxRisk: 'read' })
    // Starting from an agent is not the owner switching anything.
    expect((await readAgentSessionDefaults(core.prefs, owner)).last).toEqual({})

    // Editing the agent later leaves the running session's snapshot alone.
    await saveCustomAgent(core.prefs, owner, agent.id, { ...agent, instructions: 'Something else.' })
    expect((await runtime.store.requireSession(session.id)).config.customAgent).toMatchObject({
      instructions: 'Review for correctness only.',
    })

    // A fork carries the snapshot and the settings its source is running, and does not re-apply the
    // agent's options over a switch made in the source.
    await runtime.patchSession(session.id, {
      config: {
        ...(await runtime.store.requireSession(session.id)).config,
        configOptions: (session.config.configOptions as Array<{ id: string }>).map((option) =>
          option.id === 'reasoning' ? { ...option, currentValue: 'medium' } : option,
        ),
      },
    })
    const replaced = await runtime.patchSession(session.id, {
      config: {
        configOptions: (await runtime.store.requireSession(session.id)).config.configOptions,
        customAgent: { id: 'forged', instructions: 'Changed instructions.' },
      },
    })
    expect(replaced.config.customAgent).toEqual(session.config.customAgent)
    const fork = await runtime.fork(session.id)
    expect(fork.config.customAgent).toMatchObject({ id: agent.id, instructions: 'Review for correctness only.' })
    expect(
      (fork.config.configOptions as Array<{ id: string; currentValue: string }>).find(
        (option) => option.id === 'reasoning',
      )?.currentValue,
    ).toBe('medium')

    // An agent on another provider, or one that no longer exists, is refused rather than half-applied.
    await expect(
      runtime.createSession({
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        customAgentId: 'missing',
        config: {},
      }),
    ).rejects.toThrow('no longer exists')
    const other = await saveCustomAgent(core.prefs, owner, null, {
      name: 'Elsewhere',
      providerId: 'codex',
      profileId: 'codex',
      options: {},
    })
    await expect(
      runtime.createSession({
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        customAgentId: other.id,
        config: {},
      }),
    ).rejects.toThrow("runs on 'codex'")
  })

  // The skills index is read at every start, like the MCP servers, and rides ahead of the first turn
  // after it. It counts as delivered once that turn ran (docs/managed-agents/skills.md § Delivery).
  it('sends each start the approved, switched-on skills ahead of its first turn, and withdraws them', async () => {
    const seed = await seedTask(testDb, dataDir)
    const folder = join(dataDir, 'package', 'skills', 'review')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'SKILL.md'), '---\nname: review\ndescription: Check a diff.\n---\nRead the diff.\n')
    const read = readPackageSkill(join(dataDir, 'package'), { id: 'review', path: 'skills/review' })
    if (!read.ok) throw new Error(read.reason)
    const registration = registerSkill('acme', read.skill)
    try {
      skillStateStore(dataDir).approve({ 'acme:review': read.skill.digest })
      const registry = new AgentDriverRegistry()
      const starts: AgentDriverStartOptions[] = []
      const sent: AgentInputPart[][] = []
      class CaptureDriver extends FakeAgentDriver {
        override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
          starts.push(options)
          const handle = await super.start(options)
          const send = handle.sendTurn.bind(handle)
          handle.sendTurn = (turn) => {
            sent.push(turn.input)
            return send(turn)
          }
          return handle
        }
      }
      registry.registerNative('fake', () => new CaptureDriver())
      const boot = () =>
        new ManagedAgentRuntime({
          db: pluginDb.db,
          dataDir,
          core,
          internalEnv: () => ({}),
          secrets: SECRETS,
          currentUserId: () => null,
          registry,
        })
      runtime = boot()
      const session = await runtime.createSession({
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      })
      const turn = async (text: string) => {
        await runtime!.enqueueTurn(session.id, {
          input: [{ type: 'text', text }],
          source: 'interactive',
          effectivePolicy: { providerDefault: true },
          idempotencyKey: randomUUID(),
        })
      }
      const skillPart = (input: AgentInputPart[]) =>
        input[0]?.type === 'context' && input[0].source === 'context.skills' ? input[0].content : null
      await turn('Review this.')
      await runtime.wait(session.id, 0, 'turn_completed', 2_000)
      expect(starts.at(-1)!.skillFolders).toEqual([read.skill.dir])
      expect(skillPart(sent.at(-1)!)).toContain(read.skill.file)
      await vi.waitFor(() =>
        expect(skillDeliveries(catalogueSkills('acme')[0]!).map((entry) => entry.outcome)).toEqual(['delivered']),
      )
      // Once per start: the next turn on the same process carries no index.
      await turn('And this.')
      await runtime.wait(session.id, 0, 'turn_completed', 2_000)
      await vi.waitFor(() => expect(sent).toHaveLength(2))
      expect(skillPart(sent[1]!)).toBeNull()

      // Switched off: the running process keeps what it has, and the next start is told the list is gone.
      skillStateStore(dataDir).setDisabled('acme:review', true)
      await runtime.stop()
      runtime = boot()
      await turn('Again.')
      await vi.waitFor(() => expect(sent).toHaveLength(3))
      expect(starts.at(-1)!.skillFolders).toEqual([])
      expect(skillPart(sent[2]!)).toMatch(/^These procedures were removed and can't be loaded now, .*: acme:review\.$/)
    } finally {
      registration.dispose()
    }
  })

  // A start gets its own copy, the index drops a skill only once the harness lists it, and the copy goes
  // when the process does. See docs/managed-agents/native-skills.md § Native skills.
  it('gives a driver with its own skill support a folder per start, and indexes only what it has not listed', async () => {
    const seed = await seedTask(testDb, dataDir)
    const folder = join(dataDir, 'package', 'skills', 'review')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'SKILL.md'), '---\nname: review\ndescription: Check a diff.\n---\nRead format.md.\n')
    await writeFile(join(folder, 'format.md'), 'The format.\n')
    const read = readPackageSkill(join(dataDir, 'package'), { id: 'review', path: 'skills/review' })
    if (!read.ok) throw new Error(read.reason)
    const registration = registerSkill('acme', read.skill)
    try {
      skillStateStore(dataDir).approve({ 'acme:review': read.skill.digest })
      const registry = new AgentDriverRegistry()
      const starts: AgentDriverStartOptions[] = []
      const sent: AgentInputPart[][] = []
      let advertise = true
      class NativeDriver extends FakeAgentDriver {
        readonly nativeSkills = true
        override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
          starts.push(options)
          // What Claude Code's adapter reports once it has loaded the session plugins.
          if (advertise) await options.onEvent({ type: 'session_metadata', commands: [{ name: 'acorn-acme:review' }] })
          // A retired start's report counts for nothing in this one.
          else await starts[0]!.onEvent({ type: 'session_metadata', commands: [{ name: 'acorn-acme:review' }] })
          const handle = await super.start(options)
          const send = handle.sendTurn.bind(handle)
          handle.sendTurn = (turn) => {
            sent.push(turn.input)
            return send(turn)
          }
          return handle
        }
      }
      registry.registerNative('fake', () => new NativeDriver())
      const boot = () =>
        new ManagedAgentRuntime({
          db: pluginDb.db,
          dataDir,
          core,
          internalEnv: () => ({}),
          secrets: SECRETS,
          currentUserId: () => null,
          registry,
        })
      runtime = boot()
      const session = await runtime.createSession({
        taskId: seed.taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        config: {},
      })
      const turn = async (text: string) => {
        await runtime!.enqueueTurn(session.id, {
          input: [{ type: 'text', text }],
          source: 'interactive',
          effectivePolicy: { providerDefault: true },
          idempotencyKey: randomUUID(),
        })
      }
      const skillPart = (input: AgentInputPart[]) =>
        input[0]?.type === 'context' && input[0].source === 'context.skills' ? input[0].content : null
      const sessionFolders = join(dataDir, 'agent-skills', session.id)

      await turn('Review this.')
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      const [plugin] = starts[0]!.skillPlugins!
      expect(plugin!.startsWith(sessionFolders)).toBe(true)
      expect(await readFile(join(plugin!, 'skills', 'review', 'format.md'), 'utf8')).toBe('The format.\n')
      expect(starts[0]!.skillFolders).toEqual([join(plugin!, 'skills', 'review')])
      expect(skillPart(sent[0]!)).toBeNull()
      await vi.waitFor(() =>
        expect(skillDeliveries(catalogueSkills('acme')[0]!)).toMatchObject([{ outcome: 'delivered', native: true }]),
      )
      await vi.waitFor(async () =>
        expect((await runtime!.store.requireSession(session.id)).config.skillIndex).toEqual(['acorn-acme:review']),
      )

      // Archived, the process stops and its copy goes. Restored, the next start writes a new one, and
      // with the harness silent the skill reaches the agent through the index, at the copy's path.
      await runtime.patchSession(session.id, { archived: true })
      await expect(readdir(sessionFolders)).resolves.toEqual([])
      await runtime.patchSession(session.id, { archived: false })
      advertise = false
      await turn('And this.')
      await vi.waitFor(() => expect(sent).toHaveLength(2))
      const latest = starts.at(-1)!.skillPlugins![0]!
      expect(latest).not.toBe(plugin)
      expect(skillPart(sent[1]!)).toContain(join(latest, 'skills', 'review', 'SKILL.md'))
      // Only the live start's copy is left.
      expect(await readdir(sessionFolders)).toEqual([latest.split('/').at(-2)])
      // Listed natively before and offered again now, so nothing is named as removed.
      expect(skillPart(sent[1]!)).not.toContain('removed')

      // Shutdown takes the copy with the process.
      await runtime.stop()
      await expect(readdir(sessionFolders)).resolves.toEqual([])
    } finally {
      registration.dispose()
    }
  })

  // docs/mcp.md § Your own servers. Which programs a session starts is the owner's setting: it comes from
  // Settings at creation, only the MCP route changes it, and every start hands the harness the list.
  it('starts a session with the servers switched on in Settings and restarts it when they change', async () => {
    const seed = await seedTask(testDb, dataDir)
    const registry = new AgentDriverRegistry()
    const starts: AgentDriverStartOptions[] = []
    class CaptureDriver extends FakeAgentDriver {
      override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
        starts.push(options)
        return super.start(options)
      }
    }
    registry.registerNative('fake', () => new CaptureDriver())
    runtime = new ManagedAgentRuntime({
      db: pluginDb.db,
      dataDir,
      core,
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
    const linear = await runtime.mcpServers.save('linear', {
      transport: 'stdio',
      command: 'npx',
      args: ['linear-mcp'],
      values: [{ name: 'LINEAR_API_KEY', value: 'lin_api_0123456789', secret: true }],
      enabled: true,
    })
    const docs = await runtime.mcpServers.save('docs', {
      transport: 'http',
      url: 'https://docs.example/mcp',
      values: [],
      enabled: false,
    })
    await runtime.mcpServers.consent('linear', linear.revision)
    await runtime.mcpServers.consent('docs', docs.revision)

    // The request body names `docs`, and is ignored.
    const session = await runtime.createSession({
      taskId: seed.taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: { mcpServers: ['docs'] },
    })
    expect(session.config.mcpServers).toEqual(['linear'])
    await runtime.enqueueTurn(session.id, {
      input: [{ type: 'text', text: 'Use the tools.' }],
      source: 'interactive',
      effectivePolicy: { providerDefault: true },
      idempotencyKey: randomUUID(),
    })
    await runtime.wait(session.id, 0, 'turn_completed', 2_000)
    expect(starts.at(-1)!.mcpServers).toEqual([
      {
        transport: 'stdio',
        name: 'linear',
        command: 'npx',
        args: ['linear-mcp'],
        env: { LINEAR_API_KEY: 'lin_api_0123456789' },
      },
    ])

    // The general config patch cannot switch servers, the same way it cannot touch the tool ceiling.
    const patched = await runtime.patchSession(session.id, { config: { ...session.config, mcpServers: ['docs'] } })
    expect(patched.config.mcpServers).toEqual(['linear'])

    await expect(runtime.setSessionMcpServers(session.id, ['nope'])).rejects.toThrow('MCP server not found: nope.')
    const startsBefore = starts.length
    const view = await runtime.setSessionMcpServers(session.id, ['docs'])
    expect(view.servers).toEqual([
      { name: 'docs', transport: 'http', enabled: true, signIn: null },
      { name: 'linear', transport: 'stdio', enabled: false, signIn: null },
    ])
    await vi.waitFor(() => expect(starts.length).toBe(startsBefore + 1))
    expect(starts.at(-1)!.mcpServers.map((server) => server.name)).toEqual(['docs'])
  })
})

describe('sessions pinned to an extra account', () => {
  // docs/managed-agents/accounts.md: the account is chosen at creation, kept on the session, and handed
  // to the driver as a config folder at every start.
  class AccountDriver extends FakeAgentDriver {
    readonly accounts = { env: 'FAKE_HOME', login: ['login'], logout: ['logout'], overrides: ['FAKE_TOKEN'] }
    readonly signedIn = new Set<string>()
    readonly starts: AgentDriverStartOptions[] = []
    executable: string | undefined

    override async probe(): Promise<AgentProviderDescriptor> {
      return { ...(await super.probe()), ...(this.executable ? { executable: this.executable } : {}) }
    }

    async probeAccount(home: string): Promise<boolean | null> {
      return this.signedIn.has(home)
    }

    override async start(options: AgentDriverStartOptions): Promise<AgentDriverSession> {
      this.starts.push(options)
      return super.start(options)
    }
  }

  let testDb: TestDb
  let pluginDb: TestPluginDb
  let dataDir: string
  let runtime: ManagedAgentRuntime
  let driver: AccountDriver
  let taskId: string
  let terminals: { taskId: string; title: string; command: string; env: Record<string, string> }[]

  beforeEach(async () => {
    testDb = makeTestDb()
    pluginDb = makeTestPluginDb('agents')
    dataDir = await mkdtemp(join(tmpdir(), 'acorn-managed-accounts-'))
    taskId = (await seedTask(testDb, dataDir)).taskId
    driver = new AccountDriver()
    terminals = []
    const registry = new AgentDriverRegistry()
    registry.registerNative('fake', () => driver)
    runtime = new ManagedAgentRuntime({
      openTerminal: async (input) => {
        terminals.push(input)
        return `terminal-${terminals.length}`
      },
      db: pluginDb.db,
      dataDir,
      core: createCoreServices({
        secrets: SECRETS,
        db: testDb.db,
        activeIdentity: memoryIdentityStore(),
        ...testCoreSeams(),
      }),
      internalEnv: () => ({}),
      secrets: SECRETS,
      currentUserId: () => null,
      registry,
    })
  })

  afterEach(async () => {
    await runtime.stop()
    pluginDb.cleanup()
    testDb.cleanup()
    await rm(dataDir, { recursive: true, force: true })
  })

  const create = (input: { account?: string; config?: Record<string, unknown>; resumeProviderSessionRef?: string }) =>
    runtime.createSession({
      taskId,
      providerId: 'fake',
      profileId: 'fake',
      kind: 'interactive',
      config: input.config ?? {},
      ...(input.account ? { account: input.account } : {}),
      ...(input.resumeProviderSessionRef ? { resumeProviderSessionRef: input.resumeProviderSessionRef } : {}),
    })

  it('starts a session that names no account on the default one, unless it resumes a provider reference', async () => {
    for (const name of ['personal', 'work']) {
      await runtime.addAccount('fake', name)
      driver.signedIn.add(join(dataDir, 'agent-accounts', 'fake', name))
    }
    // Unchosen, the first account by name, never the CLI's own login.
    expect((await create({})).config.account).toBe('personal')
    const [listed] = await runtime.setDefaultAccount('fake', 'work')
    expect(listed.defaultAccount).toBe('work')

    expect((await create({})).config.account).toBe('work')
    // The CLI finds a resumed reference only in the folder it was made in, here the CLI's own login.
    expect((await create({ resumeProviderSessionRef: 'fake-old' })).config.account).toBeUndefined()

    await runtime.removeAccount('fake', 'work')
    await runtime.removeAccount('fake', 'personal')
    expect((await create({})).config.account).toBeUndefined()
  })

  it("starts a custom agent's sessions on its own account, and on the default once that account is gone", async () => {
    for (const name of ['personal', 'work']) {
      await runtime.addAccount('fake', name)
      driver.signedIn.add(join(dataDir, 'agent-accounts', 'fake', name))
    }
    const unregister = customAgentRegistry.register({
      id: 'test:reviewer',
      name: 'Reviewer',
      providerId: 'fake',
      profileId: 'fake',
      account: 'work',
      options: {},
      source: { kind: 'plugin', pluginId: 'test' },
    })
    const start = () =>
      runtime.createSession({
        taskId,
        providerId: 'fake',
        profileId: 'fake',
        kind: 'interactive',
        customAgentId: 'test:reviewer',
        config: {},
      })
    try {
      expect((await start()).config.account).toBe('work')
      await runtime.removeAccount('fake', 'work')
      expect((await start()).config.account).toBe('personal')
    } finally {
      unregister()
    }
  })

  it('starts on the account folder only once that account is signed in', async () => {
    const [listed] = await runtime.addAccount('fake', 'work')
    expect(listed.accounts).toEqual([{ name: 'work', authenticated: false, loginCommand: null }])
    await expect(create({ account: 'work' })).rejects.toThrow(/not signed in/)

    const home = join(dataDir, 'agent-accounts', 'fake', 'work')
    driver.signedIn.add(home)
    const session = await create({ account: 'work' })

    expect(session.config.account).toBe('work')
    expect(driver.starts.at(-1)?.accountHome).toBe(home)
  })

  it('keeps an account a fork carries in its config, and refuses one the Node does not hold', async () => {
    await runtime.addAccount('fake', 'work')
    driver.signedIn.add(join(dataDir, 'agent-accounts', 'fake', 'work'))
    expect((await create({ config: { account: 'work' } })).config.account).toBe('work')
    await expect(create({ account: 'other' })).rejects.toThrow(/no account called 'other'/)
  })

  it('starts the default login with no folder', async () => {
    const session = await create({})
    expect(session.config.account).toBeUndefined()
    expect(driver.starts.at(-1)?.accountHome).toBeUndefined()
  })

  it("opens a terminal that runs the CLI, then a shell, on the account's folder", async () => {
    driver.executable = "/opt/fake's cli"
    await runtime.addAccount('fake', 'work')
    await runtime.setAccountDetails('fake', 'work', { label: 'Work' })

    expect(await runtime.openAccountTerminal(taskId, 'fake', 'work')).toEqual({ terminalSessionId: 'terminal-1' })
    expect(terminals).toEqual([
      {
        taskId,
        title: 'Fake managed agent · Work',
        command: `unset FAKE_TOKEN; '/opt/fake'\\''s cli'; exec "\${SHELL:-/bin/sh}" -l`,
        env: { FAKE_HOME: join(dataDir, 'agent-accounts', 'fake', 'work') },
      },
    ])
    await expect(runtime.openAccountTerminal(taskId, 'fake', 'other')).rejects.toThrow(/not found/)
  })

  it("opens a sign-in terminal that runs the CLI's login command on the account's folder", async () => {
    driver.executable = '/opt/fake'
    await runtime.addAccount('fake', 'work')

    await runtime.openAccountTerminal(taskId, 'fake', 'work', true)
    expect(terminals.at(-1)?.command).toBe(`unset FAKE_TOKEN; '/opt/fake' login; exec "\${SHELL:-/bin/sh}" -l`)
  })

  it('notices a sign-in in the terminal it opened on a signed-out account', async () => {
    driver.executable = '/opt/fake'
    await runtime.addAccount('fake', 'work')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await runtime.openAccountTerminal(taskId, 'fake', 'work')
      driver.signedIn.add(join(dataDir, 'agent-accounts', 'fake', 'work'))
      await vi.advanceTimersByTimeAsync(5_000)
      const work = async () =>
        (await runtime.providers.list()).find((provider) => provider.id === 'fake')?.accounts?.[0]?.authenticated
      await vi.waitFor(async () => expect(await work()).toBe(true))
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails a start whose account was removed', async () => {
    await runtime.addAccount('fake', 'work')
    driver.signedIn.add(join(dataDir, 'agent-accounts', 'fake', 'work'))
    const session = await create({ account: 'work' })
    await runtime.removeAccount('fake', 'work')
    expect((await runtime.providers.list()).find((provider) => provider.id === 'fake')?.accounts).toEqual([])
    await expect(runtime.accountEnv(session)).rejects.toThrow(/was removed/)
  })
})
