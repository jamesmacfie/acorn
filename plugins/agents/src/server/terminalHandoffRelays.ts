// Continuing a managed session in a task terminal, loaded on the first handoff. The terminal resumes
// the provider's own session with the session's MCP servers (docs/mcp/sign-in.md). A signed-in
// server's token stays on the node, so a session continued in a terminal reaches that server through
// a relay of its own. The relay belongs to the terminal, not the session, and closes when it stops.
// Reviewed servers still go to the terminal directly, as they did before sign-in existed.
import { randomUUID } from 'node:crypto'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { getProfile, resolveCommand, type CoreServices } from '@acorn/plugin-api/node'
import type { TerminalSessions } from '@acorn/plugin-terminal/contract/sessions.ts'
import type { AgentSession } from '../contract/wire.ts'
import { sessionMcpSelection } from '../shared/mcpServers'
import type { AgentDriverMcpServer } from './drivers/types'
import type { McpReviewManager } from './mcpReviewManager'
import type { AgentMcpServerStore } from './mcpServerStore'
import type { claudeHandoffMcp, codexHandoffMcp } from './profiles/mcpCommands'
import type { ManagedAgentRuntime } from './sessions/runtime'
import { handoffArgs } from './untrusted'

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** Opens a task terminal that resumes `session` in its provider's CLI, and answers the terminal's ID. */
export async function startTerminalHandoff(
  session: AgentSession,
  deps: {
    runtime: ManagedAgentRuntime
    core: Pick<CoreServices, 'tasks' | 'projects'>
    sessions: TerminalSessions | undefined
    // Passed in rather than imported, because importing a module the boot graph loads from this lazily
    // loaded one splits it out of the boot chunk, and the split grows the boot graph.
    /** Acorn's own MCP server for the session, when its folder doesn't register it (`acornMcpServers`). */
    acornServers(session: AgentSession): AgentDriverMcpServer[]
    /** How each harness's CLI takes MCP servers on its command line. */
    handoffMcp: { claude: typeof claudeHandoffMcp; codex: typeof codexHandoffMcp }
  },
): Promise<string> {
  const { runtime, core, sessions } = deps
  if (!session.providerSessionRef) throw new Error('The provider session cannot be resumed in a terminal.')
  const profile = getProfile(session.profileId)
  if (profile.id !== session.profileId || !profile.resumeArgv) {
    throw new Error(`Profile '${session.profileId}' does not support terminal resume.`)
  }
  if (!sessions) throw new Error('Terminal engine is unavailable.')
  const resume = profile.resumeArgv(resolveCommand(profile), session.providerSessionRef)
  // The session's MCP servers go with it, because `--resume` alone starts without them
  // (docs/mcp.md § Your own servers). A contributed harness has no terminal spelling for them yet.
  const mcp = await runtime.mcpServers.resolve(
    sessionMcpSelection(session.config),
    'agent MCP server: continue in a terminal',
  )
  // Signed-in servers reach the terminal through relays of its own (relayHandoffServers).
  const relayOwner = `terminal-handoff-${randomUUID()}`
  const closeRelays = async () => (await runtime.mcpReviews.built())?.closeSession(relayOwner)
  try {
    const servers = await relayHandoffServers(
      mcp,
      relayOwner,
      () => runtime.mcpReviews.get(),
      (name, url) => runtime.mcpServers.signedFetch(name, url),
    )
    // A Claude session on an account also needs acorn's own server, which its folder doesn't have. It
    // carries no login of its own: Claude passes the terminal's environment to every server it
    // starts, and the terminal holds its own task login.
    // The persisted profile IDs, compared as text for the reason the deps are passed in.
    const handoff =
      profile.id === 'claude-code'
        ? deps.handoffMcp.claude([...deps.acornServers(session), ...servers])
        : profile.id === 'codex'
          ? deps.handoffMcp.codex(servers, mcp.secrets)
          : { args: [], env: {} }
    const args = await handoffArgs(core, session.taskId, profile, [...resume.args, ...handoff.args])
    const terminal = await sessions.create({
      taskId: session.taskId,
      profileId: session.profileId,
      title: `${session.title} · terminal`,
      command: [resume.file, ...args].map(shellQuote).join(' '),
      // The CLI finds the session only in the folder of the account it started under.
      env: { ...handoff.env, ...(await runtime.accountEnv(session)) },
      agentSessionId: session.id,
    })
    await closeWhenStopped(sessions, terminal.id, closeRelays)
    return terminal.id
  } catch (error) {
    await closeRelays()
    throw error
  }
}

type Resolved = Awaited<ReturnType<AgentMcpServerStore['resolve']>>

/** The servers to hand the terminal, each signed-in one swapped for a relay owned by `owner`. */
export async function relayHandoffServers(
  resolved: Pick<Resolved, 'servers' | 'revisions'>,
  owner: string,
  relays: () => Promise<McpReviewManager>,
  signedFetch: (name: string, url: string) => Promise<FetchLike>,
): Promise<AgentDriverMcpServer[]> {
  return Promise.all(
    resolved.servers.map(async (server) => {
      const identity = resolved.revisions[server.name]
      if (!identity?.signIn || server.transport !== 'http') return server
      return (await relays()).prepare(server, owner, {
        revision: identity.revision,
        review: false,
        signedFetch: await signedFetch(server.name, server.url),
      })
    }),
  )
}

/** Runs `close` once the terminal stops, including a terminal that stopped before this began watching. */
export async function closeWhenStopped(
  sessions: Pick<TerminalSessions, 'onStopped' | 'list'>,
  terminalId: string,
  close: () => Promise<void>,
): Promise<void> {
  const stopWatching = sessions.onStopped((stopped) => {
    if (stopped !== terminalId) return
    stopWatching()
    void close()
  })
  if (!(await sessions.list()).some((terminal) => terminal.id === terminalId && terminal.status === 'running')) {
    stopWatching()
    await close()
  }
}
