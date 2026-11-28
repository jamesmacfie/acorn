// Claude Code as a launch spec. The generic driver owns everything past the spawn: the ACP connection,
// the normalizer, the session lifecycle.
//
// `id` is `claude` and `profileId` is `claude-code`. Both names predate this seam and both are
// persisted, the first on every session row, the second on session rows and workflow steps
// (docs/managed-agents/harnesses.md § Harnesses).
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeFileGuardPolicy, FILE_GUARD_MATCHER, toolOutputDir } from '@acorn/plugin-api/node'
import { sessionCustomAgent } from '../../shared/customAgents'
import { LOOP_HOOK_TIMEOUT_SECONDS, type AgentLoopHookEvent } from '../../contract/loopHook.ts'
import type { HarnessLaunchSpec } from './harness'
import type { AgentDriverLoopHooks, AgentDriverReadBlock } from './types'

const nodeRequire = createRequire(import.meta.url)

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/** The default login's config folder, which an account borrows skills and settings from. */
const defaultClaudeHome = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

/** The `hooks` entry for Claude's settings: one command hook per point that has a handler. Claude runs
 *  these beside the person's own hooks, and a deny from any of them refuses the call. */
export function claudeLoopHookSettings(bridge: AgentDriverLoopHooks): Record<string, unknown> {
  const entry = (event: AgentLoopHookEvent) => [
    {
      matcher: '*',
      hooks: [
        {
          type: 'command',
          command: [bridge.command, ...bridge.args, 'claude', event].map(shellQuote).join(' '),
          timeout: LOOP_HOOK_TIMEOUT_SECONDS,
        },
      ],
    },
  ]
  return {
    ...(bridge.beforeTool ? { PreToolUse: entry('PreToolUse') } : {}),
    ...(bridge.afterTool ? { PostToolUse: entry('PostToolUse') } : {}),
  }
}

// How long Claude waits for the file guard. It reads a few paths and exits, so this is generous.
const FILE_GUARD_TIMEOUT_SECONDS = 10

/** Claude Code's settings for a session kept out of the data root (docs/managed-agents/read-block.md).
 *  The sandbox confines every shell command and the processes it starts. Claude's own file tools run
 *  outside it, so a PreToolUse hook runs the file guard on each call, which checks the real path against
 *  the block, including a file created after the start. The deny rules keep Claude's own permission
 *  check out of the entries that existed at the start too, so the guard isn't the only line. */
export function claudeReadBlockSettings(block: AgentDriverReadBlock): {
  sandbox: Record<string, unknown>
  deny: string[]
  preToolUse: unknown[]
} {
  const policy = encodeFileGuardPolicy({
    dataDir: [block.dataDir, ...block.clientDirs],
    read: block.readable,
    write: [block.worktree, ...block.writable],
    writeDenied: block.writeDenied,
  })
  return {
    sandbox: {
      enabled: true,
      // Without this, the agent can rerun a refused command outside the sandbox, and in
      // skip-permissions mode nothing asks first.
      allowUnsandboxedCommands: false,
      // A machine that can't run the sandbox refuses the session rather than running it unconfined.
      failIfUnavailable: true,
      filesystem: {
        denyRead: [block.dataDir, ...block.clientReadDenied],
        allowRead: block.readable,
        allowWrite: block.writable,
        denyWrite: block.writeDenied,
      },
      ...(block.loopback ? { network: { allowedDomains: [block.loopback] } } : {}),
    },
    // `//` anchors at the filesystem root, as the skill allow rules below do.
    deny: block.hidden.flatMap((path) => [
      `Read(/${path})`,
      `Read(/${path}/**)`,
      `Edit(/${path})`,
      `Edit(/${path}/**)`,
    ]),
    preToolUse: [
      {
        matcher: FILE_GUARD_MATCHER,
        hooks: [
          {
            type: 'command',
            command: [block.fileGuard.command, ...block.fileGuard.args, policy].map(shellQuote).join(' '),
            timeout: FILE_GUARD_TIMEOUT_SECONDS,
          },
        ],
      },
    ],
  }
}

export const claudeHarness: HarnessLaunchSpec = {
  id: 'claude',
  profileId: 'claude-code',
  label: 'Claude Code',
  glyph: 'brand:agents/claude',
  spawn: {
    // Resolved host-side, not from a plugin directory. The adapter is a dependency of the desktop
    // bundle (apps/desktop/package.json), so only `createRequire` can find it. A contributed harness
    // uses the same `entry` form with its installed package directory joined on.
    entry: () => nodeRequire.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js'),
    // The adapter drives the `claude` CLI and needs to be told where it is.
    requires: { command: 'claude', env: 'CLAUDE_CODE_EXECUTABLE' },
  },
  envPassthrough: ['CLAUDE_CODE_*'],
  // Claude Code 2.1.292 keeps the appended prompt a session was created with and ignores a new one on
  // resume, so nothing that can change between starts goes there. Attendance instructions are fixed at
  // session creation, so they can. The skills index goes ahead of a turn instead
  // (docs/managed-agents/skills.md § Delivery). Each skill's folder gets a read-only allow rule
  // (`//` anchors at the filesystem root), so the agent reads a body without a prompt and gains no write
  // access anywhere new. Flag settings are per process, so the rule follows the current index.
  //
  // The skills themselves go in as session plugins, the Agent SDK's `plugins` option, which the adapter
  // passes through unchanged and the SDK turns into `--plugin-dir` on a create and a resume alike. Unlike
  // the appended prompt, a resume loads the plugins it's given. See
  // docs/managed-agents/native-skills.md § Native skills.
  nativeSkills: true,
  // acorn's bridge goes in as command hooks in the same flag settings, which Claude Code runs beside the
  // person's own and never writes anywhere (claudeLoopHookSettings, docs/managed-agents/loop-hooks.md).
  // Like the allow rules, flag settings follow each process, so a resume installs what has a handler now.
  loopHooks: true,
  // The read block goes in the same flag settings, so like the hooks it applies from each start.
  readBlock: true,
  // The user's settings only, which leaves out the checkout's `.claude/` settings, hooks, skills, and
  // `CLAUDE.md`, and only the MCP servers acorn passes.
  untrusted: true,
  acpSessionMeta: (session, skills, loopHooks, attendanceInstructions, readBlock, untrusted) => {
    const append = [
      sessionCustomAgent(session.config)?.instructions,
      attendanceInstructions,
      typeof session.config.standingContext === 'string' ? session.config.standingContext : undefined,
    ]
      .filter(Boolean)
      .join('\n\n')
    const block = readBlock ? claudeReadBlockSettings(readBlock) : null
    // The task's saved tool results sit outside the worktree, and a cut result's marker points there.
    const allow = [...skills.folders, toolOutputDir(session.taskId)].map((dir) => `Read(/${dir}/**)`)
    const permissions = { permissions: { allow, ...(block ? { deny: block.deny } : {}) } }
    const plugins = skills.plugins.length ? { plugins: skills.plugins.map((path) => ({ type: 'local', path })) } : {}
    const bridged = loopHooks ? claudeLoopHookSettings(loopHooks) : {}
    const preToolUse = [...(block?.preToolUse ?? []), ...((bridged.PreToolUse as unknown[] | undefined) ?? [])]
    const hookSettings = { ...bridged, ...(preToolUse.length ? { PreToolUse: preToolUse } : {}) }
    const hooks = Object.keys(hookSettings).length ? { hooks: hookSettings } : {}
    return {
      claudeCode: {
        // The adapter drops the SDK's raw messages unless a session asks for them. A background
        // command's exit arrives only as `task_notification`, and the work Claude starts itself when
        // one ends shows only in `session_state_changed` (./claudeBackgroundCommands.ts).
        emitRawSDKMessages: [
          { type: 'system', subtype: 'task_notification' },
          { type: 'system', subtype: 'session_state_changed' },
        ],
        options: {
          settings: {
            // Claude Code otherwise waits out a usage limit and continues inside its own process. Off,
            // so the durable runtime owns the timer, the opt-out setting, restart recovery, and the
            // transcript notice, the same as for Codex and contributed harnesses.
            autoContinueAtUsageLimit: false,
            ...permissions,
            ...hooks,
            ...(block ? { sandbox: block.sandbox } : {}),
          },
          ...plugins,
          ...(untrusted ? { settingSources: ['user'], strictMcpConfig: true } : {}),
        },
      },
      ...(append ? { systemPrompt: { append } } : {}),
    }
  },
  // A custom agent's instructions go in the same appended system prompt, read from the snapshot the
  // session was created with, so a resume appends exactly what the create did.
  systemPromptInstructions: true,
  // The CLI reloads a session from its own store, which `--resume` and the terminal handoff both rely
  // on. Compaction is the CLI's `/compact`, but ACP cannot request it, so it stays undeclared until
  // the adapter carries it.
  quirks: { sessionPersistence: true },
  // claude-agent-acp pushes a second prompt straight into Claude Code's input, and Claude Code reads it
  // at its next step. docs/testing/claude-steering-spike-2026-10-13.md records the wire.
  promptQueueing: true,
  // Claude Code 2.1 and later also name their macOS Keychain entry after the folder, so two folders
  // hold two logins there too. CLAUDE_CODE_OAUTH_TOKEN would beat the folder's login, and the
  // passthrough above carries it.
  accounts: {
    env: 'CLAUDE_CONFIG_DIR',
    login: ['auth', 'login'],
    logout: ['auth', 'logout'],
    overrides: ['CLAUDE_CODE_OAUTH_TOKEN'],
    // `synced` holds the skills claude.ai syncs for a login, which differ between accounts.
    skills: {
      shared: () => join(defaultClaudeHome(), 'skills'),
      folder: 'skills',
      own: ['synced'],
    },
    // The person's permission mode, model, hooks, and plugins live here, and the CLI and the ACP
    // adapter read it only from the account's folder.
    settings: { shared: () => join(defaultClaudeHome(), 'settings.json'), file: 'settings.json' },
  },
  probeAuth: async (executable, env) => (await import('./authProbe')).probeClaudeAuthentication(executable, env),
}
