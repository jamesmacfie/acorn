# Handoffs

`POST /sessions/:id/handoff` moves a session onto another harness, account, or model. The body is
`{ providerId, account?, requestedConfigOptions?, copyHistory?, moveQueued? }`; both switches default
on. The main case is a usage limit: instead of waiting for the reset, you carry on with a login that
still has headroom. A handoff is a context copy, like a [side question](./sessions.md#side-questions). The new agent reads a
written-up history, not its own tool calls, thinking, or the provider's cached context, so expect it
to re-read files the old agent already knew.

The Node refuses a source that has an active turn, is archived, is controlled by a terminal, or is a
workflow step or delegated child. Workflow and delegation waiters wait on a deferred turn's ID, so
moving that turn would leave them waiting forever. It also refuses a target with the same harness,
account, and model as the source.

`runtime.handoff()` builds the copy with `buildForkContext`, opened by a line that names the source
session's ID and says `agent_session_read` can fetch anything older than the copy. With `copyHistory`
off, the part holds only that line. It then reads the source's queued turns in order, taking a
usage-limit turn's `continuationInput` in place of its first prompt. The new session gets the target
harness and account (`reserveSession` checks it's signed in), `parentSessionId` set to the source,
and `config.forkKind: 'handoff'` with `forkSourceSessionId`. It has no `origin`, so it shows in the
main list. Its config is an allowlist, not a copy of the source's: only `customAgent` and
`toolCeiling` cross, and the account, options, and harness state stay behind. It starts on the
owner's saved defaults with `requestedConfigOptions` on top, like a new session.

When turns move, the first carries the copy in front of its input and the rest follow in order.
When none move, the copy goes on `config.pendingForkContext` for the composer, as for a fork. The
source's turns are cancelled only after the new session and its turns are stored, so a failure part
way leaves the source's queue and its scheduled continuation in place.

The client finds the pair from the task's sessions, so the source stores no pointer. The new session
draws a banner naming the source. The old one draws a pointer to the new one in place of its
composer, with a way to keep using it, which lasts until the view remounts.
