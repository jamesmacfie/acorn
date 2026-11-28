import { agentContextBudget, type AgentContextSnapshot } from '@acorn/protocol/agentContext.ts'
import type { AgentInputPart } from '../../contract/wire.ts'
import { managedAgentApi } from '../sessions/managedClient.ts'
import { managedAgentStore } from '../sessions/managedStore.ts'
import { parseFileMentions } from './fileMentions.ts'
import { AUTOMATIC_TASK_CONTEXT_SOURCE } from './automaticTaskContext.ts'
import type { ComposerOrigin } from './composerOrigin.ts'
import { operationError } from './composerOrigin.ts'
import { addPendingTurn, dropPendingTurn, settlePendingTurn } from './pendingTurns.ts'
import { canStopAgent } from '../sessions/agentActivity.ts'
import { batch } from 'solid-js'

type Submission = {
  origin: ComposerOrigin
  paths: readonly string[]
  policy: Record<string, unknown>
  refreshContext: () => Promise<AgentContextSnapshot[]>
  /** The message's `#` references, captured now (`captureReferences`). */
  captureReferences: () => Promise<AgentContextSnapshot[]>
  onSent: () => void
  /** Hand the queued turn to the running one (docs/managed-agents/steering.md § What a steer does). */
  steer?: boolean
}

export async function submitTurn({
  origin,
  paths,
  policy,
  refreshContext,
  captureReferences,
  onSent,
  steer,
}: Submission): Promise<void> {
  const { state, session } = origin
  const text = state.text().trim()
  const revisions = [...state.revisions()]
  const submittedAttachments = state.attachments()
  const submittedReferences = state.references()
  state.setSending(true)
  state.setError('')
  // The press empties the box and draws the message in the same frame, before any await. Until the
  // Node answers, the message is a pending entry (./pendingTurns.ts). If the send fails for any reason,
  // `restore` drops the entry and puts the text, attachments, and context back in the box.
  const pendingKey = addPendingTurn({
    draftKey: state.key,
    text,
    attachments: submittedAttachments,
    queued: !!steer || canStopAgent(session) || session.queuedTurns > 0,
    baselineSeq: managedAgentStore.lastEventSeq(session),
  })
  state.setText('')
  state.setReferences({})
  state.setAttachments([])
  let removedContexts: AgentContextSnapshot[] = []
  let settled = false
  const restore = () => {
    dropPendingTurn(pendingKey)
    if (!state.valid()) return
    // Anything typed since the press stays, after the message it follows.
    const typed = state.text()
    state.setText(typed.trim() ? (text ? `${text}\n\n${typed}` : typed) : text)
    state.setReferences((current) => ({ ...submittedReferences, ...current }))
    state.setAttachments((current) => [
      ...submittedAttachments,
      ...current.filter((item) => !submittedAttachments.includes(item)),
    ])
    if (removedContexts.length)
      state.setContexts((current) => [...removedContexts, ...current.filter((item) => !removedContexts.includes(item))])
  }
  try {
    const turnContexts = await refreshContext()
    if (!state.valid()) return
    // A capture made by this send is part of the submitted revision. Later edits remain in the draft.
    if (state.contexts() === turnContexts) revisions[2] = state.revisions()[2]
    const referenced = await captureReferences()
    if (!state.valid()) return
    // A typed `#task` is the same snapshot the automatic chip carries, and the person asked for it.
    const sentContexts = [
      ...(referenced.some((context) => context.source === 'context.task')
        ? turnContexts.filter((context) => context.source !== AUTOMATIC_TASK_CONTEXT_SOURCE)
        : turnContexts),
      ...referenced,
    ]
    if (agentContextBudget(sentContexts).overLimit) {
      state.setError('Remove some context before sending; Acorn snapshots are limited to 512 KiB per turn.')
      return
    }
    const input: AgentInputPart[] = [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...parseFileMentions(text, paths),
      ...submittedAttachments.map((attachment): AgentInputPart =>
        attachment.mediaType.startsWith('image/')
          ? { type: 'image', attachmentId: attachment.id, alt: attachment.filename }
          : { type: 'attachment', attachmentId: attachment.id },
      ),
      ...sentContexts,
    ]
    // Cleared only now: the automatic context's capture reads the box, and clearing it earlier would
    // capture again into the emptied box. Both awaits above settle within the press's frame unless a
    // capture has to fetch something.
    removedContexts = state.contexts().filter((context) => turnContexts.includes(context))
    if (removedContexts.length)
      state.setContexts((current) => current.filter((context) => !removedContexts.includes(context)))
    const turn = await managedAgentApi.enqueue(
      session.id,
      { input, source: 'interactive', effectivePolicy: policy },
      undefined,
      origin,
    )
    state.acknowledge(revisions, submittedAttachments, turnContexts)
    settled = true
    // One batch, so the queue strip never sees the turn before the pending entry has claimed it.
    batch(() => {
      settlePendingTurn(pendingKey, turn.id)
      // The turn shows from the answer. The socket's frame and the reload in `onSent` can both be late.
      if (origin.visible()) managedAgentStore.upsertTurn(turn)
    })
    if (origin.visible()) onSent()
    // Queued first, so a refused steer leaves the message where Enter would have put it.
    if (steer) {
      await managedAgentApi.steerQueuedTurn(session.id, turn.id, origin).catch((caught: unknown) => {
        state.setError(operationError(caught, 'Queued, but unable to steer it into the running turn.'))
      })
    }
  } catch (caught) {
    state.setError(operationError(caught, 'Unable to queue this turn.'))
  } finally {
    if (!settled) restore()
    state.setSending(false)
  }
}
