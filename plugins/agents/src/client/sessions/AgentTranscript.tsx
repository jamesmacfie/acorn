import { agentTelemetry } from './agentTelemetry'
import {
  createComputed,
  createMemo,
  createSelector,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  untrack,
  type Setter,
} from 'solid-js'
import { createQuery, useQueryClient } from '@tanstack/solid-query'
import { activeNodeId, prefsOptions, queryOwner, tasksOptions, toast } from '@acorn/plugin-api/client'
import type { AgentNormalizedEvent, AgentSessionSnapshot } from '../../contract/wire.ts'
import AgentEventCard from './AgentEventCard'
import PendingTurnCard from './PendingTurnCard'
import type { PendingTurn } from '../composer/pendingTurns'
import {
  cardForSeq,
  cardTurnId,
  findSubagentItem,
  isChatItem,
  visibleConversationItems,
  type AgentConversationItem,
} from './conversationItems'
import { sessionModelSummary } from '../../contract/sessionModel.ts'
import {
  Button,
  createTimelineWindow,
  EmptyState,
  Icon,
  Inline,
  Text,
  Timeline,
  Toolbar,
  type TimelineControls,
} from '@acorn/plugin-api/ui'
import { subagentSummary } from './subagentDisplay'
import { agentSessionIsStarting } from '../composer/agentComposerState'
import { AgentToolFoldContext, createAgentToolFoldSetting } from './toolFoldPrefs'
import { readingPlace, rememberReadingPlace } from './readingPlaceStore'
import { managedAgentStore } from './managedStore'
import { codexPlanHandoffState, type CodexPlanHandoffState } from '../../shared/codexPlanHandoff'

// How many of the newest turns a view draws in the turn that opens it, and how many more join each
// frame after. Enough to fill a tall pane with short tool cards.
const OPENING_TURNS = 40

// The session's stream, as a `Timeline` of cards. The scroller, staying on the newest turn until the
// reader scrolls away, and the place a reader comes back to are all the kit timeline's (`follow`).
export default function AgentTranscript(props: {
  taskId: string
  snapshot: AgentSessionSnapshot
  focusRequestId?: string
  /** The event a link named. Its card is revealed once per object, so each link is a new one. */
  linkedEvent?: { seq: number }
  focusSubagentId?: string
  /** Which surface is drawing this, for the scroll place below. Two panes can be open on one session
   *  and a reader can be following live in one while reading history in the other. */
  viewKeyPrefix?: string
  /** Keep only the reader's and the agent's messages, dropping tool calls, reasoning and notes. Driven
   *  by the "show chats only" toggle above the composer. */
  chatsOnly?: boolean
  /** Bumped by "collapse all" above the composer; every tool card watches it and shuts. */
  collapseSignal?: () => number
  /** Handed the transcript's scroll jumps once the scroller exists, for the top/bottom buttons that
   *  live outside this element above the composer. */
  onControls?: (api: TimelineControls) => void
  onExitSubagent: () => void
  onRequestResolved: () => void
  onPlanImplemented?: () => void
  /** Sent messages the Node hasn't drawn yet, after the last real card (../composer/pendingTurns.ts). */
  pending?: readonly PendingTurn[]
}) {
  const queryClient = useQueryClient()
  const prefs = createQuery(() => prefsOptions(true))
  const foldSetting = createAgentToolFoldSetting(() => prefs.data, queryClient, props.collapseSignal)
  // What another plugin's menu row on a message or turn is bound to: the Node this transcript was read
  // from, taken once as it mounts, and the task's project. A row the host sees after a Node switch is
  // refused, because the Node it names is no longer the one in view.
  const registeredNode = queryOwner(queryClient)
  const nodeId = registeredNode === undefined ? activeNodeId() : registeredNode
  const tasks = createQuery(() => tasksOptions(true))
  const menuScope = createMemo(() => {
    const projectId = tasks.data?.find((task) => task.id === props.taskId)?.projectId
    return nodeId && projectId ? { nodeId, projectId } : undefined
  })
  // Kept open across events, so a streamed row costs the fold one record rather than the whole
  // session (createConversationProjection). An item no event touched keeps last time's object, so the
  // rows below can tell which card an event changed. The store keeps it with the snapshot, so coming
  // back to a recent session continues the fold rather than starting it again.
  const conversation = createMemo<AgentConversationItem[]>(() => {
    const project = managedAgentStore.projection(props.snapshot.session.id)
    agentTelemetry.observe('agents.transcript.events', props.snapshot.events.length)
    return agentTelemetry.measure('agents.transcript.project', () => project(props.snapshot.events))
  })
  // Every event brings a new snapshot object, but it holds the same `turns` and `requests` arrays: the
  // store replaces one only when a turn or a request changes. Reading each through its own memo means an
  // ordinary event does not rebuild the maps below, or wake every card that reads from them.
  const turns = createMemo(() => props.snapshot.turns)
  const steeredTurns = createMemo(() => props.snapshot.steeredTurns ?? [])
  const requests = createMemo(() => props.snapshot.requests)
  // One map above the list, not `turns.find` inside it. A find in the row body runs once per row per
  // render, so a streamed event would cost rows times turns, and a long session has thousands of rows.
  // A steered message's card draws from the row it was queued as, not from the turn it joined.
  const turnsById = createMemo(() => new Map([...turns(), ...steeredTurns()].map((turn) => [turn.id, turn])))
  // Same reason, keyed the way the sidebar and every notice name a request. A request's card draws from
  // the row rather than from its own event, because whether anybody has answered yet, and what they
  // said, both live on the row and keep changing long after the event is written.
  const requestsById = createMemo(() => new Map(requests().map((request) => [request.providerRequestId, request])))
  // A plan proposal's state reads the session row, the turns and the other proposals, so it keeps to the
  // proposal cards instead of walking every event. The memos before it hold their value across an
  // ordinary event, which is what keeps this from running on every frame.
  const sessionRow = createMemo(() => props.snapshot.session)
  const proposals = createMemo(
    () =>
      conversation()
        .filter((item) => item.event.type === 'plan_proposal')
        .map((item) => ({ id: item.key, turnId: item.turnId, event: item.event })),
    [],
    { equals: (a, b) => a.length === b.length && a.every((proposal, at) => proposal.id === b[at].id) },
  )
  const proposalStates = createMemo(
    () =>
      new Map(
        proposals().map((proposal) => [
          proposal.id,
          codexPlanHandoffState(sessionRow(), turns(), proposals(), proposal),
        ]),
      ),
  )
  // The selected subagent's card, when there is one. A complex child run does not fit in a box inside
  // its parent's stream, so selecting it moves the whole window onto that run: the transcript renders
  // the card's own children as its top level, which the projection already built as a tree.
  const focused = createMemo(() => {
    const id = props.focusSubagentId
    return id ? findSubagentItem(conversation(), id) : undefined
  })
  const focusedSubagent = createMemo(() => {
    const event = focused()?.event
    return event?.type === 'subagent' ? event.subagent : undefined
  })
  // Falls back to the session's own stream when the card is not there: selecting a subagent under
  // another session loads that snapshot afterwards, and a truncated replay may never have carried it.
  const items = createMemo(() => {
    const visible = agentTelemetry.measure('agents.transcript.visible', () =>
      visibleConversationItems(focused()?.children ?? conversation(), (requestId) => requestsById().get(requestId)),
    )
    const shown = props.chatsOnly ? visible.filter(isChatItem) : visible
    agentTelemetry.observe('agents.transcript.items', shown.length)
    return shown
  })
  // The list is rendered by its rows' own keys, not by array position. Two lookups over the same
  // `items()`: the ordered keys `For` diffs, and the item behind each key. `record.id` is a global
  // UUID, so a key is unique across sessions and subagents and never collides when the list swaps.
  const itemKeys = createMemo(() => items().map((item) => item.key))
  const itemsByKey = createMemo(() => new Map(items().map((item) => [item.key, item])))
  // The rows drawn are the newest page of those keys and as many older pages as the reader asked for
  // (docs/managed-agents/transcript.md § The window). The projection above still covers the whole
  // session: only the drawing is windowed.
  const sessionId = createMemo(() => props.snapshot.session.id)
  const sessionModel = createMemo(() => sessionModelSummary(props.snapshot.session))
  // The scroll memory is per view, not per session: the parent's stream and each subagent's run are
  // different lists, so one key would restore the wrong offset every time the reader stepped in or out.
  // Two surfaces on the same stream are two lists in that same sense, so the prefix is part of the key.
  const viewId = createMemo(() => {
    const view = focused() ? `${sessionId()}:${props.focusSubagentId}` : sessionId()
    return props.viewKeyPrefix ? `${props.viewKeyPrefix}:${view}` : view
  })
  // A different view starts on its own newest page. How far back the reader went in one session says
  // nothing about the next, and keeping it would draw a thousand cards of a transcript nobody asked for.
  const drawn = createTimelineWindow(itemKeys, viewId)
  // A view opened on the live end draws its newest turns in the turn that opened it, and the rest of
  // its page a step per frame after the first paint. Mounting the whole page at once held the click
  // that switched sessions for every card's markdown, when only the last screenful is in view. A
  // reader returning to an older turn gets the whole page at once, because the Timeline has to find
  // that turn on its first pass. Anything that asks for a particular turn ends the growing.
  const [opening, setOpening] = createSignal(Infinity)
  let growth = 0
  const drawWholePage = () => {
    if (growth) cancelAnimationFrame(growth)
    growth = 0
    setOpening(Infinity)
  }
  onCleanup(drawWholePage)
  createComputed(
    on(viewId, (view) =>
      untrack(() => {
        drawWholePage()
        if (typeof requestAnimationFrame !== 'function' || readingPlace(view).at !== 'live') return
        setOpening(OPENING_TURNS)
        // The first callback runs before the opening frame paints, so growing starts on the second.
        const grow = (step: boolean) => {
          growth = requestAnimationFrame(() => {
            if (step && opening() + OPENING_TURNS >= drawn.keys().length) return drawWholePage()
            if (step) setOpening((count) => count + OPENING_TURNS)
            grow(true)
          })
        }
        grow(false)
      }),
    ),
  )
  const shownKeys = createMemo(() => {
    const keys = drawn.keys()
    return keys.length > opening() ? keys.slice(keys.length - opening()) : keys
  })
  // Turns of the page not drawn yet, which sit between the hidden history and the first drawn turn.
  const growing = () => drawn.keys().length - shownKeys().length
  const reveal = (key: string) => {
    drawWholePage()
    return drawn.reveal(key)
  }
  // A request a notice or the sidebar named has to be drawn before its card can take focus. Once per
  // request and view: the request stays named after it is answered, and revealing it again on every
  // event would undo each trim at the live end and rebuild the pages it dropped.
  let revealedFor = ''
  createComputed(() => {
    const requestId = props.focusRequestId
    if (!requestId) return
    const wanted = `${viewId()}\u0000${requestId}`
    if (wanted === revealedFor) return
    const target = items().find((item) => item.event.type === 'request' && item.event.requestId === requestId)
    if (!target) return
    revealedFor = wanted
    reveal(target.key)
  })
  // The event a link named (docs/managed-agents/transcript.md § Links to a message). Its card is drawn
  // and focused once per link. An event the store doesn't hold, past the session's end or removed by
  // the retention pass, leaves the newest page and says so. One it holds with no card drawn, such as a
  // tool call under Chats only, leaves the newest page without a word.
  const [linkedKey, setLinkedKey] = createSignal<string>()
  const isLinked = createSelector(linkedKey)
  let linkedFor: { seq: number } | undefined
  createComputed(() => {
    const link = props.linkedEvent
    if (!link || link === linkedFor) return
    linkedFor = link
    untrack(() => {
      const held = props.snapshot.events.some(
        (record) => record.seq <= link.seq && link.seq <= (record.foldedThroughSeq ?? record.seq),
      )
      const target = held ? cardForSeq(items(), link.seq) : undefined
      setLinkedKey(target?.key)
      if (target) reveal(target.key)
      if (!held) toast("That message's history was removed.")
    })
  })
  // Read by every drawn turn's position attributes. A memo, so an event that adds no card wakes none.
  const total = createMemo(() => items().length)
  // Initial rows are one batch: aggregate their factory time and the wall time to the next
  // microtask, then stay out of the 25 Hz streaming path. This is deliberately a turn-scoped probe,
  // not one record per card.
  let measuringInitialCards = true
  queueMicrotask(() => {
    measuringInitialCards = false
  })
  // Each row reads its item from a signal of its own, written only when its key's item is a different
  // object. A memo per row over `itemsByKey` would do the same, but the map is new on every event, so
  // every row's memo would re-run on every event.
  const rows = new Map<string, Setter<AgentConversationItem>>()
  createComputed(() => {
    const byKey = itemsByKey()
    for (const [key, set] of rows) {
      const item = byKey.get(key)
      if (item) set(item)
    }
  })
  const row = (key: string, index: () => number) => {
    const [item, set] = createSignal(untrack(itemsByKey).get(key)!)
    rows.set(key, set)
    onCleanup(() => rows.delete(key))
    return renderCard(item, index)
  }
  const renderCard = (item: () => AgentConversationItem, index: () => number) => {
    const draw = () => (
      <Timeline.Turn
        key={item().key}
        position={drawn.start() + growing() + index() + 1}
        setSize={total()}
        focus={isLinked(item().key)}
      >
        <AgentEventCard
          item={item()}
          taskId={props.taskId}
          sessionId={sessionId()}
          sessionModel={sessionModel()}
          turn={turnsById().get(cardTurnId(item()) ?? '')}
          menuScope={menuScope()}
          request={
            item().event.type === 'request'
              ? requestsById().get((item().event as Extract<AgentNormalizedEvent, { type: 'request' }>).requestId)
              : undefined
          }
          focusRequest={
            item().event.type === 'request' &&
            (item().event as Extract<AgentNormalizedEvent, { type: 'request' }>).requestId === props.focusRequestId
          }
          onRequestResolved={props.onRequestResolved}
          planHandoffState={
            item().event.type === 'plan_proposal'
              ? (proposalStates().get(item().key) as CodexPlanHandoffState | undefined)
              : undefined
          }
          onPlanImplemented={props.onPlanImplemented}
        />
      </Timeline.Turn>
    )
    return measuringInitialCards
      ? agentTelemetry.measureRenderBatch('agents.transcript.cards', draw, { 'items.visible': items().length })
      : draw()
  }

  return (
    <>
      <Show when={focusedSubagent()}>
        {(narrowed) => {
          const subagent = narrowed
          return (
            <Toolbar ariaLabel="Subagent run">
              <Button variant="bare" size="sm" onPress={props.onExitSubagent}>
                <Icon name="arrow-left" /> {props.snapshot.session.title}
              </Button>
              <Inline>
                <Text emphasis="strong">{subagent().title ?? 'Subagent'}</Text>
                <Text emphasis="muted">{subagentSummary(subagent(), sessionModel())}</Text>
              </Inline>
            </Toolbar>
          )
        }}
      </Show>
      <Show
        when={items().length || props.pending?.length}
        fallback={
          <EmptyState
            icon={<Icon name="sparkles" tone="accent" />}
            busy={!focusedSubagent() && agentSessionIsStarting(props.snapshot.session)}
          >
            {focusedSubagent()
              ? 'This subagent has not reported anything yet.'
              : agentSessionIsStarting(props.snapshot.session)
                ? 'Connecting…'
                : 'This session is ready for its first turn.'}
          </EmptyState>
        }
      >
        <Timeline
          follow
          place={() => readingPlace(viewId())}
          onChange={(next) => rememberReadingPlace(viewId(), next)}
          ariaLabel="Agent transcript"
          // "Go to top" means the oldest turn, which the window may be hiding, so it draws every turn
          // first. That is the explicit way to reach the start of a long session in one step.
          controls={(api) =>
            props.onControls?.({
              ...api,
              toTop: () => {
                drawWholePage()
                drawn.showAll()
                api.toTop()
              },
            })
          }
          // The projected count, for the timeline's health reading, against the drawn count.
          total={total()}
          hidden={drawn.start()}
          onShowEarlier={() => {
            drawWholePage()
            drawn.showEarlier()
          }}
          reveal={reveal}
          onTrim={drawn.trim}
        >
          {/*
            `For` over the rows' keys, not over the items or `Index` over their positions. An item that
            changed is a new object, so `For` over the items would remount a card on each streamed event
            and take any in-progress selection with it. `Index` keys by position: a filter (chats-only,
            or a resolved permission leaving the thread) shifts every later row onto a new item while its
            card keeps the previous item's local state, its open/closed tool fold. Keyed by the
            projection's stable id instead, a card's DOM stays tied to
            its own item — the same key reuses the row, an appended key mounts one card, a removed key
            disposes one — while streamed text and status still update through the row's signal.
          */}
          {/* One fold setting for the whole list, read by every tool card below it. See the note on
              createAgentToolFoldSetting for why it is not resolved per card. */}
          <AgentToolFoldContext.Provider value={foldSetting}>
            <For each={shownKeys()}>{(key, index) => row(key, index)}</For>
          </AgentToolFoldContext.Provider>
          <For each={props.pending}>
            {(entry, index) => (
              <Timeline.Turn
                key={entry.key}
                position={total() + index() + 1}
                setSize={total() + (props.pending?.length ?? 0)}
              >
                <PendingTurnCard entry={entry} taskId={props.taskId} />
              </Timeline.Turn>
            )}
          </For>
        </Timeline>
      </Show>
    </>
  )
}
