import { describe, expect, it } from 'vitest'
import { wsChannelPrefixes } from '@acorn/client-core/infra/node'

// A wrong prefix is a silent drop. This pins the set after the shell's plugins have registered, so a channel that stops
// being claimed (a typo, or a plugin whose client half forgot to register) fails here rather than
// showing up as a pane that never updates.
//
// Core registers eagerly; compiled plugins register in the post-paint pass.
describe('registered ws channel prefixes', () => {
  it('are exactly the twenty the app expects', async () => {
    const { startClientPlugins } = await import('../../src/client/activate')
    await startClientPlugins()
    // term, workflow, plugins, tasks, connection, head, run, agent-session, project, terminal,
    // workspace, workspace-projects, worktree, ws and host are core's: term is transport on both ends,
    // workflow:notice feeds core's notification pipeline, `ws:shed` is the hub apologising for frames it
    // dropped under load, `host:pressure` is the Node saying its machine is saturated, and the rest are the node announcing one of its own facts moved
    // (docs/plugins/events.md § Hearing a core event). `agent-session` rather than `agent` because the
    // latter is the agents plugin's own prefix. `plugin` (singular, one letter from `plugins` and
    // deliberately distinct) is the namespace core claims for every loaded plugin's own live channel.
    // docker, editor and agent are their plugins'. `editor` is the editor pane's `$EDITOR`-in-a-PTY
    // handoff.
    expect(wsChannelPrefixes()).toEqual([
      'agent',
      'agent-session',
      'connection',
      'docker',
      'editor',
      'head',
      'host',
      'plugin',
      'plugins',
      'project',
      'run',
      'tasks',
      'term',
      'terminal',
      'workflow',
      'workspace',
      'workspace-projects',
      'workspaces-mode',
      'worktree',
      'ws',
    ])
  })
})
