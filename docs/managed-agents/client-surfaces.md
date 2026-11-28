# Client surfaces

This page covers the client side of managed agents: how reads and drafts belong to a Node and session,
the Agent pane and Agent Center, and when a session leaves the live list. The client code is in
`plugins/agents/src/client/`.

## Client surfaces

These pages cover the rest of the client:

- [The transcript](./transcript.md) covers the timeline window, tool cards, request cards, and
  subagent views.
- [The composer](./composer.md) covers the message field, mentions, and composer slots. Its `/` and
  `$` choices are the harness's own, plugin skills included once the harness loaded them natively.
- [The transcript store](./transcript-store.md) covers how the client holds and reads a session's
  events.
- [Transcript search](./transcript-search.md) covers the full-text index.

## Reads and drafts

A session read captures its Node and the store generation before it dispatches, and continuation pages
use that Node. A switch, clear, or deletion rejects a departed read before it publishes rows, indexes
events, or starts another page. Holds and cleanup belong to their generation, so an outgoing surface
can't release an incoming one's hold. Agent Center and session launches use the same check.

Unsent text, attachment IDs, and context belong to a Node and session. Both composers share hydration
and send guards. A successful send clears text only if its edit revision matches, and removes the
exact attachment and context objects it sent. Switching Nodes keeps unsent work in memory and in local
storage. Deleting a session removes its draft. Empty drafts release their memory when their last
surface leaves, and dirty drafts aren't evicted. A storage failure keeps the draft in memory.

The local record key is `acorn.agent-payload.` and the JSON pair of Node ID and session ID, with
`.text`, `.attachmentIds`, and `.contexts` suffixes, so a keystroke writes only the text.

Attachment and artifact cards share a cache entry keyed by Node, media kind, and ID: metadata, bytes,
and one data URL. Downloads reuse the held bytes. Idle entries keep at most 16 MiB, and entries on
screen can exceed that. The raster allowlist and the 8 MiB inline preview limit
(`MAX_INLINE_IMAGE_BYTES`) apply.

The client claims the `agent` WebSocket channel when its first frame subscriber attaches and releases
it when the last leaves. Plugin activation holds one subscription for attention. A lazy surface, such
as an inline diff card, doesn't register a channel.

## The Agent pane

The Agent pane is a `list-detail` layout ([layouts](../panes/layout.md)). The list column is the task's
roster of managed sessions, delegated children, and provider-native subagents, with a header region so
the count stays put. The detail column is the open session: a header, the transcript, and the
composer. Every surface is a tree of kit nodes with no stylesheet, so the same source draws in the
shell and through the remote root ([the closed kit](../ui-design/closed-kit.md)).

`plugins/agents/src/shared/paneIdentity.ts` owns the pane ID used by registration, navigation, and the
agents sources' records.
`sessions/managedSelection.ts` owns task and session selection, subagent selection, one-shot focus,
and the per-session **Chats only** choice for the app lifetime. Pane registration reads those
choices through the pane model; it does not own a second selection store.

Other plugins draw in the pane only where Agents opened a place. In the transcript, those are tool
cards, the bodies of sent attachments and artifacts ([transcript media
viewers](./attachments.md#transcript-media-viewers)), closed code fences ([Markdown
fences](../plugins/markdown-fences.md)), link previews, and rows on message, turn, and selection menus
([message and turn menus](./transcript.md#message-and-turn-menus)). Around it, they're the session
header, the composer's action bar, and request cards. Each keeps the card's own controls outside the
contributor's tree.

The header waits only for the module and the session list. The harness list is the shared
`['agents', 'providers']` query, so a second task reads it from memory. Until it answers, the **New**
menu and empty state say they're checking which agents this Node can run.

The conversation is keyed by session ID. A different ID disposes the previous transcript, snapshot
subscription, and view controls. Drafts and reading places live in session-keyed stores. Navigating to
an editable session focuses its message field without scrolling. Streamed events don't move focus.

After the title, the header hosts the `agents:session-header` remote `stack` point. Its props are a
projection: task and session IDs, provider ID, per-turn usage and prices, and token and cost
accounting modes, plus the finished turns of every session spawned under this one. acorn ships no
filler, so a cost badge comes from a plugin such as the Cost explorer. The pane sends a new payload only when usage changed, because every payload crosses to the
plugin's worker ([remote trees](../plugins/remote-points.md#remote-points)).

The pane shows the transcript, composer, queue, context, requests, artifacts, and roster. The first
three are one component, `AgentConversation`, addressed by session ID. The Workflows run pane draws the
same one through the `agents.conversation` client capability, so a session can be on screen twice.
What two composers must agree on lives in a map keyed by Node and session
(`plugins/agents/src/client/composer/composerState.ts`).

Roster rows show the live model and reasoning effort from `configOptions`. A subagent inherits that
summary unless the provider named another model. Starting an interactive session selects the durable
row at once and shows **Connecting…** above an editable composer. **Send** waits until the handshake,
metadata, and saved defaults settle. Workflow creation returns when ready.

Managed sessions, workflow runs, inline chats, and side questions each have an order button: running first, name,
newest first (the default), or latest activity. The choice is saved per task and group in the
`agents.session-order` state slice (`sessionOrder.ts`). Latest activity reads `lastEventAt`, which the
Node leaves out of the row-change check, so the order re-sorts when a turn starts or ends.

The task sidebar keeps a **Needs you** list. Picking a row opens that session and brings its request
card into view.

### Side questions

**Ask a side question** in the session menu and the palette, and **btw** on the desktop header bar,
start a side session from the open one ([side questions](./sessions.md#side-questions)). It's offered
while a turn runs, but not on an archived task, because it starts a harness. The pane asks for the
harness's read-only permission mode when the harness advertises one, using the same pick as inline
chats (`plugins/agents/src/client/readOnlyPermission.ts`). It reads the open session's live
`configOptions` first, because the provider's list is often empty before a session starts. A harness
without one, Claude Code among them, gets no options, and the Node puts an instruction not to change
files at the top of the copied history instead ([side questions](./sessions.md#side-questions)).

On the desktop, the side session opens in a split inside the detail region, with its own header, its
title, and a close button. It uses the kit's `ListDetail`, so the divider drags and the width is kept
under `agents.side-question`. Both columns are `DetailColumn inset`, which pads them the way the
detail region pads a lone conversation. The side session takes the first, narrower column and has the caret.
The open session keeps the rest of the width and goes on streaming. Each column is an
`AgentConversation` addressed by its own session ID, so the two don't share a draft. The draft of the
side session holds the **History copied from** context.

`managedSelection.ts` holds which side session is open beside each session for the app lifetime.
Nothing is saved, so a relaunch shows the conversation alone. Closing the split hides it and leaves
the side session running. Archiving the side session closes the split too.

The task sidebar lists side sessions in a **Side questions** fold under **Inline chats**, drawn only
when the task has one. A row's second line names the session the question was asked from, or reads
**Side question** once that session is gone. Picking a row opens the side session on its own, not the
split, which belongs to the source session's view.

A phone and the terminal client have no room for two conversations, so there the side session opens
in place, as if picked from the sidebar. The terminal leaves **btw** off its bar, where one more button
wraps the bar onto a second line.

## Agent Center

Agent Center gathers sessions, search, provider health, attention, transcript import, and launch. Its
header shows the active, attention, and session counts. Provider health shows compact cards with a
name and status dot. Its archived filter offers **Restore** for a session archived on its own.

A provider draws as its own mark wherever it's named: onboarding cards, the **New** picker, Settings,
and Agent Center. The mark comes from the descriptor's `glyph`. The built-ins are `brand:agents/claude`
and `brand:agents/codex`, drawn by `ProviderGlyph.tsx` with the color mixed toward the theme's
foreground, because a brand color is authored against white.

## Retired and archived sessions

A session lives as long as its task. Sessions under a task that's archived, cancelled, or deleted with
its project are retired. They leave every live list, including Agent Center, the Fleet stat, the
attention inbox, and the `sessions` dashboard source, and show in the archived list. Retirement is
worked out when the list is read, because deleting a project removes its tasks and no cascade would
reach those rows. A read that names a task ID is exempt. On an archived task, the Agent pane is
read-only ([restoring a task](../workspaces-and-tasks/archive.md#restoring-a-task)). A prompt still
queued when its task was archived stays queued, and the dispatcher skips it until the task is
restored.

Archiving is the only way the UI retires a session. The pane header's menu and each row's menu offer
rename, **Copy session ID**, archive, and stop while running. Archive asks first. The delete route
exists for callers that mean it.

**Copy session ID** copies the clicked session's Acorn ID as plain text, never the provider's own ID
or a delegation ID. It works on archived tasks too. It shows **Session ID copied** once the clipboard
write succeeds. When the write fails, or a terminal doesn't support OSC 52
(`apps/tui/src/kit/copy.ts`), it shows **Couldn't copy session ID** and opens a dialog
with the ID in a read-only field to select by hand. A provider-native subagent row has no menu, so it
has no ID to copy. Copying an ID grants nothing: an agent reads the session through
[cross-session reads](./cross-session-reads.md), which check the project.

Terminal handoff gives a raw provider TUI an exclusive input lease, so a managed session and a
terminal can't write the same provider session at once. Notifications and the attention inbox show
requests that need you.
