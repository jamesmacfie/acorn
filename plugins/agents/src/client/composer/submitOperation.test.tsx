import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttachment, AgentSession, AgentSessionSnapshot, AgentTurn } from '../../contract/wire.ts'

// A send empties the box and draws the message before the Node answers. A refusal puts it all back.
// A `.tsx` so it runs in the `hosts` project, where Solid's browser build runs effects.

const enqueue = vi.fn()
vi.mock('../sessions/managedClient', () => ({
  managedAgentApi: { enqueue: (...args: unknown[]) => enqueue(...args) },
}))

const { submitTurn } = await import('./submitOperation')
const { clearComposerDrafts, composerDraftState } = await import('./composerState')
const { pendingLanded, pendingTurnsFor, dropPendingTurn, claimedTurnIds } = await import('./pendingTurns')

const session = {
  id: 's1',
  taskId: 't1',
  runtimeState: 'ready',
  queuedTurns: 0,
  lastEventSeq: 4,
} as unknown as AgentSession
const attachment = { id: 'att-1', filename: 'shot.png', mediaType: 'image/png' } as AgentAttachment
const turn = { id: 'turn-1', sessionId: 's1', status: 'queued', ordinal: 0, input: [] } as unknown as AgentTurn

afterEach(() => {
  for (const entry of pendingTurnsFor(composerDraftState('s1', null).key)) dropPendingTurn(entry.key)
  clearComposerDrafts()
  enqueue.mockReset()
})

const sending = (busy = false) => {
  const state = composerDraftState('s1', null)
  state.setText('hello')
  state.setAttachments([attachment])
  const origin = {
    state,
    session: busy ? { ...session, runtimeState: 'working' } : session,
    nodeId: null,
    visible: () => true,
  }
  const done = submitTurn({
    origin: origin as never,
    paths: [],
    policy: {},
    refreshContext: async () => [],
    captureReferences: async () => [],
    onSent: () => {},
  })
  return { state, done }
}

describe('sending a message', () => {
  it('empties the box and draws the message before the Node answers, then settles on its turn', async () => {
    let answer!: (value: AgentTurn) => void
    enqueue.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { state, done } = sending()

    // Synchronously, before any await: the same frame as the press.
    expect(state.text()).toBe('')
    expect(state.attachments()).toEqual([])
    const [entry] = pendingTurnsFor(state.key)
    expect(entry).toMatchObject({ text: 'hello', attachments: [attachment], queued: false })

    answer(turn)
    await done
    expect(pendingTurnsFor(state.key)[0]?.turnId).toBe('turn-1')
    expect(state.text()).toBe('')
    expect(state.error()).toBe('')
  })

  it("puts the text and attachments back and shows the Node's reason when it refuses", async () => {
    let refuse!: (error: Error) => void
    enqueue.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
    const { state, done } = sending()
    expect(pendingTurnsFor(state.key)).toHaveLength(1)
    // Typed while the send was out. It stays, after the message it follows.
    state.setText('and then')

    refuse(new Error('before-send: blocked by a hook'))
    await done
    expect(pendingTurnsFor(state.key)).toEqual([])
    expect(state.text()).toBe('hello\n\nand then')
    expect(state.attachments()).toEqual([attachment])
    expect(state.error()).toBe('before-send: blocked by a hook')
  })

  it('marks a send to a busy agent for the queue strip', async () => {
    enqueue.mockReturnValueOnce(new Promise(() => {}))
    const { state } = sending(true)
    expect(pendingTurnsFor(state.key)[0]?.queued).toBe(true)
  })
})

describe('when a pending message lands', () => {
  const snapshot = (turns: AgentTurn[], events: unknown[] = []) =>
    ({ session, turns, events, requests: [] }) as unknown as AgentSessionSnapshot
  const entry = (queued: boolean) => ({
    key: 'pending:x',
    draftKey: 'k',
    text: 'hello',
    attachments: [],
    queued,
    baselineSeq: 4,
    turnId: 'turn-1',
  })
  const message = (seq: number, turnId: string) => ({
    id: `e${seq}`,
    seq,
    turnId,
    event: { type: 'user_message', text: 'hello' },
  })

  it('stays until the Node has answered', () => {
    expect(pendingLanded({ ...entry(false), turnId: undefined }, snapshot([]))).toBe(false)
  })

  it('hands a busy send to its queued row', () => {
    expect(pendingLanded(entry(true), snapshot([turn]))).toBe(true)
  })

  it('keeps an idle send in the transcript, claimed from the strip, until its message card arrives', () => {
    const idle = entry(false)
    expect(pendingLanded(idle, snapshot([turn]))).toBe(false)
    expect(claimedTurnIds([idle]).has('turn-1')).toBe(true)
    expect(pendingLanded(idle, snapshot([{ ...turn, status: 'active' }], [message(4, 'turn-1')]))).toBe(false)
    expect(pendingLanded(idle, snapshot([{ ...turn, status: 'active' }], [message(5, 'turn-1')]))).toBe(true)
  })

  it('goes when its turn ended without a message, which the transcript reports itself', () => {
    expect(pendingLanded(entry(false), snapshot([{ ...turn, status: 'failed' }]))).toBe(true)
  })
})
