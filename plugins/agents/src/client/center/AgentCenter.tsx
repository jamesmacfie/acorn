import { agentTelemetry, startAgentView } from '../sessions/agentTelemetry'
import { useNavigate, useParams } from '@solidjs/router'
import { createQuery } from '@tanstack/solid-query'
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js'
import {
  activateTaskSignals,
  activeNodeId,
  createFleetQuery,
  createWorkspaceWords,
  nodes,
  openPane,
  pathForTask,
  readJson,
  setActiveNode,
  type Task,
  tasksOptions,
  workspaceForProject,
  workspacesOptions,
} from '@acorn/plugin-api/client'
import { tasksRoute } from '@acorn/protocol/api.ts'
import { AGENT_SESSION_POINT } from '@acorn/protocol/extensionPoints.ts'
import { InlineAnnotationMarks } from '@acorn/plugin-api/ui/host'
import { requestSessionMarks } from '../sessions/sessionMarks'
import { isActiveAgent, needsAttention } from '../sessions/agentActivity'
import { managedAgentApi } from '../sessions/managedClient'
import { managedAgentStore } from '../sessions/managedStore'
import { openManagedSession, restoreManagedSessionSelection } from '../sessions/managedSelection'
import { workflowRunOf } from './workflowRun'
import type { AgentSession } from '../../contract/wire.ts'
import { providerStartable } from '../../contract/newSessionChoices.ts'
import {
  Alert,
  Card,
  Chip,
  DetailColumn,
  EmptyState,
  Heading,
  Icon,
  Inline,
  Input,
  ListDetail,
  Row,
  Rows,
  SegmentedControl,
  Select,
  Stack,
  StatusDot,
  Text,
} from '@acorn/plugin-api/ui'
import RuntimeStateIcon from '../sessions/RuntimeStateIcon'
import { restsWithBackgroundWork } from '../sessions/taskBackgroundCommands'
import { providerTone } from '../sessions/stateTone'

const elapsed = (timestamp: number): string => {
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 1_440) return `${Math.round(minutes / 60)}h`
  return `${Math.round(minutes / 1_440)}d`
}

// One row, whichever scope produced it. `nodeId` is always present, the active node in workspace
// scope, so `open` has one code path instead of branching on the scope.
type AgentRow = { session: AgentSession; nodeId: string; nodeLabel: string; task: Task | undefined }

// The Agents rail source: every managed session in the workspace, or across the fleet.
//
// A `header-body` surface that is not a pane, so it takes the kit's one-column split as its box
// rather than a layout: a layout is a pane's arrangement and this is a source's
// (docs/panes/layout.md § Layout model).
export default function AgentCenter() {
  const words = createWorkspaceWords()
  const view = startAgentView('agents.center.open')
  onCleanup(view.dispose)
  const navigate = useNavigate()
  const params = useParams()
  const tasks = createQuery(() => tasksOptions(true))
  const workspaces = createQuery(() => workspacesOptions(true))
  const activeWorkspace = createMemo(() => workspaceForProject(workspaces.data, params.projectId))
  const workspaceId = createMemo(() => activeWorkspace()?.id ?? '')
  const workspaceProjectIds = createMemo(() => new Set(activeWorkspace()?.projects.map((project) => project.id) ?? []))
  const workspaceTasks = createMemo(() =>
    (tasks.data ?? []).filter((task) => workspaceProjectIds().has(task.projectId)),
  )
  const workspaceTaskIds = createMemo(() => new Set(workspaceTasks().map((task) => task.id)))
  const [providers] = createResource(
    () => managedAgentStore.captureRead(),
    async (owner) => {
      const rows = await managedAgentApi.providers(false, owner)
      owner.check()
      return rows
    },
  )
  // The harness's own glyph, falling back to the label's first letter. Deriving it from the provider
  // id draws Codex's mark for every harness that is not Claude.
  const providerGlyph = (providerId: string): string => {
    const provider = providers()?.find((candidate) => candidate.id === providerId)
    return provider?.glyph ?? (provider?.label ?? providerId).slice(0, 1).toUpperCase()
  }
  const [query, setQuery] = createSignal('')
  const [scope, setScope] = createSignal<'workspace' | 'fleet'>('workspace')
  // Resource sources run immediately, so the archive filter must exist before its resource.
  const [providerFilter, setProviderFilter] = createSignal('')
  const [stateFilter, setStateFilter] = createSignal<'all' | 'active' | 'attention' | 'archived'>('all')
  const [error, setError] = createSignal('')
  const fleetScope = () => scope() === 'fleet' && nodes().length > 1
  const [searchResults] = createResource(
    () => {
      const value = query().trim()
      const activeId = workspaceId()
      return value && activeId && !fleetScope() ? { value, activeId, owner: managedAgentStore.captureRead() } : null
    },
    (target) =>
      managedAgentApi.search(target.value, { workspaceId: target.activeId }, target.owner).then((rows) => {
        target.owner.check()
        return rows
      }),
  )
  const [workspaceSessions] = createResource(
    () => ({ activeId: workspaceId(), owner: managedAgentStore.captureRead() }),
    async ({ activeId, owner }) => {
      if (!activeId) return []
      const page = await managedAgentApi.sessions({ workspaceId: activeId, archived: false }, owner)
      owner.check()
      managedAgentStore.upsertSessions(page.sessions)
      return page.sessions
    },
  )
  // Asked for only when the archived filter is chosen, so a visit or a workspace switch does not fetch
  // a second full session page to fill a list nobody opened.
  const [archived, { refetch: refetchArchived }] = createResource(
    () =>
      stateFilter() === 'archived' && workspaceId()
        ? { activeId: workspaceId(), owner: managedAgentStore.captureRead() }
        : null,
    async ({ activeId, owner }) => {
      const page = await managedAgentApi.sessions({ workspaceId: activeId, archived: true }, owner)
      owner.check()
      return page.sessions
    },
  )

  // The fleet halves. Sessions and tasks are two fan-outs because a row needs both: the session comes from
  // the agents plugin's route and the task title from core's, on the same node. A remote node's tasks are
  // not in `tasks.data`, which is the active node's own query.
  const [fleetSessions] = createFleetQuery(
    () => ['agents', 'sessions', 'fleet'] as const,
    async (nodeId, dep: boolean, signal) =>
      dep ? (await managedAgentApi.sessions({ archived: false }, { nodeId, signal })).sessions : [],
    fleetScope,
  )
  const [fleetTasks] = createFleetQuery(
    () => ['tasks', 'fleet'] as const,
    async (nodeId, dep: boolean, signal) => (dep ? await readJson<Task[]>(tasksRoute, { nodeId, signal }) : []),
    fleetScope,
  )

  onMount(() => {
    onCleanup(managedAgentStore.activate())
  })

  createEffect(
    on(
      workspaceId,
      () => {
        setError('')
      },
      { defer: true },
    ),
  )

  const taskById = createMemo(() => new Map(workspaceTasks().map((task) => [task.id, task])))

  // The row from the last build where nothing on it changed. A session frame rebuilds the list, and a
  // new object for every row would redraw every row for a change to one.
  const heldRows = new Map<string, AgentRow>()
  const keepUnchanged = (next: AgentRow[]): AgentRow[] => {
    const present = new Set<string>()
    const kept = next.map((row) => {
      const key = `${row.nodeId}:${row.session.id}`
      present.add(key)
      const held = heldRows.get(key)
      if (held && held.session === row.session && held.task === row.task && held.nodeLabel === row.nodeLabel)
        return held
      heldRows.set(key, row)
      return row
    })
    for (const key of heldRows.keys()) if (!present.has(key)) heldRows.delete(key)
    return kept
  }

  // Rows, in whichever scope is selected. Both branches produce the same shape, so the filters, counts,
  // sort, and open below are written once.
  const rows = createMemo<AgentRow[]>(() =>
    keepUnchanged(
      agentTelemetry.measure('agents.center.rows', () => {
        if (fleetScope()) {
          // Per node, because a task id is only meaningful on its own node
          // (docs/architecture/fleet.md § Fan-out and partial results: two nodes may hold the same UUID). A
          // single flat map would resolve one node's task title against another node's session.
          const tasksByNode = new Map(
            fleetTasks().rows.map((row) => [row.nodeId, new Map(row.data.map((task) => [task.id, task]))]),
          )
          return fleetSessions().rows.flatMap((row) =>
            row.data.map((session) => ({
              session,
              nodeId: row.nodeId,
              nodeLabel: row.node.label,
              task: tasksByNode.get(row.nodeId)?.get(session.taskId),
            })),
          )
        }
        void workspaceSessions()
        const sessions =
          stateFilter() === 'archived'
            ? (archived() ?? [])
            : query().trim()
              ? (searchResults() ?? [])
              : managedAgentStore
                  .sessions()
                  .filter((session) => !session.archivedAt && workspaceTaskIds().has(session.taskId))
        const active = activeNodeId() ?? ''
        return sessions.map((session) => ({
          session,
          nodeId: active,
          nodeLabel: '',
          task: taskById().get(session.taskId),
        }))
      }),
    ),
  )

  const sourceSessions = createMemo(() => rows().map((row) => row.session))
  const shown = createMemo(() =>
    agentTelemetry.measure('agents.center.filter', () => {
      const needle = fleetScope() ? query().trim().toLowerCase() : ''
      return rows()
        .filter(({ session, task }) => {
          if (providerFilter() && session.providerId !== providerFilter()) return false
          if (stateFilter() === 'active' && !isActiveAgent(session)) return false
          if (stateFilter() === 'attention' && !needsAttention(session)) return false
          // Fleet search is client-side over the fetched rows. The server search takes a workspaceId, which
          // only names a workspace on one node, so there is nothing to fan a server search out with. A
          // repository is found by its name, the last segment of its path on any code host. A Node older
          // than the repository facet sends only GitHub's name.
          const repository = task?.repository?.path.split('/').at(-1) ?? task?.github?.name ?? task?.projectId ?? ''
          if (
            needle &&
            !`${session.title} ${session.providerId} ${task?.title ?? ''} ${repository}`.toLowerCase().includes(needle)
          )
            return false
          return true
        })
        .sort(
          (a, b) =>
            Number(needsAttention(b.session)) - Number(needsAttention(a.session)) ||
            b.session.updatedAt - a.session.updatedAt,
        )
    }),
  )
  // Marks come from the active Node's plugins, so a fleet row from another Node asks for and draws none.
  const onActiveNode = (row: AgentRow) => row.nodeId === (activeNodeId() ?? '')
  createEffect(() =>
    requestSessionMarks(
      shown()
        .filter(onActiveNode)
        .map((row) => row.session.id),
    ),
  )
  createEffect(() => {
    agentTelemetry.observe('agents.center.rows_count', shown().length)
    if (tasks.isError || workspaces.isError || workspaceSessions.error || providers.error) view.fail()
    else if (!tasks.isPending && !workspaces.isPending && !workspaceSessions.loading && !providers.loading) view.ready()
  })
  const unavailable = () => (fleetScope() ? fleetSessions().unavailable : [])
  // Two nodes may hold the same session id, so a row's key names both (docs/architecture/fleet.md
  // § Fan-out and partial results).
  const rowKey = (row: AgentRow) => `${row.nodeId}:${row.session.id}`
  // Key to row. `Rows` runs its body once per row, and the body below reads its own row about a dozen
  // times: as a `find` per read that is a scan of the list per field, on every session frame that lands
  // while an agent is working.
  const shownByKey = createMemo(() => new Map(shown().map((row) => [rowKey(row), row])))

  // Two targets on one row, because a workflow session has two homes and neither is the obvious one:
  // the body opens the session, this opens the run it belongs to. Row ignores a click that landed on a
  // control inside it, so there is nothing to stop here.
  function openRun(row: AgentRow, run: { runId: string; stepId?: string }) {
    if (!row.task) return setError('The session’s task is no longer available.')
    if (row.nodeId && row.nodeId !== activeNodeId()) setActiveNode(row.nodeId)
    activateTaskSignals(row.task, { pane: 'workflows' })
    // Spelled, not imported: plugins/workflows imports this plugin, so an import back would close a
    // cycle the package graph refuses. The pane's own `when` can also be false on a window that has
    // not yet counted this task's runs, so the session is selected as well and the Agent pane is
    // right if the reader goes looking there instead. Selected without measuring an open, because no
    // conversation draws it here. If the reader opens the Agent pane, its conversation measures that.
    restoreManagedSessionSelection(row.task.id, row.session.id)
    openPane(row.task.id, 'workflows', { kind: 'workflows:show-run', runId: run.runId, stepId: run.stepId })
    navigate(pathForTask(row.task))
  }

  // Only a session archived on its own. One retired because its task was archived comes back when the
  // task is restored, and restoring the session alone would change nothing the owner can see.
  async function restore(row: AgentRow) {
    setError('')
    try {
      managedAgentStore.upsertSession(await managedAgentApi.patch(row.session.id, { archived: false }))
      await refetchArchived()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not restore the session.')
    }
  }

  function open(row: AgentRow) {
    if (!row.task) return setError('The session’s task is no longer available.')
    // The node switches first, because everything below resolves against the active node.
    // `activateTaskSignals` writes per-task client state and `navigate` lands on a route the shell
    // reads through the active node's query cache. Opening a remote row without switching first
    // addresses the wrong machine, or collides with a local task holding the same id.
    if (row.nodeId && row.nodeId !== activeNodeId()) setActiveNode(row.nodeId)
    activateTaskSignals(row.task, { pane: 'agents' })
    openManagedSession(row.task.id, row.session.id)
    navigate(pathForTask(row.task))
  }

  return (
    <ListDetail>
      <DetailColumn scroll>
        <Stack gap="section">
          <Inline wrap gap="section">
            <Heading level={1} eyebrow={fleetScope() ? 'Fleet' : words().capitalized}>
              Agent Center
            </Heading>
            <Inline wrap gap="section">
              <Stack gap="none">
                <Text emphasis="eyebrow">active</Text>
                <Text>{sourceSessions().filter((session) => isActiveAgent(session)).length}</Text>
              </Stack>
              <Stack gap="none">
                <Text emphasis="eyebrow">need you</Text>
                <Text>{sourceSessions().filter((session) => needsAttention(session)).length}</Text>
              </Stack>
              <Stack gap="none">
                <Text emphasis="eyebrow">sessions</Text>
                <Text>{sourceSessions().length}</Text>
              </Stack>
            </Inline>
          </Inline>
          <Show when={fleetScope()}>
            <Text emphasis="muted" wrap>
              Managed sessions across every paired node. Remote rows refresh on load rather than live.
            </Text>
          </Show>

          <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>

          {/* Partial node results remain visible while the unavailable-node banner explains the gap. */}
          <For each={unavailable()}>
            {(entry) => (
              <Alert tone="warn" variant="banner">
                {entry.label} unavailable — {entry.reason}
              </Alert>
            )}
          </For>

          <Inline wrap>
            {/* Only the harnesses that can start a session, as in New. Settings > Agents shows the rest. */}
            <For each={(providers() ?? []).filter(providerStartable)}>
              {(provider) => (
                <Card pad="sm" fit>
                  <Inline>
                    <StatusDot tone={providerTone('ok')} label="Available" />
                    <Text emphasis="strong">{provider.label}</Text>
                  </Inline>
                </Card>
              )}
            </For>
          </Inline>

          {/* Not a `Toolbar`: this is a page, and a toolbar is a chrome strip with a background and a
              rule that reaches the surface's edges. In the middle of a padded column it reads as a
              stray band. */}
          <Inline wrap gap="row">
            <Input
              type="search"
              value={query()}
              label="Search sessions"
              placeholder="Search sessions, tasks and repositories…"
              onInput={(value) => setQuery(value)}
            />
            <Select
              label="Provider"
              width="auto"
              value={providerFilter()}
              onChange={(value) => setProviderFilter(value)}
              options={[
                { value: '', label: 'All providers' },
                ...(providers() ?? [])
                  .filter(providerStartable)
                  .map((provider) => ({ value: provider.id, label: provider.label })),
              ]}
            />
            {/* With one node the workspace and fleet scopes answer identically, so the switch is unnecessary. */}
            <Show when={nodes().length > 1}>
              <SegmentedControl
                ariaLabel="Scope"
                value={scope()}
                onChange={setScope}
                options={[
                  { value: 'workspace', label: words().singular },
                  { value: 'fleet', label: 'fleet' },
                ]}
              />
            </Show>
            <SegmentedControl
              ariaLabel="Session state"
              value={stateFilter()}
              onChange={setStateFilter}
              options={(fleetScope()
                ? (['all', 'active', 'attention'] as const)
                : (['all', 'active', 'attention', 'archived'] as const)
              ).map((filter) => ({ value: filter, label: filter }))}
            />
          </Inline>

          <Show
            when={shown().length}
            fallback={
              <EmptyState icon={<Icon name="sparkles" tone="accent" />}>No sessions match these filters.</EmptyState>
            }
          >
            <Card pad="sm">
              <Rows
                id="agents:center"
                ariaLabel="Managed sessions"
                items={shown().map((row) => ({ key: rowKey(row), label: row.session.title }))}
                onActivate={(key) => {
                  const row = shownByKey().get(key)
                  if (row) open(row)
                }}
              >
                {(item, itemProps) => {
                  const row = () => shownByKey().get(item.key)
                  return (
                    <Show when={row()}>
                      {(narrowed) => {
                        const current = narrowed
                        return (
                          <Row
                            item={itemProps}
                            variant="stacked"
                            leading={<Icon name={providerGlyph(current().session.providerId)} tone="brand" />}
                            meta={
                              <>
                                <Inline>
                                  <RuntimeStateIcon
                                    state={current().session.runtimeState}
                                    queued={current().session.queuedTurns}
                                    background={restsWithBackgroundWork(current().session)}
                                  />
                                  <Text emphasis="muted">
                                    {current().session.runtimeState}
                                    {current().session.attention === 'none'
                                      ? ''
                                      : ` · ${current().session.attention.replace('_', ' ')}`}
                                  </Text>
                                </Inline>
                                <Text emphasis="muted">{elapsed(current().session.updatedAt)}</Text>
                              </>
                            }
                            metaFields={2}
                            onPress={() => open(current())}
                          >
                            <Inline>
                              <Text emphasis="strong">{current().session.title}</Text>
                              <Show when={onActiveNode(current())}>
                                <InlineAnnotationMarks
                                  point={AGENT_SESSION_POINT}
                                  itemKey={{ session: current().session.id }}
                                />
                              </Show>
                              {/* A session a workflow started, and the way back to the run. The same
                                chip the Agent pane's header carries, so the two read alike. */}
                              <Show when={workflowRunOf(current().session)}>
                                {(run) => (
                                  <Chip leading={<Icon name="workflow" />} onPress={() => openRun(current(), run())}>
                                    Run
                                  </Chip>
                                )}
                              </Show>
                              <Show when={current().session.archivedAt}>
                                <Chip leading={<Icon name="archive-restore" />} onPress={() => void restore(current())}>
                                  Restore
                                </Chip>
                              </Show>
                            </Inline>
                            <Text emphasis="muted">
                              {current().session.providerId} · {current().session.kind} ·{' '}
                              {current().task?.title ?? 'Missing task'}
                              {/* The node only when there is a fleet to disambiguate — otherwise it names
                                the only machine there is. */}
                              {current().nodeLabel ? ` · ${current().nodeLabel}` : ''}
                            </Text>
                          </Row>
                        )
                      }}
                    </Show>
                  )
                }}
              </Rows>
            </Card>
          </Show>
        </Stack>
      </DetailColumn>
    </ListDetail>
  )
}
