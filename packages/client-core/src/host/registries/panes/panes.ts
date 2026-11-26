import {
  createComponent,
  createMemo,
  createRenderEffect,
  lazy,
  onCleanup,
  onMount,
  Suspense,
  type Accessor,
  type Component,
  type JSX,
} from 'solid-js'
import type { QueryClient } from '@tanstack/solid-query'
import { isPaneLayout, regionProblem, type PaneLayoutName } from '@acorn/protocol/paneLayouts.ts'
import type { Region } from '../../layouts'
import { suppliedLayout, suppliedRegionPlaceholder } from '../../layouts/table'
import type { Task } from '../../../infra/queries'
import { hasHostCapability, type HostCapabilityRequirement } from '../../../infra/node/hostCapabilities'
import { formFactor } from '../../../infra/platform'
import type { FormFactor } from '@acorn/protocol/chrome.ts'
import { markPaneDrawn, paneDrawn, paneModel, paneModelScope } from './paneModels'
import { recordSample, startSpan, type SpanHandle } from '../../../infra/telemetry/emitter'
import { featureMounted } from '../../../infra/telemetry/featureOpening'
import { Registry, type Disposable } from '../../../kit/lib/state/registry'
import { createLogger } from '../../../infra/telemetry/logger'

const log = createLogger('pane')

export type PaneId = string

/** Everything about a pane that is true whichever way it draws itself. */
type PaneCommon = {
  id: PaneId
  providerId?: string
  label: string
  glyph: string
  description?: string
  order: number
  /** False for a command-only diagnostic pane. The pane remains addressable by `openPane`. */
  showInSwitcher?: boolean
  defaultChord?: string
  requires?: HostCapabilityRequirement
  /** The form factors the pane draws at. Absent means all of them, because a pane draws with the kit. */
  formFactor?: readonly FormFactor[]
  when?: (task: Task) => boolean
  /** A linkable item currently selected in this pane, when the pane can report one. */
  selectedItem?: (task: Task) => string | undefined
  /** The web address of what this pane shows for a task, offered as Copy URL on its rail button. */
  url?: (task: Task) => string | undefined
  /**
   * Warm this pane's first read for a task the reader is pointing at but has not opened
   * (docs/panes/contributions.md § Contributions).
   *
   * Called on a deliberate hover over a rail row rather than on a scroll past one, for every pane
   * this task could show. It is best-effort by construction: it returns nothing, and a rejection
   * inside it only means the first paint is not instant. A pane with nothing worth warming — or
   * whose first read spawns a process rather than fetching a row — declares nothing.
   */
  prefetch?: (task: Task, queryClient: QueryClient) => void
  minWidth?: number
  /**
   * This pane can draw an archived task: it reads the task's stored history and needs no worktree
   * (docs/panes/contributions.md § Contributions). The archive page previews an archived task in the ordinary pane
   * host, and a pane without this is omitted from both its layout and switcher.
   *
   * Opt in, because the safe default is not to run. An editor, a diff, a container or a run target
   * would find no worktree, and a pane that can start work would start it on a task that is archived.
   */
  readsArchived?: boolean
  /**
   * Other plugins may mark this pane's switcher button through `core:pane`
   * (../../annotations/statusAnnotations.ts). The owner's consent: absent, the host never asks.
   */
  statusAnnotations?: boolean
  /**
   * This pane calls `featureUsable(id)` once its content can be used
   * (docs/telemetry/renderer.md § Feature openings). Without it the host closes the pane's opening
   * record when the pane mounts, and labels that measurement a proxy.
   */
  reportsUsable?: boolean
}

export type PaneContribution = PaneCommon & {
  component: Component<{ task: Task }>
  /** Set when the pane declared a layout. Read by nothing but a test; the component below draws it. */
  layout?: PaneLayoutName
  /** Set by the host for a declared layout: start loading the layout's and regions' code without drawing. */
  preload?: () => void
}

/**
 * A pane that names one of the host's layouts and fills its regions
 * (@acorn/protocol/paneLayouts.ts, docs/panes/layout.md § Layout model).
 *
 * The regions are components rather than elements, so a layout that draws one region at a time mounts
 * one. `tabs` names its panels `panel:<tab id>` and takes the bar from `tabs`.
 */
export type PaneLayoutContribution<M = undefined> = PaneCommon & {
  layout: PaneLayoutName
  /**
   * What every region of this pane shares, built once per task. The host keeps it for the last few
   * tasks the pane drew and disposes it when the task falls out of that list or is evicted
   * (./paneModels.ts, docs/panes/models.md § Pane models).
   *
   * Regions are separate components the host mounts side by side, so a selection, a draft or an
   * autosave timer that two of them touch has to outlive both — and a region can be unmounted while
   * the pane is still open, which is what a collapsed list column is. Declaring it here is what makes
   * `list-detail` usable at all; without it a pane with two regions has to be one region with a split
   * drawn inside it.
   *
   * Called inside the model's own reactive root, so resources and effects it creates are disposed
   * together. Omit it and the regions are handed `undefined`, which is every pane whose regions share
   * nothing.
   *
   * The model outlives the view. It is kept after the reader moves to another task, until a different
   * task asks for this pane, so its effects go on running with nobody looking. `pane.shown` is what an
   * effect that polls, or marks something as seen, reads first.
   */
  model?: (task: Task, pane: PaneModelContext) => M
  regions: Record<string, Component<{ task: Task; model: M }>>
  tabs?: readonly { id: string; label: string }[]
  /** Regions this pane is not showing right now, asked per render. */
  hidden?: (task: Task) => readonly string[]
  /**
   * `list-detail` only: offer the control that narrows the list column to the width of the icon
   * rails (kit/lib/layout/collapseState.ts).
   *
   * Opt in rather than automatic, because collapsing is a bargain the pane has to keep. The column
   * narrows to 48px and every row in it has to come back as one mark, which the pane arranges by
   * reading the same signal and passing each `Row` a `collapsed` slot. A pane that collapses without
   * doing that gets a rail of full-width rows clipped mid-word.
   *
   * A pane drawn from a remote tree cannot author one-mark rows because its worker cannot read a host
   * signal. Loaded `list-detail` panes therefore use the empty form, leaving only the host-owned
   * expand control (docs/plugins/tree-contract.md § The tree contract).
   */
  collapsible?: boolean
  /** Use an empty rail when the list has no useful one-mark representation. */
  collapseContent?: 'rows' | 'empty'
  /**
   * `list-detail` only: what the list has selected, as a key, or null for nothing. A layout that shows
   * one region at a time, which is the phone's, pushes the detail when this changes to a key
   * (docs/panes/layout.md § Layout model). Read it from the selection the model already keeps.
   *
   * Without it the narrow layout stays on the list until someone presses **Show detail**, so a pane
   * works on a phone before its author adds this.
   */
  selection?: (task: Task, model: M) => string | null
  /**
   * `list-detail` only: which list `selection` belongs to, for a pane whose list changes under it, such
   * as one tab per list. A key that changes along with the scope is a different list's, not a pick, so
   * the narrow layout stays where it is.
   */
  selectionScope?: (task: Task, model: M) => string
}

/** What the host tells a pane's model about the pane it belongs to. */
export type PaneModelContext = {
  /** Whether this pane is drawing the model's task right now. False on another task, a rail source,
   *  or another pane of the same task. The host keeps models for several recent tasks, so a model
   *  that polls, runs a timer, or re-reads on an event waits while this is false. */
  shown: Accessor<boolean>
}

// `any` for the reason `sourceRegistry` is `SourceContribution<any>`: the registry is heterogeneous by
// construction and each entry's model type is the pane's, not the registry's.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
export type PaneRegistration = PaneContribution | PaneLayoutContribution<any>

// There is no `keepAlive` here. What keeps a pane cheap to leave and come back to is ./paneModels.ts
// for recent tasks and the query cache for the rest, warmed by `prefetch` above. A hidden element tree per
// task is the memory shape this codebase declined for the agent transcript
// (docs/managed-agents/transcript.md).
//
// There is no per-pane `freshness` hook here (docs/panes/contributions.md § Contributions has the reason).
//
// A pane's own query status is only knowable reactively. TanStack's `getQueryState` is a snapshot, so
// a `freshness(task)` field returning one would render a badge that never updated, which is worse
// than no badge. Making it reactive means either a QueryObserver subscription per pane per render
// inside the host's `<For>`, or each pane publishing a signal it does not currently have.

/**
 * Ends a `pane.region` span once its region has actually drawn something.
 *
 * Inside the region's own `Suspense` rather than around it, which is what makes the span measure to
 * content: Solid holds effects created under a suspended boundary until it resolves, so a region
 * waiting on a `lazy()` import or a resource ends its span when the reader can see it, not when the
 * host asked for it.
 */
function MeasuredRegion(props: { paneId: PaneId; span: SpanHandle; children: JSX.Element }): JSX.Element {
  onMount(() => {
    recordSample('core', 'pane.region.mount', 1)
    props.span.end()
    // The first region with content is the proxy for a pane that does not report usable for itself.
    featureMounted(props.paneId)
  })
  return props.children
}

/** The host's labelled placeholder for a pane whose layout or region code is still loading. */
function loadingPlaceholder(label: string): JSX.Element {
  const Placeholder = suppliedRegionPlaceholder()
  return Placeholder ? createComponent(Placeholder, { label }) : null
}

/** Turn a declared layout into the component every consumer of this registry already expects. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as PaneRegistration above
function drawLayout(entry: PaneLayoutContribution<any>, owner?: string): PaneContribution {
  if (!isPaneLayout(entry.layout)) throw new Error(`pane '${entry.id}' names an unknown layout '${entry.layout}'`)
  const problem = regionProblem(entry.layout, Object.keys(entry.regions))
  // At registration rather than at render: a pane missing a region is a programming error, and finding
  // it when someone opens the pane means finding it in front of a user.
  if (problem) throw new Error(`pane '${entry.id}': ${problem}`)
  const layout = entry.layout
  // The host's own table first, the DOM's as the fallback, because a second host draws its layouts
  // with its own components and this registry is the one place that decided otherwise
  // (../../layouts/table.ts).
  //
  // Behind `lazy` because this module is imported by bare-Node test suites with no Solid transform,
  // where a static import of a `.tsx` file would make it unimportable. The `??` short-circuits, so a host that
  // supplied a table never reaches for the DOM one at all.
  const Draw = lazy(async () => ({
    default: suppliedLayout(layout) ?? (await import('../../layouts')).LAYOUTS[layout],
  }))
  return {
    ...entry,
    // A region that is not a `lazy()` has nothing to load. A failed load is the region boundary's to
    // show when the pane draws, with its Try again.
    preload: () => {
      for (const component of [Draw, ...Object.values(entry.regions)]) {
        void (component as { preload?: () => Promise<unknown> }).preload?.().catch(() => {})
      }
    },
    component: (props) => {
      const scope = paneModelScope()
      const regions: Record<string, Region> = {}
      // A getter, so the model is looked up when a region renders rather than when the pane is built,
      // and a pane that switches task hands its regions the new task's model without remounting them.
      const model = () =>
        entry.model
          ? paneModel(
              entry.id,
              props.task.id,
              () => {
                const taskId = props.task.id
                return entry.model!(props.task, { shown: createMemo(() => paneDrawn(entry.id, taskId, scope)) })
              },
              owner ?? 'core',
              scope,
            )
          : undefined
      // For as long as this pane draws this task, which is what the model's `shown` reads.
      createRenderEffect(() => onCleanup(markPaneDrawn(entry.id, props.task.id, scope)))
      for (const [name, Region] of Object.entries(entry.regions)) {
        // Under a `Suspense` of its own, because a region is a `lazy()` component and a pending one
        // renders as an empty string, which would draw the region's rectangle empty until the module
        // lands. The boundary draws the host's labelled placeholder instead. One boundary per region
        // rather than one per pane, so a slow region does not blank the ones beside it.
        //
        // The boundary covers the module arriving and nothing after it. Everything under a region
        // shares it, and `@tanstack/solid-query` suspends whatever boundary is above it whenever
        // `.data` is read on an empty cache, so without the solid-js patch a query that starts once the
        // region is on screen would take the region back out of the document for the length of its
        // fetch. With it, a boundary that has drawn never swaps back to its fallback; patches/README.md
        // holds the reasoning.
        regions[name] = () => {
          // Opened here, where the host asks for the region, and ended when the region's content
          // mounts. A region that suspends is the case worth measuring: everything between those two
          // moments is a rectangle the reader is looking at with nothing in it.
          const span = startSpan(owner ?? 'core', {
            name: 'pane.region',
            attrs: { seam: 'pane.region', 'pane.id': entry.id, 'pane.region': name },
          })
          return createComponent(Suspense, {
            get fallback() {
              return loadingPlaceholder(entry.label)
            },
            get children() {
              return createComponent(MeasuredRegion, {
                paneId: entry.id,
                span,
                get children() {
                  return createComponent(Region, {
                    get task() {
                      return props.task
                    },
                    get model() {
                      return model()
                    },
                  })
                },
              })
            },
          })
        }
      }
      // The layout is a `lazy` too, and a pending one renders as an empty string for the same
      // reason a region does, so it gets the same boundary and placeholder.
      return createComponent(Suspense, {
        get fallback() {
          return loadingPlaceholder(entry.label)
        },
        get children() {
          return createComponent(Draw, {
            stateKey: entry.id,
            label: entry.label,
            regions,
            ...(entry.tabs ? { tabs: entry.tabs } : {}),
            // A getter, so a pane that hides a region on a signal re-renders the layout rather than the
            // pane. Collapsing a library must not remount the note being edited.
            get hidden() {
              return entry.hidden?.(props.task)
            },
            collapsible: entry.collapsible === true,
            collapseContent: entry.collapseContent ?? 'rows',
            // A getter for the reason `hidden` is: the selection moves without the pane redrawing.
            get selection() {
              return entry.selection?.(props.task, model())
            },
            get selectionScope() {
              return entry.selectionScope?.(props.task, model())
            },
            get scrollScope() {
              return props.task.id
            },
          })
        },
      })
    },
  }
}

/** The registry, plus the one thing it does beyond holding entries: it draws a declared layout. */
class PaneRegistry extends Registry<PaneContribution> {
  override register(entry: PaneRegistration, owner?: string): Disposable {
    return super.register('regions' in entry ? drawLayout(entry, owner) : entry, owner)
  }
}

export const paneRegistry = new PaneRegistry('pane')

export const paneContributions = (): readonly PaneContribution[] =>
  [...paneRegistry.entries()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

export const paneContribution = (id: PaneId): PaneContribution | undefined => paneRegistry.get(id)
export const paneAvailable = (pane: PaneContribution, task?: Task): boolean =>
  hasHostCapability(pane.requires) &&
  (!pane.formFactor || pane.formFactor.includes(formFactor())) &&
  (!task || task.status !== 'archived' || pane.readsArchived === true) &&
  (!task || !pane.when || pane.when(task))

/** A hover shorter than this is the pointer crossing the rail, not a reader looking at a row. */
export const PANE_PREFETCH_HOVER_MS = 150

/** Every available pane's `prefetch` for one task, run once. Failures are the pane's to swallow. */
const prefetchPanes = (task: Task, queryClient: QueryClient): void => {
  for (const pane of paneContributions()) {
    if (!pane.prefetch || !paneAvailable(pane, task)) continue
    try {
      pane.prefetch(task, queryClient)
    } catch (error) {
      // A pane that throws on the way to warming a cache must not take the rail's pointer handler
      // with it. Nothing is missing afterwards; the pane fetches on mount.
      log.error(`'${pane.id}' failed to prefetch`, error, { 'pane.id': pane.id })
    }
  }
}

/**
 * The hover half: a rail row calls this on pointer enter and cancels it on leave, so scrolling the
 * rail past twenty rows fetches nothing. It also starts loading the code of `shown`, the panes the task
 * opens with, so a first opening doesn't wait on its chunks. Only those: the rest load when opened.
 */
export const schedulePanePrefetch = (
  task: Task,
  queryClient: QueryClient,
  shown: readonly PaneId[] = [],
): { cancel: () => void } => {
  const timer = setTimeout(() => {
    prefetchPanes(task, queryClient)
    for (const id of shown) {
      const pane = paneContribution(id)
      if (pane && paneAvailable(pane, task)) pane.preload?.()
    }
  }, PANE_PREFETCH_HOVER_MS)
  return { cancel: () => clearTimeout(timer) }
}
