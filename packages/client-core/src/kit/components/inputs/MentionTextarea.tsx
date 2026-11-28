import { children, createEffect, createMemo, createSignal, For, Index, Show, type JSX } from 'solid-js'
import {
  activeMention,
  completeMention,
  mentionList,
  scrollDeltaFor,
  type ActiveMention,
} from '../../lib/controls/mentions'
import { Alert } from '../content/Alert'
import { Textarea } from './Textarea'
import PickerRow from './PickerRow'
import type { Tone } from '../../tokens/tokens'

// A textarea that completes what is typed after a sigil, and colours what it has completed.
//
// One node for the diff viewer's `@login` box, github's comment composer, and the agents composer's
// `@file` / `/command` / `$skill` draft, with the stylesheet the textarea and its coloured mirror need
// in order to agree on where a glyph sits (docs/ui-design/closed-kit.md § The closed kit).
//
// What crosses is data: sources say what may be completed after which sigil, and `segments` says
// which runs of the text are already a mention and what tone to draw them in. Neither is a DOM
// concern, so a terminal host draws the same field from the same props.

/** One row of the list. `value` is the text that replaces the mention under the caret. `continue`
 *  writes it with no space after and keeps the list open, for a first step such as `#agent:`. */
export type MentionSuggestion = { value: string; label: string; detail?: string; continue?: boolean }

/** A source's answer when it is more than a list: still fetching for this query, or empty for a
 *  reason of its own. */
type MentionAnswer = {
  suggestions: readonly MentionSuggestion[]
  loading?: boolean
  emptyText?: string
}

/** What may be completed after one sigil. */
export type MentionSource = {
  sigil: string
  /** The list's accessible name: "Worktree files", "Provider commands". */
  label: string
  emptyText: string
  /** Still being fetched. Only a source that reaches a route ever sets it, and a source that arrived
   *  with the session must not be held behind one that has not (the file walk is the slow one). */
  loading?: boolean
  /** Why there is nothing to offer, when the reason is worth saying out loud. */
  error?: string
  /** `null` when the text after the sigil is not a mention after all, such as `#123`: the list stays
   *  closed instead of saying nothing matched. */
  suggest: (query: string) => readonly MentionSuggestion[] | MentionAnswer | null
  /** A suggestion was written into the text. */
  onChoose?: (suggestion: MentionSuggestion) => void
}

/** A run of the draft, as the mirror draws it. A segment with no `tone` is prose. */
export type MentionSegment = {
  text: string
  tone?: Tone
  /** The long form of what this token names, on hover. */
  tip?: string
  /** Where a click on this run puts the caret. The mirror sits over the field, so without it a
   *  coloured span would swallow the click meant to land in the middle of a sentence. */
  caret?: number
}

export type MentionTextareaProps = {
  value: string
  onInput: (value: string) => void
  /** Completions after `@`, as bare names. The short form of `sources`, for a field that offers one
   *  list of logins and nothing else. */
  mentions?: readonly string[]
  sources?: readonly MentionSource[]
  /** The coloured copy drawn behind the text. `null` draws none, which is what a draft too long to
   *  tokenise wants: the field paints its own text again. */
  segments?: (value: string) => readonly MentionSegment[] | null
  placeholder?: string
  disabled?: boolean
  label?: string
  rows?: number
  /** Enter without a modifier. Absent leaves Enter as a newline. */
  onSubmit?: () => void
  /** Escape, when the list is closed. Absent leaves Escape to whatever is outside the field. */
  onCancel?: () => void
  /** Toggle this field's expanded size with the host's maximize chord. */
  onToggleExpand?: () => void
  /** Files pasted or dropped onto the field. Return the work so a paste can restore focus after an
   *  asynchronous upload redraws its caller. */
  onFiles?: (files: File[]) => void | Promise<void>
  onKeyDown?: (event: KeyboardEvent) => void
  /** The field took focus: the agents composer starts reading its `@` list here. */
  onFocus?: () => void
  /** The field lost focus: the agents composer writes its draft here. */
  onBlur?: () => void
  /** Drawn inside the field's box, in its top-right corner: the agents composer's expand toggle. */
  overlay?: JSX.Element
  /** Draws the box's border in the danger colour, for a field whose sends carry a risk the caller
   *  explains in the overlay. */
  tone?: Extract<Tone, 'danger'>
  ref?: HTMLTextAreaElement | ((element: HTMLTextAreaElement) => void)
}

export default function MentionTextarea(props: MentionTextareaProps) {
  const sources = createMemo<readonly MentionSource[]>(
    () =>
      props.sources ??
      (props.mentions
        ? [
            {
              sigil: '@',
              label: 'Mentions',
              emptyText: 'No matching names.',
              suggest: (query: string) =>
                (props.mentions ?? [])
                  .filter((name) => name.toLowerCase().includes(query.toLowerCase()))
                  .slice(0, 8)
                  .map((name) => ({ value: `@${name}`, label: name })),
            },
          ]
        : []),
  )
  const sigils = createMemo(() => sources().map((source) => source.sigil))

  const [mention, setMention] = createSignal<ActiveMention | null>(null)
  const [focused, setFocused] = createSignal(false)
  const [dismissed, setDismissed] = createSignal(false)
  const [selected, setSelected] = createSignal(0)

  const source = () => sources().find((candidate) => candidate.sigil === mention()?.sigil)
  const answer = createMemo(() => mentionList(source(), mention()?.query))
  const suggestions = () => answer()?.suggestions ?? []
  const open = () => focused() && !dismissed() && answer() != null

  let field: HTMLTextAreaElement | undefined
  let mirror: HTMLPreElement | undefined
  const segments = createMemo(() => props.segments?.(props.value) ?? null)
  // After an edit in the middle of a draft, WebKit lays the field out again from the edited line
  // down. A word that fits on the line above after a typo is deleted stays where it was, the mirror
  // moves it up, and the caret then sits a word away from the text. Each edit flips the field
  // between two wrap modes that break lines the same way, which makes WebKit lay it out in full.
  const [rewrap, setRewrap] = createSignal(false)

  const putCaret = (at: number) => {
    field?.focus()
    field?.setSelectionRange(at, at)
  }
  const update = (value: string, cursor: number | null) => {
    setDismissed(false)
    setMention(cursor == null ? null : activeMention(value, cursor, sigils()))
    setSelected(0)
  }
  /** Re-read the caret from the field itself. The kit hands a caller the text, not the event, so
   *  where the caret is comes from the element this component already holds. */
  const sync = () => update(field?.value ?? '', field?.selectionStart ?? null)

  const choose = (suggestion: MentionSuggestion) => {
    const active = mention()
    if (!active) return
    const completed = completeMention(props.value, active, suggestion.value, suggestion.continue)
    source()?.onChoose?.(suggestion)
    props.onInput(completed.text)
    // A first step leaves the caret in the mention, so the list reopens on what follows it.
    if (suggestion.continue) update(completed.text, completed.cursor)
    else setMention(null)
    setDismissed(false)
    queueMicrotask(() => putCaret(completed.cursor))
  }

  createEffect(() => {
    const count = suggestions().length
    if (selected() >= count) setSelected(Math.max(0, count - 1))
  })

  // Arrow keys can walk past the bottom of a list that scrolls, and a highlight nobody can see reads
  // as no highlight at all: the next Enter then takes something the list is not showing.
  let list: HTMLUListElement | undefined
  createEffect(() => {
    // Both, not just the cursor: a fresh query rebuilds the rows under a cursor that may not have
    // moved, and the list would keep the scroll position the last query left it at.
    const [index] = [selected(), suggestions()]
    const row = list?.children[index]
    if (!list || !(row instanceof HTMLElement)) return
    list.scrollTop += scrollDeltaFor(list.getBoundingClientRect(), row.getBoundingClientRect())
  })

  // Read once, for the reason on RowParts (../layout/Row.tsx).
  const overlay = children(() => props.overlay)

  return (
    <div
      class="ui-mentionfield"
      data-mirrored={segments() ? '' : undefined}
      data-rewrap={rewrap() ? '' : undefined}
      data-tone={props.tone}
    >
      <Show when={overlay()}>
        <div class="ui-mentionfield-overlay">{overlay()}</div>
      </Show>
      <Show when={segments()}>
        {(runs) => (
          // Hidden from the accessibility tree: the textarea already carries this text, and a screen
          // reader meeting it twice would read the draft twice.
          <pre ref={mirror} class="ui-mentionfield-mirror" aria-hidden="true">
            <Index each={runs()}>
              {(run) => (
                <Show when={run().tone} fallback={run().text}>
                  {(tone) => (
                    <span
                      class="ui-mentionfield-token"
                      data-tone={tone()}
                      data-tip={run().tip}
                      onMouseDown={(event) => {
                        if (run().caret == null) return
                        event.preventDefault()
                        putCaret(run().caret!)
                      }}
                    >
                      {run().text}
                    </span>
                  )}
                </Show>
              )}
            </Index>
          </pre>
        )}
      </Show>
      <Textarea
        onToggleExpand={props.onToggleExpand}
        ref={(element) => {
          field = element
          ;(props.ref as ((element: HTMLTextAreaElement) => void) | undefined)?.(element)
        }}
        value={props.value}
        disabled={props.disabled}
        label={props.label}
        placeholder={props.placeholder}
        rows={props.rows ?? 3}
        onScroll={() => {
          if (!mirror || !field) return
          mirror.scrollTop = field.scrollTop
          mirror.scrollLeft = field.scrollLeft
        }}
        onFocus={() => {
          setFocused(true)
          sync()
          props.onFocus?.()
        }}
        onBlur={() => {
          setFocused(false)
          props.onBlur?.()
        }}
        onPress={sync}
        onInput={(value) => {
          props.onInput(value)
          // Without a mirror there is nothing for the field to disagree with.
          if (segments()) setRewrap((flipped) => !flipped)
          update(value, field?.selectionStart ?? value.length)
        }}
        onPaste={(event) => {
          const pasted = [...(event.clipboardData?.files ?? [])]
          if (!pasted.length || !props.onFiles) return
          event.preventDefault()
          const pastedField = field
          const adding = props.onFiles(pasted)
          // A paste belongs to this field. Starting the upload can redraw synchronously, and finishing
          // it can move the surrounding composer after an await. Cover both boundaries. The late pass
          // only takes focus back from the document body, so it does not pull the reader away from a
          // control they deliberately focused while the upload was running.
          queueMicrotask(() => pastedField?.focus())
          if (adding) {
            const restore = () => {
              if (pastedField?.isConnected && document.activeElement === document.body) pastedField.focus()
            }
            void adding.then(restore, restore)
          }
        }}
        onDragOver={(event) => {
          if (props.onFiles && event.dataTransfer?.types.includes('Files')) event.preventDefault()
        }}
        onDrop={(event) => {
          const dropped = [...(event.dataTransfer?.files ?? [])]
          if (!dropped.length || !props.onFiles) return
          event.preventDefault()
          props.onFiles(dropped)
        }}
        // A key that types has already moved the list through `onInput`. Only the keys that move the
        // caret without typing need a second look.
        onKeyUp={(event) => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) sync()
        }}
        onKeyDown={(event) => {
          if (event.isComposing) return
          props.onKeyDown?.(event)
          if (event.defaultPrevented) return
          if (open()) {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setSelected((current) => Math.min(current + 1, Math.max(0, suggestions().length - 1)))
              return
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              setSelected((current) => Math.max(0, current - 1))
              return
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && suggestions()[selected()]) {
              event.preventDefault()
              choose(suggestions()[selected()]!)
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              setDismissed(true)
              return
            }
          }
          // One key, innermost thing first: the list above closes before Escape reaches whatever the
          // caller does with it. With no `onCancel` it stays unclaimed, and because the overlay
          // listener stands down on `defaultPrevented` (`createDismissable`), an un-prevented Escape
          // still closes a modal the field happens to be sitting inside.
          if (event.key === 'Escape' && props.onCancel) {
            event.preventDefault()
            props.onCancel()
            return
          }
          if (event.key === 'Enter' && !event.shiftKey && props.onSubmit) {
            event.preventDefault()
            props.onSubmit()
          }
        }}
      />
      <Show when={open()}>
        {/* Only a source that fetches waits. A list that arrived with the session must not be held
            behind one that has not, or told that somebody else's fetch failed. */}
        <div class="ui-mentionfield-list" role="listbox" aria-label={source()?.label}>
          <Show when={!answer()?.loading} fallback={<p class="repo-picker-empty">Loading…</p>}>
            <Show when={!answer()?.error} fallback={<Alert>{answer()?.error}</Alert>}>
              <Show when={suggestions().length} fallback={<p class="repo-picker-empty">{answer()?.emptyText}</p>}>
                <ul ref={list} class="repo-picker-list">
                  <For each={suggestions()}>
                    {(suggestion, index) => (
                      <PickerRow
                        label={suggestion.label}
                        description={suggestion.detail}
                        active={index() === selected()}
                        role="option"
                        onHover={() => setSelected(index())}
                        onMouseDown={(event) => event.preventDefault()}
                        onSelect={() => choose(suggestion)}
                      />
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  )
}
