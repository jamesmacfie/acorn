---
title: Usage and cost
description: How much of each plan your agents have used, and what a session would cost at API prices.
sources:
  - docs/managed-agents/providers.md
  - docs/managed-agents/accounts.md
  - plugins/agents/src/client/sessions/sessionHeaderContext.ts
  - plugins/agents/src/client/usage/AgentUsageIndicator.tsx
checked: '257c17b7e'
---

This page covers agent spend: how much of your Claude Code or Codex plan is left, and what a cost
plugin gets to estimate what a session would cost at API prices. Read it to know what each number
measures and where it can be wrong.

## Plan usage

**Agent utilization**, in the Agent pane's header, shows one figure per harness, such as
`Claude Code 3%`. A dot beside each says whether you're on track, and a small pie shows how much of the
current window is left before it resets.

Click it to open **Plan usage**. Each of the harness's quotas, such as its session window and its
weekly limit, has a sentence and a bar. A small triangle on the bar marks where steady use would have
put you by now, because 20% left is fine an hour into a week and alarming an hour into a five-hour
window. The refresh button beside a harness reads its usage again.

acorn reads plan usage from each CLI, with its own login. The Node checks every 15 minutes while a
window is showing, and less often while your Mac is very busy. The numbers are the same on every
device paired with it. A harness that reports no usage has no section.

With [accounts](/docs/agents/harnesses-and-defaults/#logins-and-accounts), each account is a tab in the
panel. The header shows the open session's account, or the default account for a harness with no
session open.

When a session runs out of plan usage, acorn can wait for the reset and carry on
([Steering, queues, and follow-ups](/docs/agents/steering-queues-and-follow-ups/#plan-usage-limits)).

## Session cost

acorn doesn't draw a session's cost itself. The Agent pane hands each turn's tokens, the model's price,
and the finished turns of every session the session spawned to whatever plugin fills the space beside
the session title. A cost plugin, such as the Cost explorer, turns those into a badge.

The estimate is what the same tokens would cost on the provider's API. It isn't your bill: plan usage,
credits, and negotiated prices can differ.

### Prices

The prices come from **Settings** > **Agents** > **Limits and cost**, which lists Claude and Codex
models with their input, output, cache write, and cache read prices per million tokens. Change a
built-in price there, or add an exact model under **Other models**. Prices are kept on the Node.

## In the terminal

The terminal client draws **Agent utilization** and the **Plan usage** panel in its Agent pane. Edit
prices on **Limits and cost**, which the terminal client draws too.

## Limits

- The estimate leaves out tool fees, and premiums for long context, service tier, or region. A spawned
  session's turn counts once it finishes.
- One price covers a whole turn, so switching models within a turn isn't priced separately.
- A Codex fork starts with its source's token count, so adding a fork's cost to its source's counts
  the source's tokens twice.
- acorn doesn't move a session to another account when one runs out.
