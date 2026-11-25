# Cost lines

The agents plugin splits each finished turn's model requests into cost lines: what share of the bill
went to the session's startup, your prompt, Acorn's context, each tool, and the model's output, per
thread and model. This page covers the rows, the split, where each harness's requests come from, and
when lines are written. Read it before you change a rule or read the table.

The rules are the pure function `computeCostLines` in
`plugins/agents/src/server/sessions/costLines.ts`. `writeSessionCostLines` and `backfillCostLines` in
`plugins/agents/src/server/sessions/costLinesWriter.ts` read a session's requests and store its lines.
The tables are declared in `plugins/agents/src/server/sessions/costLinesSchema.ts`, apart from `schema.ts` so
they stay out of the Node service's boot graph.

## The table

`agent_cost_lines` has one row per turn, thread, model, piece, and tool, keyed by `(turn_id, line)`,
and indexed by session, by `(task_id, completed_at)`, and by `completed_at`:

| Column | Holds |
| --- | --- |
| `turn_id`, `session_id`, `task_id`, `project_id`, `provider` | Identity, copied from the turn's facts |
| `completed_at` | The turn's finish, so a day's lines are the day's turns |
| `thread`, `parent_thread`, `role` | `main` for the session's own thread, else the subagent's ID, which is `AgentSubagent.id`. A subagent names the thread that started it and its kind, such as `Explore` |
| `model` | The model the requests ran on |
| `piece`, `tool` | What the share paid for, and the tool for a `tool` piece |
| `requests` | The requests that billed this line any tokens |
| `calls` | The tool calls the line covers: the calls the turn's replies made to its tool. 0 for every piece but `tool` |
| `input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens` | The tokens. Input counts cache reads and writes, as in `agent_turn_facts` |

A row holds tokens and names only: no prompt text, tool input or output, or path. A reader prices the
tokens with your pricing preferences when it reads, the way turn facts are priced.

`agent_cost_line_sessions` holds one row per session the writer has read: `COST_LINES_VERSION` and
the finish of the last turn its lines cover. The backfill uses it to skip sessions it has done,
including ones whose transcript is gone.

## The pieces

| Piece | What it is |
| --- | --- |
| `startup` | The system prompt and tool list, and a subagent's prompt from its parent |
| `you` | The text you sent |
| `acorn-context` | The `<acorn-context>` blocks Acorn adds to a prompt, such as notes and memory |
| `tool` | A tool's call and its result, re-sent on every later request. `tool` names it |
| `output` | A reply with no tool call |
| `compaction` | The summary a compaction leaves |
| `other` | Hook output, reminders, and images |

## The split

Each request's bill has four parts: uncached input, cache writes, cache reads, and output. The rules
keep a ledger of each thread's context, in order: what it carried from earlier requests, then what
was added since its last one. The ledger is scaled to the request's measured context size, the sum of
its three input parts. Then:

- Cache reads pay for the front of the context, cache writes for the next stretch, and uncached input
  for the tail. In the usual case reads land on carried pieces and writes on new ones. When the cache
  missed, the rewrite lands on the carried pieces it rewrote.
- Output goes to the reply's tool calls, shared by the size of each call's input, or to `output` when
  the reply made none. The reply comes back as context on the next request, under the same piece.
- A tool result's size is the jump in context since the last request, minus the earlier reply and the
  other new items. With no jump to read, it's the result's characters divided by four. Other items are
  their characters divided by four.
- On a thread's first request, whatever the items don't explain is `startup`.
- After a compaction, only `startup` carries over.

`shareTokens` hands out whole tokens by largest remainder, so each request's lines add up to its
tokens exactly, and so to its bill at any price. `costLines.test.ts` checks that over random sessions.

A request goes to the first finished turn that ended at or after it. A background subagent that
finishes between turns lands with the next turn. A request before the session's first turn started,
such as one from before an import, gets no turn.

## Where requests come from

**Claude.** Claude over ACP reports a running cost and no tokens, so `readClaudeTranscript` in
`plugins/agents/src/server/sessions/claudeTranscript.ts` reads Claude Code's own transcript. It looks
for `<config dir>/projects/*/<providerSessionRef>.jsonl`, where the config folder is the session's
account folder, or `defaultClaudeHome()` for the default login. Each subagent sits beside it in
`<providerSessionRef>/subagents/agent-*.jsonl`, and its `.meta.json` names the `toolUseId` that
started it. That ID is the subagent's thread.

A response spans one record per content block, each carrying the response's usage, so records join on
message ID and request ID, as `deduplicateClaudeUsage` does. The reader skips the `api-request`
records, which hold whole prompts. It measures text and drops it.

**Codex.** Codex reports running token totals, so `codexCostRequests` in
`plugins/agents/src/server/sessions/codexCostRequests.ts` reads them from the ledger. Each usage report
is one request: the difference from the report before it, by `usageDeltas`, the rule turn facts use.
A report's calls are the tool calls that started since the thread's previous report, and their results
enter the next request. A child thread reports its totals on its subagent's roster row, so each child
is a thread of its own, named by its subagent ID. SQLite returns only sizes and names, and only a user
message's text reaches JavaScript, to measure its Acorn context. The retention pass removes a session's
ledger, so a Codex session's lines can be written only while its history remains.

## When lines are written

`TurnFactsWriter` writes a turn's facts, then reads its session and writes its cost lines, outside
the facts transaction, and then publishes `plugin:agents:turn-facts`. So the frame still says the
rows exist. The writer reads the whole session each time, because each turn's split depends on the
context the earlier turns left, and replaces the lines of each turn the read gave requests to. A rerun
gives the same rows. A turn with no requests keeps what it had, so a transcript Claude has deleted
takes nothing away. A failed write is logged and left to the backfill.

### The backfill

After the turn facts backfill, `backfillCostLines` writes sessions with no row in
`agent_cost_line_sessions`, a row an older `COST_LINES_VERSION` wrote, or a turn newer than the one
the row covers. It goes newest first, a session at a time, with a yield between, and stops when the
plugin does. To change a rule, raise `COST_LINES_VERSION`.

## Data sources

**Agent cost lines** (`cost-lines`) has one record per row, keyed `<turn ID>:<line>`, without `line`.
It adds `costUsd`: the tokens at the model's API price from your pricing preferences, by
`agentUsageCost` in `plugins/agents/src/shared/pricing.ts`, or null for a model the table doesn't know.
`turnId`, `sessionId`, `taskId`, and `projectId` take `eq` in SQL, and `completedAt` is the time field.
A session's lines fit one read. A workspace's month may not, so read the next source for that.

**Agent daily cost** (`daily-cost`) sums the lines in SQLite by project, the Node's local day,
provider, model, piece, and tool. The day is the turn's finish in the Node's own time zone, so a month
ends where the Node's clock says, not at UTC midnight. A record has `day` as `YYYY-MM-DD`, `dayStart`
for charts by day, `lastCompletedAt` as the time field, `turns`, `requests`, the token sums, and
`costUsd` priced at `dayStart`. `projectId` takes `eq`. Its starters are spend by piece this month and
the most costly tools this month.

Both read through the scope's tasks, as the [agents data sources](./turn-facts/data-sources.md) do,
and both report coverage as incomplete, because Claude's lines need a transcript Claude Code may have
deleted.

## What removes them

Deleting a session removes its lines and its row in `agent_cost_line_sessions`
(`AgentStore.deleteSession`). The retention pass keeps them, as it keeps turn facts.

## Limits

- Claude Code deletes transcripts after 30 days by default, so the backfill finds lines only for
  recent sessions.
- A Claude session is read from its current `providerSessionRef`. Turns that ran under an earlier
  reference get no lines.
- Prices come from the price table, which has no one-hour cache-write, long-context, or fast-mode
  price.
- Each write parses the session's whole transcript, or reads its whole ledger, on the Node's main
  thread.
- Codex's compaction isn't marked in the ledger, so a Codex thread carries every piece across it.
  The scaling to the measured context shrinks them instead.
- A Codex usage report with no turn of its own, such as one from a steered turn, goes to the next
  finished turn by time. Turn facts count only a turn's own reports, so that turn's lines can hold more
  tokens than its facts.

## Measurements

On November 26, 2026, on a copy of a 4.9 GB `agents.sqlite`, the backfill wrote 47,039 lines for
1,682 sessions. 3,305 Claude turns had lines and a reported cost. Priced at the default table, 1,295
came within 5 cents of their reported cost and 2,474 within 25 cents. The total was $4,992 against
$5,260 reported. The gap follows the model: Opus 5.5 turns reported about 1.15 times the table's
price on every day, and Fable 5.2 and Sonnet 5.5 turns about half of it. So the price table, not the
split, accounts for most of it.

## Why

The rows keep tokens rather than dollars for the reason turn facts do: a price change reaches old
lines without a rewrite. The split charges a tool for its result on every later request because that
is where a tool's cost goes. In one Opus 5.5 session, cache reads were about half the bill.
