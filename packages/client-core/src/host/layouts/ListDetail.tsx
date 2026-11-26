import { Show } from 'solid-js'
import { paneCollapseKey, sidebarCollapse } from '../../kit/lib/layout/collapseState'
import { CollapseEdge, SplitHandle, ViewSwitch } from '../../kit/components/primitives'
import { formFactor } from '../../infra/platform'
import { createNarrowView } from '../../kit/lib/layout/narrowView'
import { createSplitDrag } from '../../kit/lib/layout/split'
import { retainScroll } from '../../kit/lib/layout/retainScroll'
import { layoutState } from './state'
// Imported for `use:regionFocus` below: Solid compiles a directive to a bare reference, so the
// import has to be here even though nothing calls it.
// eslint-disable-next-line no-unused-vars -- used by the `use:regionFocus` directive.
import { regionFocus } from '../keys/focusRegions'
import type { LayoutProps } from './regions'

// `list-detail`: a list beside a detail, with the host drawing the divider and the drag handle.
//
// Regions: `list`, `detail`, and optionally `list-header` and `list-footer`, which pin above and below
// the list's own scroll. Two focus groups, `list` and `detail`.
//
// Hiding `list` drops the whole column, its header and footer with it, and the detail takes the width.
// That is what a pane collapsing its library asks for, and it is the same move the narrow projection
// makes on every selection.
//
// Collapsing is the other answer to the same question, and the column survives it: it narrows to the
// width of the icon rails and each row keeps one mark. Every pane that names this layout gets the
// control, with no field on the contribution, because a pane that names `list-detail` is a sidebar by
// definition. The kit's `ListDetail` node has to be told, since it also draws splits that are two
// halves of one document.
//
// The regions are left alone while collapsed. A pane's `list-header` is the pane's own, so whether it
// becomes one icon or nothing at all is a question only the pane can answer, and it answers it by
// reading the same signal this does (kit/lib/layout/collapseState.ts).
//
// Narrow: one region at a time, with no divider or collapse control. The pane's `selection` changing to
// a key shows the detail, **Back** returns to the list and leaves the selection alone, and **Show detail**
// goes forward again. Terminal: the same below 80 columns, two columns above it, with a key to switch
// groups.

// The list's width in pixels, once someone has dragged it. Zero means "whatever --listdetail-w says",
// which is a clamp against the viewport rather than a number, so the default cannot be written here.
const MIN_LIST_WIDTH = 120
const MAX_LIST_FRACTION = 0.6

export function ListDetail(props: LayoutProps) {
  // Fixed for a boot, so the branch never remounts a region.
  const narrow = formFactor() === 'narrow'
  const [width, setWidth] = layoutState(props.stateKey, 'list-width', 0)
  const [stored, setCollapsed] = sidebarCollapse(paneCollapseKey(props.stateKey))
  // A pane that never offered the control must not come back collapsed because it once did, or a
  // stored flag from an earlier build leaves a rail nobody can widen.
  const collapsed = () => !narrow && props.collapsible === true && stored()
  const [view, setView] = createNarrowView(
    () => props.selection,
    () => props.selectionScope,
  )
  const listHidden = () => props.hidden?.includes('list') === true
  // A hidden list leaves the detail alone on screen, narrow or not, so there is nothing to go back to.
  const showList = () => !listHidden() && (!narrow || view() === 'list')
  const showDetail = () => !narrow || listHidden() || view() === 'detail'
  let root: HTMLDivElement | undefined
  let list: HTMLElement | undefined
  // Snapshotted at pointer-down, so a keyboard nudge measures from the width on screen rather than
  // from the last drag's start.
  let dragStart: number | null = null
  // The ceiling is this layout's own box, never the window. A pane is one column of a task row, so the
  // window is not what its list is allowed to fill, and no layout may read the window's width (the pane
  // layouts block in shell.css, and docs/ui-design/closed-kit.md § What the kit and layouts must never
  // do, item 12). Before the element is measurable there is no ceiling to apply; the floor still holds.
  const ceiling = () => {
    const extent = root?.offsetWidth ?? 0
    return extent > 0 ? extent * MAX_LIST_FRACTION : Number.POSITIVE_INFINITY
  }
  const drag = createSplitDrag({
    axis: 'x',
    label: `Resize ${props.label} list`,
    onStart: () => {
      dragStart = width() || (list?.offsetWidth ?? MIN_LIST_WIDTH)
    },
    onDelta: (deltaPx) => {
      const from = dragStart ?? (width() || (list?.offsetWidth ?? MIN_LIST_WIDTH))
      setWidth(Math.min(Math.max(from + deltaPx, MIN_LIST_WIDTH), ceiling()))
    },
    onCommit: () => {
      dragStart = null
    },
  })

  return (
    <div
      ref={root}
      class="pane layout-list-detail"
      data-view={narrow ? view() : undefined}
      style={width() && !collapsed() ? { '--listdetail-w': `${width()}px` } : undefined}
    >
      <Show when={showList()}>
        {/* <aside> rather than a div: the list is a complementary landmark, and naming it is how a
            screen reader tells two same-shaped columns apart. */}
        <aside
          ref={list}
          class="layout-region-list"
          data-collapsed={collapsed() ? '' : undefined}
          aria-label={`${props.label} list`}
          use:regionFocus={{ paneId: props.stateKey, regionId: 'list' }}
        >
          <Show when={collapsed()}>
            <div class="layout-collapsed-header" aria-hidden="true" />
          </Show>
          <Show when={!collapsed() || props.collapseContent !== 'empty'}>
            {props.regions['list-header']?.()}
            <div
              class="layout-list-scroll"
              ref={(element) =>
                retainScroll(element, {
                  key: () => props.scrollScope ?? '',
                  read: (scope) => layoutState(props.stateKey, `list-scroll:${scope}`, 0)[0](),
                  write: (scope, offset) => layoutState(props.stateKey, `list-scroll:${scope}`, 0)[1](offset),
                })
              }
            >
              {props.regions.list?.()}
            </div>
            <Show when={props.regions['list-footer']}>
              <div class="layout-list-footer">{props.regions['list-footer']?.()}</div>
            </Show>
          </Show>
          <Show when={narrow && props.selection !== null}>
            <ViewSwitch to="detail" onSwitch={() => setView('detail')} />
          </Show>
        </aside>
        {/* The same edge the kit's split draws, from the same node, so the two collapse controls
            cannot drift apart again (kit/components/layout/ListDetail.tsx § CollapseEdge). A pane that
            cannot collapse gets the bare grip and no wrapper. */}
        <Show when={!narrow}>
          <Show when={props.collapsible} fallback={<SplitHandle axis="x" drag={drag} />}>
            <CollapseEdge
              collapsed={collapsed()}
              onToggle={() => setCollapsed(!collapsed())}
              drag={drag}
              listLabel={props.label}
            />
          </Show>
        </Show>
      </Show>
      <Show when={showDetail()}>
        <Show when={narrow && !listHidden()}>
          <ViewSwitch to="list" onSwitch={() => setView('list')} />
        </Show>
        <div class="layout-region-detail" use:regionFocus={{ paneId: props.stateKey, regionId: 'detail' }}>
          {props.regions.detail?.()}
        </div>
      </Show>
    </div>
  )
}
