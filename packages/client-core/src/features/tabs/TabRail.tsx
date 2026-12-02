import { createEffect, createMemo, createSignal, For, mapArray, onCleanup, onMount, Show } from 'solid-js'
import { useLocation, useNavigate, useParams } from '@solidjs/router'
import { createQuery, useQueryClient } from '@tanstack/solid-query'
import {
  integrationsOptions,
  prefsOptions,
  projectsOptions,
  tasksKey,
  tasksOptions,
  workspacesOptions,
  type Task,
  type Workspace,
} from '../../infra/queries'
import {
  applyRailOrder,
  applySourceOrder,
  moveTask,
  parseRailOrder,
  pinTask,
  unpinTask,
  type RailDropPosition,
  type RailOrder,
} from './railOrder'
import {
  activeTaskId,
  layoutForTask,
  selectedSource,
  setActiveTaskId,
  setSelectedSource,
  type SourceId,
} from '../tasks/tasks'
import { defaultLayout } from '../tasks/taskLayout'
import { defaultSourceId, sourceOpeningPath } from '../../host/registries/sources/sources'
import { schedulePanePrefetch } from '../../host/registries/panes/panes'
import { projectPath } from '../../host/registries/commands/corePaths'
import { activateTaskSignals, pathForTask } from '../tasks/activate'
import { hasHostCapability } from '../../infra/node/hostCapabilities'
import { formFactor } from '../../infra/platform'
import { availableSources } from './railSources'
import { parseRailVisibility, setShownInRail, shownInRail } from './railVisibility'
import { createSourceScope } from './sourceScope'
import { setRailTaskIds, taskStatus } from '../tasks/taskStatus'
import { markersFor } from '../../host/registries/rail/railMarkerFeed'
import { railStatusMarkers } from '../tasks/railStatus'
import { createTaskScriptsBatch } from '../tasks/taskScripts'
import { requestTaskAnnotations } from '../../host/annotations/taskAnnotations'
import { requestSourceAnnotations } from '../../host/annotations/statusAnnotations'
import { unreadForTask } from '../notifications/notifications'
import { toast } from '../notifications/toast'
import { workspaceForProject } from '../workspaces/activeWorkspace'
import { resolveProjectColor } from '@acorn/protocol/projectColor.ts'
import { registerCommands } from '../../host/registries/commands/commands'
import { keybindingRegistry, registerKeybindings, resolveKeybindings } from '../../host/registries/commands/keybindings'
import { formatChord } from '../../kit/lib/rendering/formatChord'
import { archiveOrDeleteTask, confirmTaskArchive } from '../tasks/confirmTaskArchive'
import { confirmAction } from '../../host/registries/shell/willPhase'
import { saveJsonPref } from '../settings/savePref'
import { PrefKeys } from '../../infra/persistence/prefKeys'
import { completeTaskArchive, isArchiving, withArchiving } from '../tasks/archiveLifecycle'
import ExclusiveSlotHost from '../../host/plugins/ExclusiveSlotHost'
import { registerCoreExclusiveSlot } from '../../host/registries/extensionPoints/exclusiveSlots'
import {
  registerContextMenuItems,
  type TaskRowTarget,
  type RailSourceTarget,
} from '../../host/registries/panes/contextMenus'
import { ContextMenuHost, ContextMenuItems, type ContextMenuOpening } from '../../host/registries/panes/contextMenuHost'
import { menuPoint } from '../../host/registries/panes/menuPoint'
import { activeNodeId } from '../../infra/node/activeNode'
import { copyLink } from '../../host/registries/commands/copyLink'
import { sourceRegistry } from '../../host/registries/sources/sources'
import { loadIconNodes } from '../../kit/tokens/iconNodes'
import { sidebarCollapse } from '../../kit/lib/layout/collapseState'
import { Button } from '../../kit/components/primitives'
import Icon from '../../kit/components/content/Icon'
import './tabrail.css'
import { RailTab } from './RailTab'
import { createSourcePresentation } from './railPresentation'
import { Artwork } from '../../host/artwork/Artwork'
import { localTaskGlyph, taskOriginAppearance } from '../tasks/origin'
import { Menu } from '../../kit/components/overlays/Menu'
import { workflowTaskHierarchy } from '../tasks/taskHierarchy'
import { expandedWorkflowRoots, toggleWorkflowRoot } from '../tasks/taskTreeViewState'
import { createRailDrag } from './createRailDrag'
import { TaskDraftDialog } from './TaskDraftDialog'
import { ActionPickerDialog } from './ActionPickerDialog'
import { actionPickerRequest } from '../../host/registries/commands/actionPicker'
import { closeTaskLaunch, taskLaunchRequest } from './taskLaunch'
import type { TaskDraft } from './taskDraftStore'
import type { RailProps } from '@acorn/protocol/chrome.ts'
import { mintSlotRef, NestedChromeSlot } from '../../host/plugins/NestedChromeSlot'
import { createWorkspaceWords } from '../workspaces/words'

const originIcon = (origin: string) => taskOriginAppearance(origin).glyph

export default function TabRail() {
  const words = createWorkspaceWords()
  const navigate = useNavigate()
  const params = useParams()
  const location = useLocation()
  const queryClient = useQueryClient()
  const query = createQuery(() => tasksOptions(true))
  const workspaces = createQuery(() => workspacesOptions(true))
  const projects = createQuery(() => projectsOptions(true))
  const integrations = createQuery(() => integrationsOptions(true))
  const prefs = createQuery(() => prefsOptions(true))
  const [menuId, setMenuId] = createSignal<string | null>(null)
  // The right-click door onto the same row actions. One menu for the whole list, with the row it
  // belongs to travelling in the signal.
  const [rowMenu, setRowMenu] = createSignal<ContextMenuOpening<'task.row'> | null>(null)
  let rowMenuReturnFocus: HTMLElement | undefined
  const [sourceMenu, setSourceMenu] = createSignal<ContextMenuOpening<'rail.source'> | null>(null)
  let sourceMenuReturnFocus: HTMLElement | undefined
  let openedSource: unknown

  // Rail order: pin-to-top plus drag-reorder in a dedicated pref, never tasks.sort. The pure model
  // lives in railOrder.ts.
  const rawRailOrder = createMemo(() => prefs.data?.[PrefKeys.railOrder])
  const railOrder = createMemo(() => parseRailOrder(rawRailOrder()))
  const pinnedTasks = createMemo(() => new Set(railOrder().pinned))
  const saveOrder = async (o: RailOrder) => {
    await saveJsonPref(queryClient, PrefKeys.railOrder, o)
  }
  async function commitDrop(id: string, targetId: string, position: RailDropPosition) {
    if (id === targetId) return
    await saveOrder(
      moveTask(
        railOrder(),
        orderedTasks().map((t) => t.id),
        id,
        targetId,
        position,
      ),
    )
  }
  const railDrag = createRailDrag({
    // Drag by the drawn tree. A task whose parent is gone, for example archived, is drawn as a
    // root, so it orders with the other roots.
    items: () => taskRows().map(({ task, depth }) => ({ id: task.id, parentId: depth ? task.parentId : null })),
    onDrop: (id, targetId, position) => void commitDrop(id, targetId, position),
  })
  const [draft, setDraft] = createSignal<TaskDraft | null>(null)

  const invalidate = () => queryClient.invalidateQueries({ queryKey: tasksKey })

  // One pending hover at a time: the pointer is in one row, and a row left before the delay is up
  // never fetches, so scrolling the rail costs nothing.
  let prefetching: { cancel: () => void } | undefined
  const cancelPrefetch = () => {
    prefetching?.cancel()
    prefetching = undefined
  }
  onCleanup(cancelPrefetch)
  const warmTask = (task: Task) => {
    cancelPrefetch()
    prefetching = schedulePanePrefetch(
      task,
      queryClient,
      (layoutForTask(task.id) ?? defaultLayout(task.changeRequest?.pane)).panes,
    )
  }

  // Scope the rail to the active workspace through project IDs, so switching workspaces swaps the
  // roster.
  const activeProjectId = () => params.projectId ?? query.data?.find((task) => task.id === activeTaskId())?.projectId
  // A task refresh can remove the active row before archive navigation reaches its project.
  // Retain the workspace through that gap, as the desktop shell does for its topbar.
  const activeWorkspace = createMemo<Workspace | null>(
    (previous) => workspaceForProject(workspaces.data, activeProjectId()) ?? previous ?? null,
  )
  const sourceScope = createSourceScope(() => activeWorkspace()?.id)
  // Each project kept in the rail (its `folderTaskId`) draws that task in the folder section, in the
  // workspace's project order, never in the ordinary list below it.
  const folderTasks = createMemo(() => {
    const byId = new Map((query.data ?? []).map((task) => [task.id, task]))
    const ws = activeWorkspace()
    const inOrder = ws
      ? ws.projects.map((ref) => projects.data?.find((project) => project.id === ref.id))
      : (projects.data ?? [])
    return inOrder.flatMap((project) => {
      const task = project && !project.hidden && project.folderTaskId ? byId.get(project.folderTaskId) : undefined
      return task ? [task] : []
    })
  })
  const isFolderTask = (id: string) => !!projects.data?.some((project) => project.folderTaskId === id)
  const [sourcesCollapsed, setSourcesCollapsed] = sidebarCollapse('rail:sources')
  const [foldersCollapsed, setFoldersCollapsed] = sidebarCollapse('rail:folders')
  const orderedTasks = () => {
    const ws = activeWorkspace()
    const all = query.data ?? []
    const inWs = ws ? new Set(ws.projects.map((project) => project.id)) : null
    const folders = new Set(folderTasks().map((task) => task.id))
    const scoped = all.filter(
      (task) =>
        !folders.has(task.id) &&
        (!inWs ||
          (inWs.has(task.projectId) && !projects.data?.find((project) => project.id === task.projectId)?.hidden)),
    )
    return applyRailOrder(scoped, railOrder())
  }
  // The New task button's key cap, read from the live binding so a rebound chord shows as rebound.
  const newTaskChord = createMemo(() => {
    const chord = resolveKeybindings(keybindingRegistry.entries(), prefs.data ?? {}).find(
      (binding) => binding.id === 'task.create',
    )?.chord
    return chord ? formatChord(chord) : undefined
  })
  const taskRows = createMemo(() => workflowTaskHierarchy(orderedTasks(), expandedWorkflowRoots(), activeTaskId()))
  const visibleTasks = () => taskRows().map((row) => row.task)
  // Every row on screen, folder rows first. `⌘1`–`⌘9` count the folder rows only while they're shown.
  const railTasks = () => [...folderTasks(), ...visibleTasks()]
  const numberedTasks = () => [...(foldersCollapsed() ? [] : folderTasks()), ...visibleTasks()]
  const taskDepths = createMemo(() => new Map(taskRows().map((row) => [row.task.id, row.depth])))
  const workflowGroups = createMemo(() => new Map(taskRows().map((row) => [row.task.id, row])))

  // What other plugins know about the rows on screen (`core:task`). One request per contributor for the whole
  // list, re-asked when the list changes and not when the rail merely re-renders. The answers arrive as rail
  // markers through `markersFor` below, so nothing here reads them.
  createEffect(() => requestTaskAnnotations(railTasks().map((task) => task.id)))
  // Every row's scripts in one read, rather than a poll per row, and worktree status only for the rows.
  const scripts = createTaskScriptsBatch(() => railTasks().map((task) => task.id))
  createEffect(() => setRailTaskIds(railTasks().map((task) => task.id)))
  onCleanup(() => setRailTaskIds(null))

  // Every source that can open, then the ones this device draws an icon for. The palette opens the
  // rest, so a hidden source is still one click away from somewhere.
  const openableSources = () =>
    applySourceOrder(availableSources(integrations.data?.integrations, sourceScope()), railOrder())
  const sources = createMemo(() => {
    const visibility = parseRailVisibility(prefs.data?.[PrefKeys.railVisibility])
    return openableSources().filter((source) => shownInRail(source.id, visibility))
  })
  // `core:source`, for the icons drawn and the routed project (`requestSourceAnnotations`).
  // Only sources whose owner consented are asked about, and the marks come back through `markersFor`.
  createEffect(() =>
    requestSourceAnnotations(
      sources().map((source) => source.id),
      activeProjectId(),
    ),
  )
  function selectSource(id: SourceId) {
    setMenuId(null)
    setSelectedSource(id)
    // Every browse source scopes itself to the routed project, and a task URL (/t/:taskId) carries
    // none, so the task's project stands in.
    const projectId = params.projectId ?? query.data?.find((task) => task.id === activeTaskId())?.projectId
    const path = sourceOpeningPath(id, location.pathname, projectId)
    if (path) navigate(path)
  }
  const openSourceMenu = (id: string, at: { x: number; y: number }) => {
    const source = sources().find((candidate) => candidate.id === id)
    const nodeId = activeNodeId()
    if (!source || !nodeId) return
    setMenuId(null)
    setRowMenu(null)
    const projectId = params.projectId ?? query.data?.find((task) => task.id === activeTaskId())?.projectId ?? ''
    const target: RailSourceTarget = { location: 'rail.source', id, title: source.label, nodeId, projectId }
    openedSource = sourceRegistry.get(id)
    setSourceMenu({ at, target })
  }
  const sourceAction = registerContextMenuItems<'rail.source'>([
    {
      id: 'core:rail-source-open',
      location: 'rail.source',
      label: 'Open',
      order: 100,
      run: (target) => {
        if (target.nodeId === activeNodeId() && sources().some((source) => source.id === target.id))
          selectSource(target.id)
      },
    },
    {
      id: 'core:rail-source-copy-link',
      location: 'rail.source',
      label: 'Copy link',
      icon: 'copy',
      order: 110,
      run: (target) => {
        if (target.nodeId === activeNodeId()) void copyLink(target.nodeId, { kind: 'source', sourceId: target.id })
      },
    },
    {
      // The same switch as Settings > Plugins > Rail and surfaces. Core's own sources have no owner and can't be hidden.
      id: 'core:rail-source-hide',
      location: 'rail.source',
      label: 'Hide',
      order: 120,
      when: (target) => sourceRegistry.ownerOf(target.id) !== undefined,
      run: (target) => {
        const owner = sourceRegistry.ownerOf(target.id)
        if (!owner || target.nodeId !== activeNodeId()) return
        void setShownInRail(queryClient, owner, target.id, false, { stayOnScreen: true }).then((saved) => {
          if (saved)
            toast(
              `${target.title} is hidden from the rail. To show it again, open Settings > Plugins > Rail and surfaces.`,
            )
        })
      },
    },
  ])
  onCleanup(() => sourceAction.dispose())
  createEffect(() => {
    const opened = sourceMenu()?.target
    if (
      opened?.location === 'rail.source' &&
      (opened.nodeId !== activeNodeId() ||
        !sources().some((source) => source.id === opened.id) ||
        sourceRegistry.get(opened.id) !== openedSource)
    )
      setSourceMenu(null)
  })

  function onRowClick(w: Task) {
    if (railDrag.consumeClick(w.id)) return
    if (w.id === activeTaskId() && !selectedSource()) {
      setMenuId((v) => (v === w.id ? null : w.id))
      return
    }
    setMenuId(null)
    activateTaskSignals(w)
    navigate(pathForTask(w))
  }

  // What a right-click on a task row is about (docs/plugins/menus-and-markers.md § Context menus). `origin`,
  // `projectId`, and `pinned` are the only facts a contribution may match on; `id` and `title` are
  // payload for the action, not predicates.
  const rowTarget = (w: Task): TaskRowTarget => ({
    location: 'task.row',
    id: w.id,
    title: w.title,
    origin: w.origin,
    projectId: w.projectId,
    pinned: pinnedTasks().has(w.id),
    branch: w.branch,
  })
  const taskById = (id: string) => (query.data ?? []).find((task) => task.id === id)

  onMount(() => {
    // Every row here can draw an icon the owner picked, which is any Lucide icon rather than the few
    // the chrome spells for itself, and only those few are in the startup chunk. Asked for as soon as
    // the rail exists, so a picked icon is drawn rather than briefly spelled. Not awaited: the rail
    // draws its rows either way.
    void loadIconNodes()
    // Core's own row actions, registered rather than written inline (docs/plugins/menus-and-markers.md § Context
    // menus).
    const rowActions = registerContextMenuItems([
      {
        id: 'task.copy-link',
        location: 'task.row',
        label: 'Copy link',
        icon: 'copy',
        order: 5,
        run: (target) => void copyLink(activeNodeId(), { kind: 'task', taskId: target.id }),
      },
      {
        id: 'task.pin',
        location: 'task.row',
        label: 'Pin to top',
        icon: 'pin',
        order: 10,
        when: (target) => !target.pinned,
        run: (target) => void saveOrder(pinTask(railOrder(), target.id)),
      },
      {
        id: 'task.unpin',
        location: 'task.row',
        label: 'Unpin',
        icon: 'pin-off',
        order: 10,
        when: (target) => target.pinned,
        run: (target) => void saveOrder(unpinTask(railOrder(), target.id)),
      },
      {
        id: 'task.rename',
        location: 'task.row',
        label: 'Rename',
        icon: 'square-pen',
        order: 20,
        // Re-read from the query rather than closed over: a contribution gets the flat target and
        // the modal wants the whole row, which can have gone away in between.
        run: (target) => {
          const task = taskById(target.id)
          if (task) openRename(task)
        },
      },
      {
        id: 'task.archive',
        location: 'task.row',
        label: 'Archive',
        icon: 'archive',
        order: 30,
        tone: 'danger',
        // The Node refuses it until the project's "Keep in rail" is off.
        when: (target) => !isFolderTask(target.id),
        run: (target) => {
          const task = taskById(target.id)
          if (task) void openArchive(task)
        },
      },
      {
        id: 'task.archive-children',
        location: 'task.row',
        label: 'Archive children',
        icon: 'archive',
        order: 31,
        tone: 'danger',
        // Read from the task list rather than the target: whether a row has subtasks is not one of
        // the facts a row target carries.
        when: (target) => childrenOf(target.id).length > 0,
        run: (target) => void openArchiveChildren(target.id, target.title),
      },
    ])
    const numbered = Array.from({ length: 9 }, (_, index) => ({
      id: `task.activate.${index + 1}`,
      title: `Activate task ${index + 1}`,
      category: 'navigation' as const,
      when: () => numberedTasks().length > index,
      run: () => {
        const task = numberedTasks()[index]
        if (!task) return
        setMenuId(null)
        // The right-click menu closes on any pointerdown, so this is the one path that can leave it
        // open: a chord navigating away underneath it.
        setRowMenu(null)
        activateTaskSignals(task)
        navigate(pathForTask(task))
      },
    }))
    const commands = registerCommands([
      { id: 'task.create', title: 'New task', category: 'task', palette: true, run: openNew },
      ...numbered,
    ])
    const bindings = registerKeybindings([
      {
        id: 'task.create',
        command: 'task.create',
        description: 'New task',
        category: 'Tasks',
        defaultChord: 'meta+shift+n',
        when: 'global',
      },
      ...numbered.map((command, index) => ({
        id: command.id,
        command: command.id,
        description: command.title,
        category: 'Tasks',
        defaultChord: `meta+${index + 1}`,
        when: 'global' as const,
        active: () => visibleTasks().length > index,
      })),
    ])
    onCleanup(() => {
      bindings.dispose()
      commands.dispose()
      rowActions.dispose()
    })
  })

  function openNew() {
    setMenuId(null)
    const options = (projects.data ?? []).filter(
      (project) => !project.hidden && project.workspaceId === activeWorkspace()?.id,
    )
    if (!options.length) {
      toast(
        words().singular === 'project'
          ? 'This project is hidden. Show it in Projects settings first.'
          : 'This workspace has no visible projects yet. Add one in Projects settings first.',
      )
      return
    }
    const current = params.projectId
    setDraft({
      mode: 'new',
      nodeId: activeNodeId(),
      projects: options,
      projectId: options.some((project) => project.id === current) ? current! : options[0].id,
    })
  }

  function openRename(task: Task) {
    setMenuId(null)
    setDraft({ mode: 'rename', nodeId: activeNodeId(), task })
  }

  // A dialog belongs to the Node on which it opened. A fleet switch discards its local draft.
  createEffect(() => {
    const open = draft()
    if (open && open.nodeId !== activeNodeId()) setDraft(null)
  })

  // Archive uses the guarded teardown flow when the bridge is available. The plain HTTP flip is
  // for the browser dev build (docs/workspaces-and-tasks/archive.md § Archive a task).
  async function openArchive(w: Task) {
    setMenuId(null)
    const decision = await confirmTaskArchive(w, query.data ?? [])
    if (decision.confirmed) await archive(w, decision.action, decision.checked)
  }

  const childrenOf = (id: string) => (query.data ?? []).filter((task) => task.parentId === id)

  // One question for the lot, then each direct child goes through the same archive as its own row's
  // Archive, taking its nested subtasks with it. One at a time, so the teardowns don't race each other.
  async function openArchiveChildren(id: string, title: string) {
    setMenuId(null)
    const confirmed = await confirmAction({
      title: 'Archive children',
      actionLabel: 'Archive children',
      goes: `acorn archives every subtask of "${title}", including nested subtasks, and deletes the worktrees acorn made for them.`,
      stays: 'The task itself stays. You can restore subtasks from Archive.',
      danger: true,
    })
    if (!confirmed) return
    for (const child of childrenOf(id)) await archive(child, 'archive')
  }

  async function archive(w: Task, action: string, applyChecks: string[] = []) {
    if (isArchiving(w.id)) return
    // Wrapped so the row keeps a spinner for the whole teardown, the same one the task pane's
    // close button shows (`isArchiving`).
    await withArchiving(w.id, () => archiveInner(w, action, applyChecks))
  }

  async function archiveInner(w: Task, action: string, applyChecks: string[]) {
    let archivedTaskIds = [w.id]
    if (hasHostCapability({ plugin: 'terminal' })) {
      // `force`, matching the task pane's own archive. With no options, a dirty worktree comes back
      // "uncommitted changes, confirm to discard" after the owner has already confirmed that on the
      // danger row.
      const res = await archiveOrDeleteTask(w.id, action, { guarded: true, force: true, applyChecks })
      archivedTaskIds = res.archivedTaskIds ?? (res.ok ? [w.id] : [])
      if (!res.ok) {
        finishArchive(w, archivedTaskIds)
        await invalidate()
        return toast(res.output ? `${res.reason}\n${res.output}` : res.reason, { tone: 'danger' })
      }
      const warnings: string[] = []
      if (res.cleanupFailed?.length) warnings.push(`cleanup failed for: ${res.cleanupFailed.join(', ')}`)
      if (warnings.length) toast(`Archived, but ${warnings.join('; ')}.`, { tone: 'danger' })
    } else {
      const res = await archiveOrDeleteTask(w.id, action, { guarded: false })
      archivedTaskIds = res.archivedTaskIds ?? [w.id]
      // Archived even when the delete after it was refused, so the task still leaves the rail.
      if (!res.ok) toast(res.reason, { tone: 'danger' })
    }
    finishArchive(w, archivedTaskIds)
    await invalidate()
  }

  function finishArchive(w: Task, archivedTaskIds: string[]) {
    completeTaskArchive(
      w.id,
      () => {
        if (archivedTaskIds.includes(activeTaskId() ?? '')) {
          setActiveTaskId(null)
          const source = defaultSourceId()
          if (source) setSelectedSource(source) // archived the active task → fall back to the default browse
          navigate(projectPath(w.projectId))
        }
      },
      archivedTaskIds,
    )
  }

  // One rail row. A folder row draws its project's icon in the project colour and doesn't drag: its
  // place follows the project order.
  const taskRow = (w: Task, folder = false) => {
    const st = () => taskStatus(w.id)
    // Core's own states plus whatever plugins publish for this task. RailTab orders them,
    // picks a free corner for each, and legends the lot in the hover tooltip, so the icons
    // and the words cannot drift.
    const project = () => projects.data?.find((candidate) => candidate.id === w.projectId)
    const markers = () => [
      ...railStatusMarkers({
        unread: !!unreadForTask(w.id),
        status: st(),
        archiving:
          isArchiving(w.id) || (scripts.freshness() === 'live' && !!scripts.query.data?.[w.id]?.archiveInProgress),
        settingUp:
          scripts.freshness() === 'live' &&
          ['starting', 'running'].includes(scripts.query.data?.[w.id]?.setup.state ?? ''),
        pinned: pinnedTasks().has(w.id),
        untrusted: project()?.trusted === false,
      }),
      ...markersFor({ kind: 'task', id: w.id }),
    ]
    // Project identity owns the optional 3px accent. The task's projectId is the stable join;
    // workspace membership only scopes which task rows are visible.
    const accent = () => resolveProjectColor(project()?.color) ?? undefined
    const group = () => workflowGroups().get(w.id)
    return (
      <div
        class="tabrail-item"
        data-task-id={w.id}
        data-task-depth={taskDepths().get(w.id) || undefined}
        data-dragging={railDrag.dragId() === w.id || undefined}
        data-drop-position={railDrag.dropTarget()?.id === w.id ? railDrag.dropTarget()?.position : undefined}
        style={{ '--task-depth': String(taskDepths().get(w.id) ?? 0) }}
        // Warm the panes this task can show, once the pointer has settled on the row. The tasks
        // themselves are already cached; what is cold is each pane's own first read, and a task switch
        // disposes the whole task scope, so nothing else is holding it. The code of the panes it opens
        // with loads too. Keyboard focus resting on the row is the same intent as the pointer resting
        // on it.
        onPointerEnter={() => warmTask(w)}
        onPointerLeave={cancelPrefetch}
        onFocusIn={() => warmTask(w)}
        onFocusOut={cancelPrefetch}
        // The second door onto the row's actions. The platform also dispatches `contextmenu`
        // for Shift+F10 and the menu key, so this is the keyboard path too.
        onContextMenu={(e) => {
          e.preventDefault()
          setMenuId(null)
          rowMenuReturnFocus = e.currentTarget.querySelector<HTMLElement>('.tabrail-task') ?? undefined
          setRowMenu({ at: { x: e.clientX, y: e.clientY }, target: rowTarget(w) })
        }}
        onMouseDown={folder ? undefined : (e) => railDrag.begin(e, w.id)}
      >
        {/* The rail keeps owning which menu is open, because Cmd+1-9 navigation closes it and
                  that decision cannot live inside one menu instance. */}
        <Menu
          ariaLabel={`Actions for ${w.title}`}
          placement="right-start"
          open={() => menuId() === w.id}
          onOpenChange={(open) => setMenuId(open ? w.id : null)}
          trigger={() => (
            /* The task's own icon, independent of workspace/project grouping. */
            <RailTab
              class={folder ? 'tabrail-task tabrail-folder' : 'tabrail-task'}
              label={w.title}
              glyph={
                folder
                  ? (project()?.icon ?? localTaskGlyph(project()?.name ?? w.title))
                  : (w.icon ?? (w.origin === 'local' ? localTaskGlyph(w.title) : originIcon(w.origin)))
              }
              active={!selectedSource() && w.id === activeTaskId()}
              accent={accent()}
              markers={markers()}
              data-tip-sub={[w.branch ?? 'Project folder', taskOriginAppearance(w.origin).tooltip]
                .filter(Boolean)
                .join(' · ')}
              aria-haspopup="menu"
              aria-expanded={menuId() === w.id}
              onClick={() => onRowClick(w)}
            />
          )}
        >
          {(menu) => (
            <>
              {/* No heading rows: the tab's tip already names the task and its branch. Both
                        doors onto a task row draw from the same registry (docs/plugins/menus-and-markers.md
                        § Context menus), so they cannot offer different things. */}
              <ContextMenuItems context={menu} location="task.row" target={rowTarget(w)} />
            </>
          )}
        </Menu>
        <Show when={group()?.workflowDescendants}>
          <button
            type="button"
            class="tabrail-task-disclosure"
            aria-label={`${group()?.expanded ? 'Collapse' : 'Show'} ${group()?.workflowDescendants} workflow tasks under ${w.title}`}
            aria-expanded={group()?.expanded}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              toggleWorkflowRoot(w.id)
            }}
          >
            {group()?.expanded ? '▾' : '▸'}
            <span>{group()?.workflowDescendants}</span>
          </button>
        </Show>
      </div>
    )
  }
  const CoreTaskList = () => (
    <div class="tabrail-list">
      <For each={visibleTasks()}>{(w) => taskRow(w)}</For>
    </div>
  )
  const coreTaskList = registerCoreExclusiveSlot('rail.taskList', CoreTaskList)
  onCleanup(() => coreTaskList.dispose())

  const taskListRef = mintSlotRef()
  // One memo per drawn source, held across a reorder because it follows the id. A marker change then
  // reads the source it names again, not every source.
  const sourceMarkers = mapArray(
    () => sources().map((source) => source.id),
    (id) => createMemo(() => markersFor({ kind: 'source', id })),
  )
  // A memo, so the rail's buttons and a plugin's rail share one build per change. A getter rebuilt
  // every source each time a button read it.
  const railProps = createMemo((): RailProps => ({
    sources: sources().map((source, at) => ({
      id: source.id,
      label: source.label,
      icon: source.glyph,
      selected: selectedSource() === source.id,
      markers: sourceMarkers()[at]!(),
    })),
    workspaces: (workspaces.data ?? [])
      .filter((workspace) => workspace.projects.length)
      .map((workspace) => ({
        id: workspace.id,
        label: workspace.name,
        active: workspace.id === activeWorkspace()?.id,
      })),
    collapsed: prefs.data?.[PrefKeys.leftCollapsed] === 'true',
    formFactor: formFactor(),
    slots: { taskList: taskListRef },
    selectSource: (id) => {
      if (sources().some((source) => source.id === id)) selectSource(id)
    },
    openContextMenu: openSourceMenu,
    openWorkspace: (id) => {
      const workspace = workspaces.data?.find((candidate) => candidate.id === id)
      const first = workspace?.projects[0]
      if (first) navigate(projectPath(first.id))
    },
    toggleCollapsed: () =>
      void saveJsonPref(queryClient, PrefKeys.leftCollapsed, prefs.data?.[PrefKeys.leftCollapsed] !== 'true'),
    reorderSources: (ids) => {
      const available = sources().map((source) => source.id)
      if (
        ids.length !== available.length ||
        new Set(ids).size !== available.length ||
        ids.some((id) => !available.includes(id))
      )
        return
      // The drawn icons take the drawn slots in their new order, and a hidden source keeps its own
      // slot, so showing it again puts it back where it was.
      const drawn = [...ids]
      const merged = openableSources().map((source) => (available.includes(source.id) ? drawn.shift()! : source.id))
      void saveOrder({ ...railOrder(), sources: merged })
    },
    createTask: openNew,
  }))

  const CoreRail = (own: { value?: unknown }) => {
    const value = () => own.value as RailProps
    const sourceIds = createMemo(() => value().sources.map((source) => source.id))
    const sourceById = createMemo(() => new Map(value().sources.map((source) => [source.id, source])))
    return (
      <nav class="tabrail" data-collapsed={value().collapsed || undefined}>
        <div class="tabrail-zone tabrail-sources" hidden={sourcesCollapsed()}>
          {/* Keyed by id rather than by row, so a button and the presentation it reads live as long as
              the source is drawn, not as long as one render of the rail's data. */}
          <For each={sourceIds()}>
            {(id) => {
              const presentation = createSourcePresentation(id)
              return (
                <Show when={sourceById().get(id)}>
                  {(source) => (
                    <RailTab
                      class="tabrail-source"
                      data-source-id={id}
                      label={source().label}
                      glyph={source().icon}
                      active={source().selected}
                      markers={[...source().markers]}
                      // The tooltip already says what the picture shows, so the picture says nothing.
                      artwork={
                        presentation.artwork() && (
                          <Artwork
                            preset="rail"
                            image={presentation.artwork()!.image}
                            owner={presentation.artwork()!.owner}
                            icon={source().icon}
                            decorative
                          />
                        )
                      }
                      info={presentation.tooltip()}
                      notice={presentation.notice()}
                      aria-current={source().selected ? 'page' : undefined}
                      onClick={() => value().selectSource(id)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        sourceMenuReturnFocus = event.currentTarget
                        value().openContextMenu?.(id, menuPoint(event))
                      }}
                    />
                  )}
                </Show>
              )
            }}
          </For>
        </div>
        <RailDivider label="sources" collapsed={sourcesCollapsed()} onToggle={setSourcesCollapsed} />
        <Show when={folderTasks().length}>
          <div class="tabrail-zone tabrail-folders" hidden={foldersCollapsed()}>
            <For each={folderTasks()}>{(w) => taskRow(w, true)}</For>
          </div>
          <RailDivider label="project folders" collapsed={foldersCollapsed()} onToggle={setFoldersCollapsed} />
        </Show>
        <NestedChromeSlot slotRef={value().slots.taskList} />
        <RailTab
          class="tabrail-bottom"
          label="New task"
          glyph="plus"
          data-tip-key={newTaskChord()}
          onClick={value().createTask}
        />
      </nav>
    )
  }
  const coreRail = registerCoreExclusiveSlot('rail', CoreRail)
  onCleanup(() => coreRail.dispose())

  return (
    <div class="rail-host" data-collapsed={railProps().collapsed || undefined}>
      <ExclusiveSlotHost
        slot="rail"
        value={railProps()}
        nestedSlots={[{ ref: taskListRef, render: () => <ExclusiveSlotHost slot="rail.taskList" /> }]}
      />
      {/* One right-click menu for the whole list. Focus returns to the row's own button on dismiss,
          which is what keeps it usable from the keyboard. */}
      <ContextMenuHost
        location="task.row"
        ariaLabel={rowMenu() ? `Actions for ${rowMenu()!.target.title}` : 'Task actions'}
        opening={rowMenu}
        onClose={() => setRowMenu(null)}
        returnFocus={() => rowMenuReturnFocus}
      />
      <ContextMenuHost
        location="rail.source"
        ariaLabel={sourceMenu() ? `Actions for ${sourceMenu()!.target.title}` : 'Source actions'}
        opening={sourceMenu}
        onClose={() => setSourceMenu(null)}
        returnFocus={() => (sourceMenuReturnFocus?.isConnected ? sourceMenuReturnFocus : undefined)}
      />
      <Show when={draft()} keyed>
        {(open) => <TaskDraftDialog draft={open} tasks={() => query.data} onClose={() => setDraft(null)} />}
      </Show>
      <Show when={taskLaunchRequest()} keyed>
        {(open) => (
          <TaskDraftDialog
            draft={{ mode: 'new', ...open, projects: projects.data ?? [] }}
            tasks={() => query.data}
            onClose={closeTaskLaunch}
          />
        )}
      </Show>
      <Show when={actionPickerRequest()} keyed>
        {(open) => <ActionPickerDialog request={open} />}
      </Show>
    </div>
  )
}

// The line between two rail sections, with a chevron that folds away the section above it, the way
// the sidebar's edge button folds away the column to its left. Stored per device.
function RailDivider(props: { label: string; collapsed: boolean; onToggle: (collapsed: boolean) => void }) {
  const verb = () => (props.collapsed ? 'Show' : 'Hide')
  return (
    <div class="tabrail-sep" data-collapsed={props.collapsed || undefined}>
      <Button
        variant="bare"
        size="xs"
        iconOnly
        label={`${verb()} ${props.label}`}
        tip={`${verb()} ${props.label}`}
        expanded={!props.collapsed}
        onPress={() => props.onToggle(!props.collapsed)}
      >
        <Icon name={props.collapsed ? 'chevron-down' : 'chevron-up'} />
      </Button>
    </div>
  )
}
