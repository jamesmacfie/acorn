import { createEffect, createSignal, createUniqueId, For, onMount, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import { createAnchoredPopover, type AnchoredPopover } from '../../lib/controls/anchor'
import { createDomCollection } from '../../keys/collection'
import { isNarrow } from '../../lib/layout/narrowView'
import { Badge } from '../content/Badge'
import { claimField, FieldProvider, NO_FIELD, type ControlOwn } from './controlAttrs'
import { DropdownTrigger } from './DropdownTrigger'
import { Input } from './Input'

/** How many options it takes before the list grows a filter box. A native <select> answers a
 *  keystroke with type-ahead; ours draws its own list, so past this length it needs a real one. A
 *  Linear connection offers up to 250 projects and a repository list is not much shorter. Below it,
 *  a box above four rows is noise. */
const FILTER_FROM = 8

/** The detail card's width beside the list, and the room it needs on that side before it goes there. */
const DETAIL_WIDTH = 256
const DETAIL_GAP = 8

/** One row of a Select. A row that needs markup wants a Picker, or a Menu. */
export type SelectOption = {
  value: string
  label: string
  /** A muted second line in the open list, under the label. With one, each line stays on one line
   *  and ends in an ellipsis, rather than wrapping. The trigger shows the label alone. */
  description?: string
  group?: string
  disabled?: boolean
  /** A few words each, drawn as small tags after the label in the open list. */
  chips?: readonly string[]
  /** The long form, in a card beside the open list while this row is under the pointer or holds
   *  focus. A card rather than a hover tip, so a keyboard reaches it too. */
  detail?: string
}

/** The open list. Mounted only while the popover is open, so the row refs, the filter text and the
 *  active index start empty on every open rather than accumulating a copy of the list. */
function SelectList(props: {
  popover: AnchoredPopover
  options: () => readonly SelectOption[]
  value: () => string | undefined
  ariaLabel?: string
  onPick: (option: SelectOption) => void
}) {
  let listRef: HTMLDivElement | undefined
  let filterRef: HTMLInputElement | undefined
  const [query, setQuery] = createSignal('')
  const filtered = () => {
    const text = query().trim().toLowerCase()
    if (!text) return props.options()
    return props
      .options()
      .filter((option) => `${option.label}\n${option.description ?? ''}`.toLowerCase().includes(text))
  }
  // Measured against the whole list, not the filtered one: a box that disappeared once you had
  // narrowed the list to seven rows would take the text you typed with it.
  const filterable = () => props.options().length >= FILTER_FROM
  // What Enter takes. The first row a click could reach, which is not always the first match.
  const topMatch = () => filtered().find((option) => !option.disabled)
  // Read the rows back out of the DOM rather than collecting them as they mount: options can arrive
  // while the list is open, and a collected array keeps handing the arrow keys rows that have been
  // detached since. That is also why this is a DOM collection: the rows are the kit's, but their
  // membership is only knowable at the moment a key arrives (../../keys/collection.ts).
  const enabled = () => [...(listRef?.querySelectorAll<HTMLButtonElement>('.ui-menu-item:not([disabled])') ?? [])]
  const collection = createDomCollection({ selector: '.ui-menu-item' })
  // The row the detail card describes: the one under the pointer, else the one holding focus, else
  // the current value. From the filter box it's the top match, because that's what Enter takes.
  const [hovered, setHovered] = createSignal<string>()
  // `null` while the filter box has focus.
  const [focused, setFocused] = createSignal<string | null>()
  const active = () => {
    const value = hovered() ?? (focused() === null ? topMatch()?.value : focused()) ?? props.value()
    return props.options().find((option) => option.value === value)
  }
  const detailId = createUniqueId()
  // Beside the list on whichever side has room, else along its foot. A phone's list is a sheet across
  // the whole width, so it always goes at the foot there.
  const [detailSide, setDetailSide] = createSignal<'right' | 'left' | 'foot'>('right')
  createEffect(() => {
    props.popover.position()
    const rect = listRef?.getBoundingClientRect()
    const room = DETAIL_WIDTH + DETAIL_GAP * 2
    setDetailSide(
      !rect || isNarrow()
        ? 'foot'
        : window.innerWidth - rect.right >= room
          ? 'right'
          : rect.left >= room
            ? 'left'
            : 'foot',
    )
  })
  // The list sizes itself to its longest row. With a filter box, that row can be filtered out, so
  // hold the width it opened at rather than shrinking and growing on every keystroke.
  const [heldWidth, setHeldWidth] = createSignal<number>()
  // Opening on the current value is what the native control does, and it is what makes the arrow
  // keys mean "the next one" rather than "the second one". A filtered list skips this: typing is the
  // first thing you want to do there, so the box takes the caret from its own ref and the rows keep
  // the current value marked without holding focus.
  onMount(() =>
    queueMicrotask(() => {
      if (filterable()) {
        setHeldWidth(listRef?.offsetWidth)
        return
      }
      const rows = enabled()
      const chosen = rows.findIndex((row) => row.dataset.value === props.value())
      rows[chosen < 0 ? 0 : chosen]?.focus()
    }),
  )

  return (
    <Portal>
      <div
        ref={(el) => {
          listRef = el
          props.popover.setSurface(el)
          collection.attach(el)
        }}
        class="ui-popover ui-select-list"
        style={{
          ...props.popover.surfaceStyle(),
          ...(heldWidth() === undefined ? {} : { width: `${heldWidth()}px` }),
        }}
        // Moving onto the card doesn't leave the list, because the card is drawn inside it, so the
        // card keeps describing the row it was opened for.
        onPointerLeave={() => setHovered(undefined)}
        onFocusIn={(event) =>
          setFocused(
            event.target === filterRef
              ? null
              : (event.target as HTMLElement).closest<HTMLElement>('[role=option]')?.dataset.value,
          )
        }
        onKeyDown={(event) => {
          // From the filter box the rows are somewhere to go, not somewhere you already are: Enter
          // takes the top match and ArrowDown steps into the list. Every other key is typing, and
          // must reach the input rather than being read as navigation. The list's own arrows are the
          // `next` and `prev` intents, so they are not here.
          if (event.target !== filterRef) return
          const match = topMatch()
          if (event.key === 'Enter' && match) {
            event.preventDefault()
            props.onPick(match)
          } else if (event.key === 'ArrowDown' && enabled().length) {
            event.preventDefault()
            enabled()[0]?.focus()
          }
        }}
      >
        <Show when={filterable()}>
          <Input
            ref={(el) => {
              filterRef = el
              queueMicrotask(() => el.focus())
            }}
            kind="filter"
            placeholder="Filter…"
            label={props.ariaLabel ? `Filter ${props.ariaLabel}` : 'Filter the list'}
            value={query()}
            onInput={setQuery}
          />
        </Show>
        <div class="ui-select-options" role="listbox" aria-label={props.ariaLabel}>
          <For each={filtered()} fallback={<p class="ui-select-nomatch muted">No matches.</p>}>
            {(option, index) => (
              <>
                <Show when={option.group && (index() === 0 || filtered()[index() - 1]?.group !== option.group)}>
                  <div class="ui-select-group muted" role="presentation">
                    {option.group}
                  </div>
                </Show>
                <button
                  type="button"
                  class="ui-menu-item"
                  role="option"
                  data-value={option.value}
                  aria-selected={option.value === props.value()}
                  disabled={option.disabled}
                  aria-describedby={option.detail && active()?.value === option.value ? detailId : undefined}
                  onPointerEnter={() => setHovered(option.value)}
                  onClick={() => props.onPick(option)}
                >
                  <Show when={option.description} fallback={<span class="ui-menu-label">{option.label}</span>}>
                    {(description) => (
                      <span class="ui-menu-label ui-select-option-stack">
                        <span>{option.label}</span>
                        <span class="ui-select-option-description">{description()}</span>
                      </span>
                    )}
                  </Show>
                  <Show when={option.chips?.length}>
                    <span class="ui-select-chips">
                      <For each={option.chips}>{(chip) => <Badge size="xs">{chip}</Badge>}</For>
                    </span>
                  </Show>
                </button>
              </>
            )}
          </For>
        </div>
        <Show when={active()?.detail}>
          {(detail) => (
            <div
              id={detailId}
              class={detailSide() === 'foot' ? 'ui-select-detail' : 'ui-popover ui-select-detail'}
              data-side={detailSide()}
              style={
                detailSide() === 'foot'
                  ? undefined
                  : { width: `${DETAIL_WIDTH}px`, [detailSide()]: `calc(100% + ${DETAIL_GAP}px)` }
              }
            >
              {detail()}
            </div>
          )}
        </Show>
      </div>
    </Portal>
  )
}

/** A select whose list we draw ourselves.
 *
 *  The native <select> stays in the DOM, hidden, as the value store and the form participant: a
 *  Select inside a form still submits, and the platform still owns the value. Only the popup is
 *  ours, because the one the platform draws ignores every token in the stylesheet.
 *
 *  Options are data rather than `<option>` children. A plugin writing raw tags into a control is
 *  exactly what the closed kit is for. */
export type SelectProps = ControlOwn & {
  options: readonly SelectOption[]
  value?: string
  onChange?: (value: string) => void
}

export function Select(props: SelectProps) {
  let triggerRef: HTMLButtonElement | undefined
  const current = () => props.options.find((option) => option.value === props.value)
  const label = () => current()?.label ?? ''
  const field = claimField(props.id)

  const popover = createAnchoredPopover({
    anchor: () => triggerRef,
    minWidth: 'anchor',
    // A select near the bottom of a pane would otherwise open past the bottom of the window. Clamp
    // pulls the list back inside, over the trigger, which is what the platform's own popup does.
    clamp: true,
    disabled: () => !!props.disabled,
    onDismiss: () => triggerRef?.focus(),
  })

  const pick = (option: SelectOption) => {
    popover.close()
    if (option.disabled) return
    props.onChange?.(option.value)
  }

  return (
    <>
      {/* Hidden, and not reachable: the trigger beside it is what a person operates. It is here so a
          form still sees a control with a name and a value. */}
      <select
        class="ui-select-native"
        tabindex={-1}
        aria-hidden="true"
        name={props.name}
        disabled={props.disabled}
        value={props.value ?? ''}
        onChange={(event) => props.onChange?.(event.currentTarget.value)}
      >
        <For each={props.options}>
          {(option) => (
            <option value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          )}
        </For>
      </select>
      <DropdownTrigger
        select
        label={props.label}
        size={props.size}
        width={props.width ?? 'full'}
        invalid={props.invalid}
        id={field?.id ?? props.id}
        describedBy={field?.describedBy()}
        title={props.title}
        disabled={props.disabled}
        autofocus={props.autofocus}
        expanded={popover.open()}
        ref={(element) => {
          triggerRef = element
        }}
        onPress={() => popover.toggle()}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          popover.show()
        }}
      >
        {label()}
      </DropdownTrigger>
      <Show when={popover.open()}>
        {/* The list's filter box is not the control a caption names. */}
        <FieldProvider value={NO_FIELD}>
          <SelectList
            popover={popover}
            options={() => props.options}
            value={() => props.value}
            ariaLabel={props.label}
            onPick={pick}
          />
        </FieldProvider>
      </Show>
    </>
  )
}
