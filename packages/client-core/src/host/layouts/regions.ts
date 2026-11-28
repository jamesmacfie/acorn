import type { JSX } from 'solid-js'

// What every layout is handed (docs/panes/layout.md § Layout model).
//
// One props type for all seven layouts, because the pane registry's render path and the remote root
// both build these props without knowing which layout they are building for. A layout reads the
// fields it has regions for and ignores the rest.

/**
 * A region's contents, as a thunk.
 *
 * A thunk rather than an element, so a layout that draws one region at a time (`tabs`, and `wizard`)
 * never mounts the ones it is not showing.
 */
export type Region = () => JSX.Element

export type LayoutProps = {
  /** The pane id. Keys the host's per-pane layout state: the selected tab, the split position. */
  stateKey: string
  /** The pane's label, for the landmark names a layout puts on its regions. */
  label: string
  regions: Partial<Record<string, Region>>
  /** Regions the pane is not showing right now. A layout drops them and gives their space to the
   *  regions that are left, which is also the mechanism the narrow projections need. */
  hidden?: readonly string[]
  /** `list-detail` only. Offer the control that collapses the list column to a rail. Opt in, because
   *  the pane has to give each of its rows a `collapsed` slot for the rail to be readable
   *  (`collapsible` on the pane contribution). */
  collapsible?: boolean
  /** `list-detail` only. An empty collapse keeps only the header-height expand control instead of
   *  asking the list region to provide one-mark row variants. */
  collapseContent?: 'rows' | 'empty'
  /** `list-detail` only. What the list is showing, usually the task, so that each one keeps its own
   *  scroll position in the list column rather than every task sharing the pane's. */
  scrollScope?: string
  /** `list-detail` only. What the list has selected, as a key, or null for nothing. A narrow layout
   *  shows the detail when it changes to a new key. Absent for a pane with no selection to report,
   *  which stays on the list until someone presses **Show detail**. */
  selection?: string | null
  /** `list-detail` only. Which list `selection` belongs to. A key that changes with the scope doesn't
   *  show the detail, because nobody picked it. */
  selectionScope?: string
  /** `tabs` only. The bar, in order; each entry has a `panel:<id>` region. */
  tabs?: readonly { id: string; label: string }[]
  /** `wizard` only. The host draws the indicator from these and the back and next controls. */
  steps?: readonly { id: string; label: string }[]
  current?: string
  onStep?: (id: string) => void
  /** `wizard` only. Blocks next, and the finish action, while the step is incomplete or busy. */
  canAdvance?: boolean
  /** `wizard` only. The step's **Next** text, such as "Continue". Defaults to "Next". */
  nextLabel?: string
  /** `wizard` only. The last step's button, which the host draws in place of **Next**. */
  finishLabel?: string
  onFinish?: () => void
  /** `wizard` only. A way out of the whole flow, at the footer's start, on every step but the last. */
  skipLabel?: string
  onSkip?: () => void
  /** `wizard` only. The skip button's tip, for what skipping means. */
  skipTip?: string
}

export type Layout = (props: LayoutProps) => JSX.Element
