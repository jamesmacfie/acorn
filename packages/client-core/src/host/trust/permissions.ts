import type {
  NodePluginPermissions,
  PluginInputLine,
  PluginSkillLine,
  PluginAgentToolGrant,
  PluginContextSectionGrant,
  PluginContributions,
  PluginCustomAgentGrant,
  PluginExtensionGrant,
  PluginHarnessGrant,
  PluginKeyClaimGrant,
  PluginNavigationDestinationGrant,
  PluginScheduleGrant,
  PluginTaskCheckGrant,
  PluginWebviewGrant,
} from '@acorn/protocol/api.ts'
import {
  DISCLOSED_NODE_POINTS,
  isExtensionPointKind,
  isHookMode,
  type CoreExclusiveSlot,
  type ExtensionPointKind,
  type HookMode,
} from '@acorn/protocol/extensionPoints.ts'
import {
  pluginAgentToolGrants,
  pluginContextSectionGrants,
  pluginCustomAgentGrants,
  pluginExtensionGrants,
  pluginHarnessGrants,
  pluginKeyClaimGrants,
  pluginNavigationDestinationGrants,
  pluginScheduleGrants,
  pluginTaskCheckGrants,
  pluginWebviewGrants,
} from '@acorn/protocol/plugin/grants.ts'
import { describeCadence } from '@acorn/protocol/schedules.ts'
import type { LoadedPluginCapabilityId } from '@acorn/protocol/plugin/ids.ts'
import { DATA_FEED_LIMITS } from '@acorn/protocol/eventFeeds.ts'
import { formatChord } from '../../features/tasks/paneShortcuts'
import { describeChannel } from '../frames/channels'
import { describeScope, GRANTABLE_SCOPES } from '../frames/scopes'

// What a plugin's permissions read as in the trust prompt (PluginTrustDialog.tsx). Node grants are
// enforced by the isolated worker and host RPC; API/events are enforced by the client broker.
//
// A plain module rather than exports on the dialog, so a node-env suite can import it. A .tsx does not
// parse under plain Node with no Solid plugin.
//
// For why the update diff runs on `key` and never on `text`, see docs/security/plugin-bundles.md § Third-party plugin
// bundles, "What 'gained' means".
export type PermissionLine = {
  // The stable grant identifier the update diff compares. Never shown.
  key: string
  // The human sentence. Free to change at any time.
  text: string
  icon: string
  high: boolean
  // A second, quieter sentence under the line, when the line alone would overstate or understate it.
  detail?: string
}

/** What a description table holds for one grant: the copy plus how the prompt draws it. */
export type GrantDescription = { text: string; icon: string; high?: boolean }

const line = (key: string, description: GrantDescription): PermissionLine => ({
  key,
  text: description.text,
  icon: description.icon,
  high: description.high ?? false,
})

const NODE_CORE_DESCRIPTIONS: Readonly<Record<string, GrantDescription>> = {
  fs: { text: 'Read and write task files', icon: 'file-text' },
  git: { text: 'Read repository history and run Git commands', icon: 'git-branch' },
  tasks: { text: 'Read task details', icon: 'list' },
  context: { text: 'Read task launch context', icon: 'info' },
  // High because it spends the owner's provider usage. The daily allowance on the plugin's page bounds
  // only the calls that let acorn pick the backend (docs/integrations/model-providers.md § Plugin model grants).
  models: {
    text: 'Generate text with your model providers and installed agent CLIs, which spends their usage',
    icon: 'sparkles',
    high: true,
  },
  'data:query': { text: 'Query the databases you’ve connected', icon: 'database' },
  'data:write': { text: 'Change data in the databases you’ve connected', icon: 'database', high: true },
  prefs: { text: 'Read and write this plugin’s saved state', icon: 'database' },
  identity: { text: 'Read the node owner identity', icon: 'user-round' },
  // High for the same reason the three below are: it reads something the plugin did not produce.
  // A sink sees every record from every owner — core's request timings, another plugin's schedule
  // runs, and the log lines of packages the owner installed for a different reason
  // (docs/security/plugin-node-realm.md § Telemetry sinks). Writing telemetry needs no grant and gets no line.
  telemetry: {
    text: 'Read this node’s telemetry: request timings, schedule and hook runs, logs, and error names from every plugin',
    icon: 'activity',
    high: true,
  },
  // The three that hand over where code lives on disk, and the reason `high` exists.
  'projects:read': {
    text: 'Read projects, including where every codebase lives on disk',
    icon: 'folder-tree',
    high: true,
  },
  'projects:config': { text: 'Read every project’s build, dev and database scripts', icon: 'file-cog', high: true },
  'projects:write': {
    text: 'Create and update projects, including their on-disk locations, and clone Git repositories onto this Node. Projects it adds or moves stay untrusted, so their code doesn’t run until you trust them',
    icon: 'folder-plus',
    high: true,
  },
}

// Every capability acorn's own plugins publish to loaded plugins, in the host's words. The record type
// makes a newly published id a compile error until it has a sentence here. A built-in's other
// capabilities are refused to a loaded plugin, so an id missing from this table can only be another
// installed plugin's, whose own prompt said what it can do.
const CAPABILITY_DESCRIPTIONS: Readonly<Record<LoadedPluginCapabilityId, GrantDescription>> = {
  'agents.sessionExecute': {
    text: 'Run turns in your agent sessions, which spends their usage and lets them act in the task',
    icon: 'bot',
    high: true,
  },
  'agents.profiles': { text: 'See which agent harnesses can run its turns', icon: 'bot' },
  'agents.sessionControl': {
    text: 'Stop your agent sessions’ turns, and change their model, reasoning effort, and other options, which changes what they spend',
    icon: 'sliders-horizontal',
    high: true,
  },
  'agents.turns': { text: 'See when your agent sessions’ turns start and finish, without their messages', icon: 'bot' },
  'agents.requests': { text: 'See the questions and approvals your agent sessions are waiting on', icon: 'bot' },
  'agents.sessions': { text: 'See each task’s agent sessions', icon: 'bot' },
  'agents.reviewInput.v1': {
    text: 'Read a finished turn’s message, its context, and the agent’s reply',
    icon: 'messages-square',
    high: true,
  },
  'agents.activity.v1': {
    text: 'See which tools and subagents your agent sessions use, without their input or output',
    icon: 'activity',
  },
  'agents.draftAttachments': {
    text: 'Read and change the images in a message you haven’t sent yet',
    icon: 'image',
  },
  'agents.transcriptMedia': { text: 'Read the files and images your agent sessions sent or made', icon: 'image' },
  'editor.files': { text: 'Read files in your task worktrees', icon: 'file-text' },
  'browser.captures': { text: 'See which browser captures a task kept', icon: 'image' },
  'github.mirror': {
    text: 'Read the GitHub repositories and pull requests acorn keeps for you, including private ones',
    icon: 'git-pull-request',
    high: true,
  },
  'memory.library': { text: 'Read your saved project and private memories', icon: 'brain', high: true },
  'preview.urls': { text: 'See each task’s preview address', icon: 'globe' },
  'workflows.gates': { text: 'See which workflow steps are waiting for your approval', icon: 'list-checks' },
}

const describeCapability = (id: string): GrantDescription =>
  (CAPABILITY_DESCRIPTIONS as Readonly<Record<string, GrantDescription>>)[id] ?? {
    text: `Use capability ${id} from another installed plugin`,
    icon: 'puzzle',
  }

// One line for everything this acorn could not name.
//
// The count is part of the key, and that is the point of the line. One unrecognised request becoming
// three is a widening this shell cannot describe, and a constant key would let it slide past the
// update prompt unremarked.
const ignoredLine = (key: string, count: number, kind = ''): PermissionLine => ({
  key: `${key}:${count}`,
  text: `${count} ${kind}${kind ? ' ' : ''}request${count === 1 ? '' : 's'} this version of acorn does not recognise (ignored)`,
  icon: 'circle-dashed',
  high: false,
})

export const nodePermissionLines = (permissions: NodePluginPermissions): PermissionLine[] => {
  const core = permissions.node.core.flatMap((facet) => {
    const description = NODE_CORE_DESCRIPTIONS[facet]
    return description ? [line(`node.core:${facet}`, description)] : []
  })
  const ignored = permissions.node.core.length - core.length
  return [
    ...(permissions.node.secrets
      ? [
          line('node.secrets', {
            text: 'Use your saved credentials to make requests on its behalf',
            icon: 'key-round',
            high: true,
          }),
        ]
      : []),
    ...(permissions.node.exec
      ? [line('node.exec', { text: 'Run commands on the node', icon: 'square-terminal', high: true })]
      : []),
    ...(permissions.node.dataFolder
      ? [line('node.dataFolder', { text: 'Store files in its own folder on this Node', icon: 'folder-plus' })]
      : []),
    ...(permissions.node.sockets
      ? [line('node.sockets', { text: 'Open unrestricted network connections', icon: 'globe', high: true })]
      : []),
    ...permissions.node.net.map((host) =>
      line(`node.net:${host}`, {
        text: host === '*' ? 'Send requests to any network host' : `Reach ${host}`,
        icon: 'globe',
        high: host === '*',
      }),
    ),
    ...(permissions.node.env ?? []).map((name) =>
      line(`node.env:${name}`, { text: `Read the node environment value ${name}`, icon: 'key-round', high: true }),
    ),
    ...(permissions.node.files ?? []).map(({ env, access }) =>
      line(`node.file:${env}:${access}`, {
        text: `${access === 'read-write' ? 'Read and write' : 'Read'} the local file configured by ${env}`,
        icon: 'file-text',
        high: true,
      }),
    ),
    ...core,
    ...permissions.node.capabilities.map((id) => line(`node.capability:${id}`, describeCapability(id))),
    ...(ignored ? [ignoredLine('node.ignored', ignored, 'node permission')] : []),
  ]
}

// `pluginId` tells a plugin channel apart from another plugin's; without it every one reads as its own.
export const uiPermissionLines = (permissions: NodePluginPermissions, pluginId?: string): PermissionLine[] => {
  // Classify instead of echoing. These strings came from an untrusted manifest, and every sentence
  // under "Enforced" has to be copy the host owns. The key is the scope name, which is host-recognised
  // by this point.
  const scopes = permissions.api.flatMap((scope) => {
    if (!GRANTABLE_SCOPES.includes(scope)) return []
    const description = describeScope(scope)
    return description ? [line(scope, description)] : []
  })
  const events = permissions.events.flatMap((channel) => {
    // No shape guard first: `describeChannel` already answers "nothing this build can describe" with
    // undefined, for the node-side catalogue as well as the frame one. A guard that knew only about
    // frames would send an enforced node grant to the "ignored" line, a lie about what the owner is
    // consenting to.
    const description = describeChannel(channel, pluginId)
    return description ? [line(channel, description)] : []
  })
  const ignored = permissions.api.length + permissions.events.length - scopes.length - events.length
  return [...scopes, ...events, ...(ignored ? [ignoredLine('ui.ignored', ignored)] : [])]
}

export const webviewGrants = (contributions: PluginContributions): PluginWebviewGrant[] =>
  pluginWebviewGrants(contributions)

export const webviewPermissionLines = (grants: readonly PluginWebviewGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.surface.localeCompare(b.surface))
    .map((grant) => {
      const hosts = [...grant.hosts].sort()
      // The hosts are part of the grant, not decoration, so they belong in the key: widening a
      // surface's host list has to read as newly requested.
      return line(`webview:${grant.surface}:${hosts.join(' ')}`, {
        text: `Show web pages from ${hosts.join(', ')} in the "${grant.label}" pane`,
        icon: 'app-window',
      })
    })

export const scheduleGrants = (contributions: PluginContributions): PluginScheduleGrant[] =>
  pluginScheduleGrants(contributions)

// A `Declared` line rather than an `Enforced` one, because this is the plugin's own node code and
// nothing checks what it does once it starts. What the line adds is when it runs, with no client open,
// which a person cannot discover by using the plugin.
//
// The cadence is part of the key, so a package that moves from daily to every five minutes reads as
// newly requested.
export const schedulePermissionLines = (grants: readonly PluginScheduleGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((grant) =>
      line(`schedule:${grant.id}:${JSON.stringify(grant.cadence)}`, {
        text: `Run “${grant.label}” on the node ${describeCadence(grant.cadence)}, with nobody watching`,
        icon: 'clock',
      }),
    )

export const taskCheckGrants = (contributions: PluginContributions): PluginTaskCheckGrant[] =>
  pluginTaskCheckGrants(contributions)

// `Declared`, like a schedule and for the same reason: the plugin's own node code runs and nothing
// checks it. What the line adds is that archiving a task asks this package, and that a check which can
// clean up will offer to change something.
//
// Two sentences rather than one with a clause, because the second fact is worth reading twice.
// `cleansUp` is in the key, so a version that starts offering a cleanup reads as newly requested.
export const taskCheckPermissionLines = (grants: readonly PluginTaskCheckGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((grant) =>
      line(`task-check:${grant.id}:${grant.cleansUp}`, {
        text: grant.cleansUp
          ? 'Check a task before you archive it, and offer to clean up after it'
          : 'Check a task before you archive it',
        icon: 'archive',
      }),
    )

export const harnessGrants = (contributions: PluginContributions): PluginHarnessGrant[] =>
  pluginHarnessGrants(contributions)

// `Enforced`, and the only line in that group that names a program. The claim does not depend on the
// plugin behaving: the host spawns this command with these arguments and nothing else, and the plugin
// never gets a process of its own (docs/managed-agents/harnesses.md § Harnesses).
//
// `high`, because "acorn will run this binary" is the fact an owner most needs to read.
//
// The environment is a second sentence, and both it and the command are in the key, so a version that
// swaps the binary or widens the globs reads as newly requested.
//
// A one-shot text mode is its own line rather than a clause on the first, because it is a second
// program invocation: different arguments, no session, and it runs whenever the owner picks the
// harness from a Generate list rather than when they open an agent pane. Its arguments are in their own
// key for the same reason the spawn's are, so changing them asks again.
export const harnessPermissionLines = (grants: readonly PluginHarnessGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.id.localeCompare(b.id))
    .flatMap((grant) => {
      const run =
        grant.kind === 'command'
          ? `Run “${grant.run}” as the “${grant.label}” agent`
          : `Run JavaScript this package ships (${grant.run}) as the “${grant.label}” agent`
      const env = grant.env.length ? ` and pass it ${grant.env.join(', ')} from this node’s environment` : ''
      return [
        line(`harness:${grant.id}:${grant.kind}:${grant.run}:${grant.env.join(' ')}`, {
          text: `${run}${env}`,
          icon: 'bot',
          high: true,
        }),
        ...(grant.oneShot
          ? [
              line(`harness:${grant.id}:oneShot:${grant.oneShot}`, {
                text: `Runs “${grant.oneShot}” to generate text`,
                icon: 'sparkles',
                high: true,
              }),
            ]
          : []),
      ]
    })

export const agentToolGrants = (contributions: PluginContributions): PluginAgentToolGrant[] =>
  pluginAgentToolGrants(contributions)

export const agentToolPermissionLines = (grants: readonly PluginAgentToolGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((grant) =>
      line(`agent-tool:${grant.id}:${grant.risk}:${grant.requiresSession}:${grant.maxOutputBytes}`, {
        text: `Offer a ${grant.risk} agent tool${grant.requiresSession ? ' only during an active agent session' : ''}: ${grant.description}`,
        icon: 'puzzle',
        high: grant.risk !== 'read',
      }),
    )

export const contextSectionGrants = (contributions: PluginContributions): PluginContextSectionGrant[] =>
  pluginContextSectionGrants(contributions)

export const contextSectionPermissionLines = (grants: readonly PluginContextSectionGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((grant) =>
      line(`context-section:${grant.id}:${grant.defaultIncluded}:${grant.maxBytes}:${grant.maxTokens}`, {
        text: `${grant.defaultIncluded ? 'Include' : 'Offer'} “${grant.label}” in task context, bounded to ${grant.maxBytes} bytes and ${grant.maxTokens} tokens`,
        icon: 'notepad-text',
      }),
    )

export const customAgentGrants = (contributions: PluginContributions): PluginCustomAgentGrant[] =>
  pluginCustomAgentGrants(contributions)

// `Declared`, beside the context sections, because the host holds the shape but the words are the
// plugin's own: text it puts into the system prompt of every session an owner starts from the agent.
// The instructions are in the sentence and in the key, so the owner reads what the agent will be told
// and a version that changes one word asks again (docs/managed-agents/custom-agents.md § Custom agents).
export const customAgentPermissionLines = (grants: readonly PluginCustomAgentGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((grant) =>
      line(`custom-agent:${grant.id}:${grant.harness}:${grant.maxToolRisk ?? ''}:${grant.instructions ?? ''}`, {
        text: `Add the “${grant.name}” agent to New, running on ${grant.harness}${
          grant.instructions ? `, and tell every session started from it: “${grant.instructions}”` : ''
        }`,
        icon: 'bot',
        high: !!grant.instructions,
      }),
    )

export const keyClaimGrants = (contributions: PluginContributions): PluginKeyClaimGrant[] =>
  pluginKeyClaimGrants(contributions)

export const extensionGrants = (pluginId: string, contributions: PluginContributions): PluginExtensionGrant[] =>
  pluginExtensionGrants(pluginId, contributions)

// The cross-plugin lines, under `Enforced` rather than `Declared`. The host delivers only to points a
// manifest declared, draws only the descriptor shapes it knows, and never puts a replacement on screen
// the owner did not pick in settings. None of it depends on the plugin behaving.
//
// The copy is the host's. `label` is manifest text and reaches the sentence as an interpolated string,
// as a webview surface's label does, so a plugin cannot phrase its own grant.
const EXTENSION_KIND_ICON: Record<PluginExtensionGrant['kind'], string> = {
  hosts: 'door-open',
  extends: 'puzzle',
  replaces: 'replace',
}

const CORE_SURFACE_COPY: Record<CoreExclusiveSlot, string> = {
  'rail.taskList': 'Draws the task list in the rail',
  'pane.switcher': 'Draws the pane switcher for every task',
  rail: 'Draws the left rail and places the task list',
  topbar: 'Draws the top bar and places plugin status items',
}

/**
 * What the owner's half of each kind reads as, and what the contributor's does.
 *
 * Two tables rather than one sentence with a noun slot, because the verbs differ: rows are added,
 * marks are put on things, UI is drawn, a box is placed, and a decision is taken part in. A generated
 * sentence would have read as one in four cases and as machine output in the rest.
 *
 * `%s` is the owner plugin's id on the contributor side, minted by the host from the point reference.
 * The label is manifest text and is quoted, the way a webview surface's label is.
 */
const HOSTS_COPY: Record<ExtensionPointKind, string> = {
  rows: 'Let other plugins add rows to its “%l” list',
  annotation: 'Let other plugins put marks on the items in its “%l”',
  remote: 'Reserve part of its “%l” for other plugins’ own UI',
  rectangle: 'Reserve a box beside its “%l” for another plugin’s own page',
  hook: 'Let other plugins act before it does “%l”',
}

const EXTENDS_COPY: Record<ExtensionPointKind, string> = {
  rows: 'Add its own rows to %s’s “%l” list',
  annotation: 'Put its own marks on the items in %s’s “%l”',
  remote: 'Draw its own UI inside %s’s “%l”',
  rectangle: 'Place its own page beside %s’s “%l”',
  hook: 'Take part in %s’s “%l” decision',
}

// A handler's mode is the difference between watching and stopping, so it replaces the generic hook
// sentence above rather than qualifying it.
const HOOK_MODE_COPY: Record<HookMode, string> = {
  observe: 'Watch %s’s “%l” decision as it happens',
  transform: 'Change how %s will “%l”',
  veto: 'Stop %s from doing “%l”',
  // Named apart from veto: it can only hold a tool for the person, never refuse it by itself.
  ask: 'Make a tool wait for you before %s can “%l”',
}

// A first-party point whose place on screen the kind's template can't name. The sentence says where
// the contributor's marks appear, whatever the manifest calls them.
const POINT_COPY: Readonly<Record<string, string>> = {
  'agents:session': 'Mark agent sessions in Agent Center and the Agent pane',
}

// A grant this build has no sentence for. It still gets a line, and the line still carries the target
// in its key, because "this package reaches into that one" is the disclosure and a shell that cannot
// name the kind must not therefore say nothing (docs/security/plugin-storage-and-supply-chain.md § Design rules, rule 6).
const UNKNOWN_KIND_COPY = { hosts: 'Open part of its own “%l” to other plugins', extends: 'Reach into %s’s “%l”' }

const fill = (template: string, grant: PluginExtensionGrant): string =>
  template.replaceAll('%s', grant.target.split(':')[0] ?? '').replaceAll('%l', grant.label)

/** The sentence for one cross-plugin grant, and the key the update diff compares it under. Exported so
 *  the copy can be held against the kind list without rendering a dialog: every kind and both
 *  directions must have a sentence, and a kind added to the protocol with no line here is a hole a
 *  person would consent through. */
export function extensionPermissionLine(grant: PluginExtensionGrant): PermissionLine {
  const kind = isExtensionPointKind(grant.pointKind) ? grant.pointKind : null
  const mode = grant.kind === 'extends' && kind === 'hook' && isHookMode(grant.mode) ? grant.mode : null
  const template =
    grant.kind === 'replaces'
      ? `${CORE_SURFACE_COPY[grant.target as CoreExclusiveSlot] ?? `Offers to draw ${grant.target}`} — you choose in Settings`
      : mode
        ? HOOK_MODE_COPY[mode]
        : kind
          ? // The owner half of the reference is the point of the `extends` line. It names the package this
            // one reaches into, so "this plugin extends that plugin" is on screen before anything runs.
            (grant.kind === 'hosts' ? HOSTS_COPY : EXTENDS_COPY)[kind]
          : UNKNOWN_KIND_COPY[grant.kind]
  // Kind, point kind, mode and target together, so a package that starts vetoing where it used to
  // observe, or reaches into a different plugin's point, reads as newly requested. The point kind and
  // the mode are omitted when there is none rather than spelled as a placeholder: `replaces` is the
  // exclusive slot and never has either, and a segment that is always the same carries nothing.
  const parts = ['extension', grant.kind, ...(kind ? [kind] : []), ...(mode ? [mode] : []), grant.target]
  const key = parts.join(':')
  // A node point that spends the owner's resources has one fixed sentence, whatever the manifest's label.
  const disclosed = grant.kind === 'extends' && Object.hasOwn(DISCLOSED_NODE_POINTS, grant.target)
  if (disclosed)
    return line(key, { text: DISCLOSED_NODE_POINTS[grant.target]!, icon: EXTENSION_KIND_ICON.extends, high: true })
  const worded = grant.kind === 'extends' && Object.hasOwn(POINT_COPY, grant.target)
  return line(key, {
    text: worded ? POINT_COPY[grant.target]! : fill(template, grant).replace('%t', grant.target),
    icon: EXTENSION_KIND_ICON[grant.kind],
    // Stopping or rewriting somebody else's decision is the one cross-plugin grant that changes what
    // another package does rather than what it shows.
    high: mode === 'veto' || mode === 'transform' || mode === 'ask',
  })
}

export const extensionPermissionLines = (grants: readonly PluginExtensionGrant[]): PermissionLine[] =>
  grants.map(extensionPermissionLine)

export const keyClaimPermissionLines = (grants: readonly PluginKeyClaimGrant[]): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.surface.localeCompare(b.surface))
    // Same rule as the webview hosts: the chords are the grant.
    .map((grant) =>
      line(`keys:${grant.surface}:${[...grant.chords].sort().join(' ')}`, {
        text: `Handle ${grant.chords.map(formatChord).join(', ')} in the "${grant.label}" surface`,
        icon: 'keyboard',
      }),
    )

export const navigationDestinationGrants = (contributions: PluginContributions): PluginNavigationDestinationGrant[] =>
  pluginNavigationDestinationGrants(contributions)

export const navigationDestinationPermissionLines = (
  grants: readonly PluginNavigationDestinationGrant[],
): PermissionLine[] =>
  [...grants]
    .sort((a, b) => a.surface.localeCompare(b.surface) || a.destination.localeCompare(b.destination))
    .map((grant) =>
      line(`destination:${grant.surface}:${grant.destination}:${grant.targetKind}:${grant.noticeKind ?? ''}`, {
        text: `Open “${grant.label}” in another plugin`,
        icon: 'puzzle',
      }),
    )

// What a plugin's derived sources read (docs/data-sources/derived-sources.md). The words come from the
// input source's registration and its owner, which the node fills in, never from the reading plugin's
// own label, so a plugin can't describe its reach more kindly than it is. The key carries the source and
// the optional flag, because a grant covers exactly that pair and changing either asks again.
export const inputPermissionLines = (
  inputs: readonly Pick<PluginInputLine, 'sourceId' | 'name' | 'source' | 'optional' | 'plural' | 'provider'>[],
): PermissionLine[] => {
  // One line per source read, however many derived sources read it: the data is the same. Required if
  // any of them requires it. The grant still covers each input, from the row rather than from these.
  const bySource = new Map<string, (typeof inputs)[number]>()
  for (const input of inputs) {
    const seen = bySource.get(input.source)
    if (!seen || (seen.optional && !input.optional)) bySource.set(input.source, input)
  }
  return [...bySource.values()].map((input) => {
    const what = input.plural?.toLowerCase() ?? input.source
    const from = input.provider ? ` from ${input.provider}` : ''
    return {
      key: `input:${input.source}:${input.optional}`,
      text: input.optional ? `Read ${what}${from}, if you choose an account` : `Read ${what}${from}`,
      detail: input.optional
        ? 'Optional. Panels work without it.'
        : input.provider
          ? `With the ${input.provider} account you choose for each panel. It can only read, so it can't change anything.`
          : "It can't change anything.",
      icon: 'database',
      high: false,
    }
  })
}

// `Declared`, beside the custom agents: the host delivers them, but the words are the plugin's own, and an
// agent follows them when a task matches. One line naming every skill, keyed by each folder's digest, so
// a version that changes one byte of a body asks again (docs/managed-agents/skills.md § Skills). Not
// high: an agent reads a skill only when it chooses to, and a skill carries no access of its own.
export const skillPermissionLines = (
  skills: readonly Pick<PluginSkillLine, 'name' | 'title' | 'digest'>[],
): PermissionLine[] => {
  if (!skills.length) return []
  const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name))
  return [
    {
      key: `skills:${sorted.map((skill) => `${skill.name}@${skill.digest}`).join(',')}`,
      text: `Adds ${sorted.length} ${sorted.length === 1 ? 'procedure' : 'procedures'} your agents can load: ${sorted.map((skill) => skill.title).join(', ')}`,
      detail: 'An agent reads one when a task matches its description. The plugin wrote the instructions in each.',
      icon: 'scroll-text',
      high: false,
    },
  ]
}

/** A code host: Acorn hands it the projects whose remote is on its hosts, paths included. A
 *  `selfHosted` one can add hosts while it runs, so the line says the list can grow. */
export const codeHostLines = (contributions: PluginContributions): PermissionLine[] => {
  const codeHost = contributions.codeHost
  if (!codeHost) return []
  return [
    {
      key: `code-host:${[...codeHost.hosts].sort().join(',')}${codeHost.selfHosted ? ':self-hosted' : ''}`,
      text: `The code host for projects on ${codeHost.hosts.join(', ')}`,
      detail: codeHost.selfHosted
        ? 'It receives the paths of those projects. It can add hosts while it runs, such as a server you connect, and then receives the paths of projects on those too.'
        : 'It receives the paths of those projects.',
      icon: 'git-branch',
      high: false,
    },
  ]
}

/** A speech engine: it receives what you dictate in the agent composer, as audio, whenever you record. */
export const speechEngineLines = (contributions: PluginContributions): PermissionLine[] =>
  (contributions.speechEngines ?? []).length
    ? [
        {
          key: 'provides:speech-engine',
          text: 'Turns your dictation into text',
          detail: 'It receives the audio each time you record a message to an agent.',
          icon: 'mic',
          high: false,
        },
      ]
    : []

/** Each data source the plugin registers. Its name is the plugin's own, which is what a person picks it by.
 *  An event feed adds a line for what acorn stores, with the cap in the key, so a version that keeps
 *  more reads as newly requested. */
export const providedSourceLines = (contributions: PluginContributions): PermissionLine[] =>
  (contributions.dataSources ?? []).flatMap((source) => {
    const provides: PermissionLine = {
      key: `provides:${source.sourceId}`,
      text: `A data source, ${source.name}`,
      detail: 'You can use it in panels, workflows, and datasets.',
      icon: 'table',
      high: false,
    }
    if (!('feed' in source)) return [provides]
    const events = source.feed.maxEvents ?? DATA_FEED_LIMITS.maxEvents
    const days = source.feed.retentionDays ?? DATA_FEED_LIMITS.retentionDays
    return [
      provides,
      {
        key: `stores:${source.sourceId}:${events}`,
        text: `Store up to ${events.toLocaleString('en-US')} events from this plugin`,
        detail: `${source.name} keeps each event for ${days === 1 ? '1 day' : `${days} days`}.`,
        icon: 'database',
        high: false,
      },
    ]
  })
