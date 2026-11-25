// Where each request's bill went (docs/managed-agents/cost-lines.md). Pure, so both harnesses' readers
// feed it the same shape and the tests can check that the pieces add up. The rows hold tokens; a
// reader prices them with the person's prices.

/** What a share of a bill paid for. */
export type CostPiece = 'startup' | 'you' | 'acorn-context' | 'tool' | 'output' | 'compaction' | 'other'

/** Something that entered a thread's context since its previous request, sized in characters. A
 *  `tool` item is a tool call's result. */
export type CostContent = { piece: CostPiece; tool?: string; chars: number }

/** One model request. `uncached` is input the cache neither read nor wrote. */
export type CostRequest = {
  turn: string
  thread: string
  model: string
  uncached: number
  cacheWrite: number
  cacheRead: number
  output: number
  /** What entered the context since the thread's previous request, in order. */
  added: readonly CostContent[]
  /** The tool calls the reply made, with the size of each call's input. */
  calls: ReadonlyArray<{ tool: string; chars: number }>
  /** The context was compacted before this request, so only the startup piece carries over. */
  compacted?: boolean
}

/** A thread other than the session's own: a subagent, with the thread that started it. */
export type CostThread = { parent: string | null; role: string }

/** A request before it is given to a turn, with when the harness made it. */
export type TimedCostRequest = Omit<CostRequest, 'turn'> & { at: number }

/** What a harness's reader returns for one session. */
export type CostSource = { requests: TimedCostRequest[]; threads: Map<string, CostThread> }

export type CostLine = {
  turn: string
  thread: string
  parentThread: string | null
  role: string
  model: string
  piece: CostPiece
  tool: string | null
  /** Requests that billed this line any tokens. */
  requests: number
  /** Tool calls the line covers: the calls its turn's replies made to its tool. 0 for other pieces. */
  calls: number
  uncached: number
  cacheWrite: number
  cacheRead: number
  output: number
}

export const MAIN_THREAD = 'main'

type Part = { piece: CostPiece; tool: string | null; size: number }
type Bill = 'uncached' | 'cacheWrite' | 'cacheRead' | 'output'

const partKey = (part: { piece: CostPiece; tool: string | null }) => `${part.piece}\0${part.tool ?? ''}`
// A token is about four characters.
const tokensOf = (chars: number) => Math.max(0, chars) / 4

/** Splits `total` across weights in whole tokens that add up to `total` exactly: the largest
 *  remainders get the leftover tokens, and the first part gets everything when no weight is positive. */
export function shareTokens(total: number, weights: readonly number[]): number[] {
  if (!weights.length) return []
  const sum = weights.reduce((acc, weight) => acc + Math.max(0, weight), 0)
  if (sum <= 0) return weights.map((_, index) => (index === 0 ? total : 0))
  const exact = weights.map((weight) => (Math.max(0, weight) / sum) * total)
  const shares = exact.map(Math.floor)
  let left = total - shares.reduce((acc, share) => acc + share, 0)
  const order = exact.map((value, index) => ({ index, rest: value - shares[index]! })).sort((a, b) => b.rest - a.rest)
  for (let at = 0; left > 0; at = (at + 1) % order.length, left--) shares[order[at]!.index]!++
  return shares
}

/** The reply's output, given to its tool calls by the size of their input, or to `output`. */
function replyParts(calls: CostRequest['calls'], output: number): Part[] {
  if (!calls.length) return [{ piece: 'output', tool: null, size: output }]
  const shares = shareTokens(
    output,
    calls.map((call) => call.chars),
  )
  return calls.map((call, index) => ({ piece: 'tool', tool: call.tool, size: shares[index]! }))
}

type ThreadState = { carried: Part[]; context: number | null; reply: Part[] }

/** What entered the context since the last request, sized in tokens. Tool results share what the
 *  measured jump leaves after the earlier reply and the other new items. With no usable jump, each
 *  result is its characters divided by four. */
function freshParts(request: CostRequest, state: ThreadState, context: number): Part[] {
  const added = request.added.map((item) => ({
    piece: item.piece,
    tool: item.tool ?? null,
    size: tokensOf(item.chars),
  }))
  if (state.context === null) {
    // The first request: whatever the items don't explain is the system prompt and tool list.
    const named = added.reduce((acc, part) => acc + part.size, 0)
    return [{ piece: 'startup', tool: null, size: Math.max(0, context - named) }, ...added]
  }
  const reply = request.compacted ? [] : state.reply
  const results = added.filter((part) => part.piece === 'tool')
  const others = added.filter((part) => part.piece !== 'tool').reduce((acc, part) => acc + part.size, 0)
  const replied = reply.reduce((acc, part) => acc + part.size, 0)
  const jump = context - (request.compacted ? 0 : state.context) - replied - others
  if (results.length && jump > 0) {
    const sizes = shareTokens(
      Math.round(jump),
      results.map((part) => part.size),
    )
    results.forEach((part, index) => (part.size = sizes[index]!))
  }
  return [...reply, ...added]
}

/**
 * Splits each request's bill across the pieces of its context and returns one line per turn, thread,
 * model, piece, and tool. The context is the carried pieces in order, then the new ones, scaled to the
 * request's measured size. Cache reads pay for its front, cache writes for the next stretch, and
 * uncached input for the tail, so reads go to carried pieces and writes to new ones unless the cache
 * missed. Output goes to the reply's tool calls, or to `output` when it made none. Each request's
 * lines add up to its tokens exactly.
 */
export function computeCostLines(
  requests: readonly CostRequest[],
  threads: ReadonlyMap<string, CostThread> = new Map(),
): CostLine[] {
  const states = new Map<string, ThreadState>()
  const lines = new Map<string, CostLine>()
  const lineFor = (request: CostRequest, part: { piece: CostPiece; tool: string | null }) => {
    const key = `${request.turn}\0${request.thread}\0${request.model}\0${partKey(part)}`
    let line = lines.get(key)
    if (!line) {
      const thread = threads.get(request.thread)
      line = {
        turn: request.turn,
        thread: request.thread,
        parentThread: thread?.parent ?? null,
        role: thread?.role ?? MAIN_THREAD,
        model: request.model,
        piece: part.piece,
        tool: part.tool,
        requests: 0,
        calls: 0,
        uncached: 0,
        cacheWrite: 0,
        cacheRead: 0,
        output: 0,
      }
      lines.set(key, line)
    }
    return line
  }
  const bill = (request: CostRequest, part: { piece: CostPiece; tool: string | null }, kind: Bill, tokens: number) => {
    if (tokens > 0) lineFor(request, part)[kind] += tokens
  }

  for (const request of requests) {
    const state = states.get(request.thread) ?? { carried: [], context: null, reply: [] }
    states.set(request.thread, state)
    const context = request.uncached + request.cacheWrite + request.cacheRead
    const carried = request.compacted ? state.carried.filter((part) => part.piece === 'startup') : state.carried
    // Kept apart, so a new result of a tool sits at the end with the other new parts and not at the
    // place its earlier results hold.
    const parts = [...mergeParts(carried), ...mergeParts(freshParts(request, state, context))]
    const total = parts.reduce((acc, part) => acc + part.size, 0)

    // Each part's stretch of the scaled context, cut by the three input bills in cache order.
    const segments: Array<[Bill, number]> = [
      ['cacheRead', request.cacheRead],
      ['cacheWrite', request.cacheWrite],
      ['uncached', request.uncached],
    ]
    const scale = total > 0 ? context / total : 0
    const billed = new Set<string>()
    let segmentStart = 0
    for (const [kind, tokens] of segments) {
      const segmentEnd = segmentStart + tokens
      let partStart = 0
      const overlaps = parts.map((part) => {
        const partEnd = partStart + part.size * scale
        const overlap = Math.max(0, Math.min(partEnd, segmentEnd) - Math.max(partStart, segmentStart))
        partStart = partEnd
        return overlap
      })
      // With no sized part, the bill goes to the first: the startup piece on a thread's first request.
      shareTokens(tokens, overlaps).forEach((share, index) => {
        bill(request, parts[index]!, kind, share)
        if (share > 0) billed.add(partKey(parts[index]!))
      })
      segmentStart = segmentEnd
    }
    // A call counts on its tool's line in the request that made it, even when its share of the output
    // rounds to nothing.
    for (const call of request.calls) lineFor(request, { piece: 'tool', tool: call.tool }).calls++
    const reply = replyParts(request.calls, request.output)
    for (const part of reply) {
      bill(request, part, 'output', part.size)
      if (part.size > 0) billed.add(partKey(part))
    }
    for (const key of billed) {
      const line = lines.get(`${request.turn}\0${request.thread}\0${request.model}\0${key}`)
      if (line) line.requests++
    }

    // The ledger the next request starts from, scaled to what this one measured.
    state.carried = mergeParts(parts.map((part) => ({ ...part, size: part.size * scale })))
    state.context = context
    state.reply = reply
  }
  return [...lines.values()]
}

/** Parts with the same piece and tool as one, in the order each first appeared. */
function mergeParts(parts: readonly Part[]): Part[] {
  const merged = new Map<string, Part>()
  for (const part of parts) {
    const key = partKey(part)
    const found = merged.get(key)
    if (found) found.size += part.size
    else merged.set(key, { ...part })
  }
  return [...merged.values()]
}
