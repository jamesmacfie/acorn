import { createSignal } from 'solid-js'
import type { AgentAttachment, AgentSessionSnapshot, AgentTurnStatus } from '../../contract/wire.ts'

// Messages a person sent that the Node hasn't drawn yet, so the press shows in the same frame.
// Outside the session store on purpose: nothing here is the Node's, and each entry goes once the
// Node's own drawing of its turn is on screen (`pendingLanded`).
export type PendingTurn = {
  key: string
  /** The composer draft it came from (`composerDraftKey`), which names the Node and the session. */
  draftKey: string
  text: string
  attachments: readonly AgentAttachment[]
  /** Drawn in the queue strip, because the agent was busy. Otherwise drawn in the transcript. */
  queued: boolean
  /** The session's last event when it was sent. Its `user_message` can only come after. */
  baselineSeq: number
  /** The turn the Node made of it, once it answered. */
  turnId?: string
}

const [entries, setEntries] = createSignal<readonly PendingTurn[]>([])
let nextKey = 0

export const pendingTurnsFor = (draftKey: string): readonly PendingTurn[] =>
  entries().filter((entry) => entry.draftKey === draftKey)

export function addPendingTurn(entry: Omit<PendingTurn, 'key'>): string {
  const key = `pending:${++nextKey}`
  setEntries((current) => [...current, { ...entry, key }])
  return key
}

export const settlePendingTurn = (key: string, turnId: string): void =>
  void setEntries((current) => current.map((entry) => (entry.key === key ? { ...entry, turnId } : entry)))

export const dropPendingTurn = (key: string): void =>
  void setEntries((current) =>
    current.some((entry) => entry.key === key) ? current.filter((e) => e.key !== key) : current,
  )

const ENDED: ReadonlySet<AgentTurnStatus> = new Set(['completed', 'cancelled', 'failed', 'interrupted'])

/** Whether the Node's own drawing of this message is on screen, so the pending one can go.
 *
 *  A busy send lands as its queued row. An idle send lands as its `user_message` card: its turn is
 *  `queued` for a moment first, and the strip leaves it to the transcript meanwhile (`claimedTurnIds`)
 *  so the message doesn't hop from the transcript to the strip and back. A turn that ended without a
 *  message has the transcript's own error or retry to show. */
export function pendingLanded(entry: PendingTurn, snapshot: AgentSessionSnapshot): boolean {
  const id = entry.turnId
  if (!id) return false
  const turn =
    snapshot.turns.find((candidate) => candidate.id === id) ??
    snapshot.steeredTurns?.find((candidate) => candidate.id === id)
  if (turn && ENDED.has(turn.status)) return true
  if (entry.queued && (turn?.status === 'queued' || turn?.status === 'steering')) return true
  // From the tail, and only as far back as the send.
  for (let at = snapshot.events.length - 1; at >= 0; at--) {
    const record = snapshot.events[at]!
    if (record.seq <= entry.baselineSeq) break
    const event = record.event
    if (event.type === 'user_message' && (record.turnId === id || event.steeredTurnId === id)) return true
  }
  return false
}

/** The turns an idle send is still drawing in the transcript, which the queue strip leaves out. */
export const claimedTurnIds = (shown: readonly PendingTurn[]): ReadonlySet<string> =>
  new Set(shown.flatMap((entry) => (!entry.queued && entry.turnId ? [entry.turnId] : [])))
