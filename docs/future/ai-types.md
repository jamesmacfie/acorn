# Chips and a detail card on Select options

Date: December 1, 2026. Status: built December 1, 2026. Not yet checked by eye in the app.

The build differs from this plan in three places:

- `detail` is a plain string. Nothing fills a heading or bullet points, so the object form waits
  until something does.
- Cost chips are worked out on the client, in the composer, with `modelCostChip` in
  `plugins/agents/src/shared/pricing.ts`. The client already loads the price catalog and the
  person's overrides, so `AgentConfigOption` gains no `chips` field and stored session metadata
  never holds a price band that goes stale when an override changes.
- Only the composer's model selects carry cost chips. The settings pages and the workflow editor
  pass `detail` but no chips.

The open question about Claude's aliases is answered: Claude sends `opus`, `sonnet`, and similar
values labelled "Opus 5.5". `modelCostChip` tries the value, then the label read as an id.

Use this page to add two things to every kit `Select`: short chips after an option's label, and a
detail card that sits beside the open list and follows the active row. The first users are the agent
composer's model, effort, and mode selects, where a model's description is hard to find today.

James has a rough HTML mockup at `~/.cache/acorn-mockups/select-affordances.html`. Section 4b is the
chosen design. It is outside the repository and only a sketch. Build with the kit's own tokens and
components, not its CSS.

## What it looks like

An open model select:

```
  Model  Opus 5.5 ⌄
 ┌──────────────────────────────────┐  ┌──────────────────────────────┐
 │   Haiku 5.5          (Fast) ($)  │  │ The most capable model.      │
 │   Sonnet 5.5     (Balanced) ($$) │  │ Slower and dearer, worth it  │
 │ ✓ Opus 5.5     (Smartest) ($$$)  │  │ for hard problems.           │
 └──────────────────────────────────┘  │                              │
                                       │ Great for                    │
                                       │ • Architecture calls         │
                                       │ • Gnarly debugging           │
                                       └──────────────────────────────┘
```

- Chips are a few words each, muted, drawn after the label and before the row's right edge.
- The card shows the detail of the row under the pointer or holding keyboard focus. When neither is
  on a row, it shows the selected option's detail. It is hidden when that option has no detail.
- The terminal draws chips only. It never draws the card.

## Starting point

`SelectOption` in `packages/client-core/src/kit/components/inputs/Select.tsx` has `value`, `label`,
`description`, `group`, `title`, and `disabled`. Options are data, not markup, so a plugin's remote
tree can pass them across a message port. Keep it that way. Both new fields must be plain data.

`title` draws as the styled hover tip through `data-tip` on the row. For more information, see
[Tooltips](../ui-design/tooltips.md). The tip opens only on hover, so keyboard users never see it.

Three callers pass `title`, and all three fill it from a harness's option description:

- `plugins/agents/src/client/composer/AgentComposer.tsx`, in `configSelects` and again in the bare
  select row further down.
- `plugins/workflows/src/client/editor/AgentNodeForm.tsx`.

Those descriptions come from `AgentConfigOption.values[].description` in
`plugins/agents/src/contract/wire.ts`. `normalizeAcpConfig` in `acpNormalizer.ts` fills it from ACP's
option description, and `codexConfiguration.ts` builds Codex's model option.

The terminal's `Select` is in `apps/tui/src/kit/asking/choices.tsx`. It draws each option as an
`Option` line inside a `Menu`, and it ignores `description` and `title`.

## Change the type

```ts
export type SelectOption = {
  value: string
  label: string
  description?: string
  group?: string
  disabled?: boolean
  /** A few words each, drawn after the label. Keep each one to a word or two. */
  chips?: readonly string[]
  /** Drawn in a card beside the open list while this row is active. Takes over from `title`. */
  detail?: { text: string; heading?: string; points?: readonly string[] }
}
```

Remove `title`. A Select row has no other use for a hover tip once the card exists, and two places
for the same text invite drift. `SegmentedControl` has its own `title` on its own option type. Leave
that one alone.

## Draw it in the DOM Select

Chips:

- Draw them in the row's button after the label stack, as small muted pills. Reuse an existing kit
  look for the pill, such as `Badge`'s, rather than adding a new one.
- Chips count toward the list's width, which `primitives.css` caps at `min(92vw, 360px)`. Check that
  three chips and a long label still fit, and that the label ellipsizes before a chip wraps.
- Leave chips out of the filter match. Typing "fast" to find a model is a nice idea, but it's a
  separate decision.

The card:

- Draw it as a second surface anchored to the list, not to the trigger, on whichever side has room.
  Use `createAnchoredPopover` from `kit/lib/controls/anchor`, as the list does. Don't build it on the
  tooltip system. The card has to follow keyboard focus and stay open while the pointer moves between
  rows.
- Track the active row in `SelectList`: the hovered row, else the focused row, else the selected
  option. When the filter box has focus, the active row is `topMatch()`, because Enter takes it.
- When there is no room beside the list, draw the same content at the foot of the list instead. This
  covers narrow panes and the phone, where a select opens as a sheet along the bottom edge. For more
  information, see [Overlays](../ui-design/overlays.md).
- Give the card an `id` and point the active option's `aria-describedby` at it, so a screen reader
  reads the detail with the option.
- Close it with the list. It never takes focus.

## Draw chips in the terminal

In `apps/tui/src/kit/asking/choices.tsx`, draw chips after the label on the same line, muted, in
brackets: `Opus 5.5 (Smartest) ($$$)`. Drop chips before the label when the line is too narrow.

Ignore `detail` in the terminal. Then record the loss where the kit says what each host draws:

- In `packages/client-core/src/kit/tokens/support.ts`, change `Select` to
  `{ dom: 'full', tui: 'reduced', loss: "an option's detail card isn't drawn" }`.
- Use the same sentence at the end of `Select`'s row in
  [Every node at 80 by 24](../ui-design/every-node.md).

## Fill it for agent options

Add `chips?: string[]` to the values of `AgentConfigOption` in `plugins/agents/src/contract/wire.ts`,
and fill it on the server. The server already has the price catalog and the person's price
overrides, through `agentModelPrice` in `plugins/agents/src/shared/pricing.ts` and
`server/pricingStore.ts`. The client has neither.

- Model options get a cost chip: `$`, `$$`, or `$$$`, by output price per million tokens. Start with
  under $5, under $20, and $20 or more, and adjust once you've seen the real list.
- Skip the cost chip when a model doesn't match the catalog. A wrong price is worse than none.
- Effort and mode options get no chips to start with.

Then in the three callers, map `description` to `detail: { text: description }` in place of `title`,
and pass `chips` through.

The mockup's "Smartest" and "Great for" bullets are hand-written. Harnesses don't send anything like
them. Leave them out unless we decide to keep our own copy per model, which would go stale with every
release.

## Update the docs and specimen

- [Tooltips](../ui-design/tooltips.md) lists "a `Select` option" among the nodes whose `title` draws
  as the styled tip. Remove it.
- `apps/site/specimens/components/select.tsx` shows a plain select. Add chips and a detail to one
  option so the site shows both.

## Test it

- `Select`: chips render in the row, the card shows the hovered row's detail, follows arrow keys, falls
  back to the selected option when the pointer leaves, and moves to the foot of the list when there's
  no room beside it.
- Terminal `Select`: chips render after the label.
- Agents: a model id that matches the catalog gets a cost chip, an unknown one gets none, and a price
  override changes the tier.

## Open questions

- Claude's ACP model values may be aliases such as `opus` or `default`, not full model IDs. Check what
  the harnesses actually send before relying on catalog matches. An alias may need its own mapping.
- `Picker` rows (`PickerItem` in `Picker.tsx`) would suit chips too. Do that as a follow-up once the
  Select version has been used for a while.

## Out of scope

- The labelled meter bars from the original screenshot. We have no honest source for a model's
  "intelligence", and a cost bar repeats the cost chip.
- Any change to `SegmentedControl` or `Menu` items.
