import { describe, expect, it } from 'vitest'
import { computeCostLines, shareTokens, type CostLine, type CostPiece, type CostRequest } from './costLines'

const request = (overrides: Partial<CostRequest>): CostRequest => ({
  turn: 'turn-1',
  thread: 'main',
  model: 'claude-opus-5-5',
  uncached: 0,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  added: [],
  calls: [],
  ...overrides,
})

const of = (lines: CostLine[], piece: CostPiece, tool: string | null = null) =>
  lines.find((line) => line.piece === piece && line.tool === tool)

const sums = (rows: ReadonlyArray<Pick<CostLine, 'uncached' | 'cacheWrite' | 'cacheRead' | 'output'>>) =>
  rows.reduce(
    (acc, row) => ({
      uncached: acc.uncached + row.uncached,
      cacheWrite: acc.cacheWrite + row.cacheWrite,
      cacheRead: acc.cacheRead + row.cacheRead,
      output: acc.output + row.output,
    }),
    { uncached: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
  )

// Opus prices in USD per million tokens. Any linear price shows the same thing.
const PRICE = { uncached: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 }
const priced = (row: Pick<CostLine, 'uncached' | 'cacheWrite' | 'cacheRead' | 'output'>) =>
  (row.uncached * PRICE.uncached +
    row.cacheWrite * PRICE.cacheWrite +
    row.cacheRead * PRICE.cacheRead +
    row.output * PRICE.output) /
  1_000_000

describe('shareTokens', () => {
  it('splits whole tokens by weight and adds up exactly', () => {
    expect(shareTokens(10, [1, 1, 1])).toEqual([4, 3, 3])
    expect(shareTokens(7, [0, 3, 1])).toEqual([0, 5, 2])
    expect(shareTokens(5, [0, 0])).toEqual([5, 0])
    expect(shareTokens(0, [2, 3])).toEqual([0, 0])
  })
})

describe('computeCostLines', () => {
  it('bills the startup and your prompt first, then a tool result as new and the rest as carried', () => {
    const lines = computeCostLines([
      // 20,000 tokens of system prompt and tools, and a 400-character prompt: 100 tokens.
      request({
        cacheWrite: 20_100,
        output: 300,
        added: [{ piece: 'you', chars: 400 }],
        calls: [{ tool: 'Bash', chars: 40 }],
      }),
      // The context grew by 2,300: the 300-token reply and a 2,000-token result. The cache read the
      // first request's 20,100 and wrote the rest.
      request({
        cacheRead: 20_100,
        cacheWrite: 2_300,
        output: 50,
        added: [{ piece: 'tool', tool: 'Bash', chars: 900 }],
      }),
    ])

    expect(of(lines, 'startup')).toMatchObject({ cacheWrite: 20_000, cacheRead: 20_000, requests: 2 })
    expect(of(lines, 'you')).toMatchObject({ cacheWrite: 100, cacheRead: 100 })
    // The Bash call's output, then its re-sent call and its result, written to the cache.
    expect(of(lines, 'tool', 'Bash')).toMatchObject({ output: 300, cacheWrite: 2_300, cacheRead: 0, calls: 1 })
    expect(of(lines, 'startup')?.calls).toBe(0)
    expect(of(lines, 'output')).toMatchObject({ output: 50 })
  })

  it('sizes a tool result by its characters when the context did not grow', () => {
    const lines = computeCostLines([
      request({ cacheWrite: 1_000, calls: [{ tool: 'Read', chars: 10 }] }),
      // A smaller context than before: the jump says nothing, so 800 characters count as 200 tokens
      // against the 1,000 carried, and the 840 measured scale them to 700 and 140.
      request({ cacheRead: 600, cacheWrite: 240, added: [{ piece: 'tool', tool: 'Read', chars: 800 }] }),
    ])
    expect(of(lines, 'startup')).toMatchObject({ cacheRead: 600, cacheWrite: 1_100 })
    expect(of(lines, 'tool', 'Read')).toMatchObject({ cacheRead: 0, cacheWrite: 140 })
  })

  it('names a subagent line by its thread, role, and parent', () => {
    const lines = computeCostLines(
      [
        request({ cacheWrite: 1_000, calls: [{ tool: 'Agent', chars: 200 }], output: 20 }),
        request({ thread: 'toolu_1', model: 'claude-haiku-5-5', cacheWrite: 500, output: 80 }),
      ],
      new Map([['toolu_1', { parent: 'main', role: 'Explore' }]]),
    )
    expect(lines.find((line) => line.thread === 'toolu_1')).toMatchObject({
      parentThread: 'main',
      role: 'Explore',
      model: 'claude-haiku-5-5',
    })
    expect(lines.find((line) => line.thread === 'main')).toMatchObject({ parentThread: null, role: 'main' })
  })

  it('keeps only the startup piece across a compaction', () => {
    const lines = computeCostLines([
      request({ cacheWrite: 10_000, added: [{ piece: 'you', chars: 20_000 }] }),
      request({
        compacted: true,
        cacheRead: 5_000,
        cacheWrite: 1_000,
        added: [{ piece: 'compaction', chars: 4_000 }],
      }),
    ])
    // Startup was 10,000 - 5,000 = 5,000 tokens, so it is the whole read; the summary is the write.
    expect(of(lines, 'startup')?.cacheRead).toBe(5_000)
    expect(of(lines, 'compaction')?.cacheWrite).toBe(1_000)
    expect(of(lines, 'you')?.cacheRead).toBe(0)
  })

  it("adds up to every turn's tokens and priced bill exactly, over random sessions", () => {
    let seed = 7
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648
    const int = (max: number) => Math.floor(random() * max)
    const pieces: CostPiece[] = ['you', 'acorn-context', 'tool', 'other', 'compaction']
    for (let session = 0; session < 50; session++) {
      const requests: CostRequest[] = []
      const context = new Map<string, number>()
      for (let at = 0; at < 60; at++) {
        const thread = int(4) === 0 ? `sub-${int(3)}` : 'main'
        const before = context.get(thread) ?? 0
        const compacted = before > 0 && int(15) === 0
        const size = compacted ? int(5_000) + 100 : before + int(8_000) - (int(6) === 0 ? 3_000 : 0)
        const total = Math.max(1, size)
        context.set(thread, total)
        const cacheRead = compacted ? int(total) : Math.min(before, int(total + 1))
        const cacheWrite = int(total - cacheRead + 1)
        requests.push(
          request({
            turn: `turn-${Math.floor(at / 20)}`,
            thread,
            model: int(2) ? 'claude-opus-5-5' : 'claude-haiku-5-5',
            compacted,
            cacheRead,
            cacheWrite,
            uncached: total - cacheRead - cacheWrite,
            output: int(3_000),
            added: Array.from({ length: int(4) }, () => {
              const piece = pieces[int(pieces.length)]!
              return { piece, chars: int(20_000), ...(piece === 'tool' ? { tool: ['Bash', 'Read'][int(2)] } : {}) }
            }),
            calls: Array.from({ length: int(3) }, () => ({ tool: ['Bash', 'Read', 'Grep'][int(3)]!, chars: int(500) })),
          }),
        )
      }
      const lines = computeCostLines(requests)
      // Each call counts once, on its own tool's line, and no other piece counts any.
      for (const turn of new Set(requests.map((each) => each.turn)))
        for (const tool of ['Bash', 'Read', 'Grep'])
          expect(
            lines
              .filter((line) => line.turn === turn && line.tool === tool && line.piece === 'tool')
              .reduce((acc, line) => acc + line.calls, 0),
          ).toBe(
            requests
              .filter((each) => each.turn === turn)
              .flatMap((each) => each.calls)
              .filter((call) => call.tool === tool).length,
          )
      expect(lines.filter((line) => line.piece !== 'tool').every((line) => line.calls === 0)).toBe(true)
      for (const turn of new Set(requests.map((each) => each.turn))) {
        for (const model of ['claude-opus-5-5', 'claude-haiku-5-5']) {
          const asked = requests.filter((each) => each.turn === turn && each.model === model)
          const billed = lines.filter((line) => line.turn === turn && line.model === model)
          expect(sums(billed)).toEqual(sums(asked))
          const bill = asked.reduce((acc, each) => acc + priced(each), 0)
          expect(billed.reduce((acc, line) => acc + priced(line), 0)).toBeCloseTo(bill, 9)
        }
      }
      for (const line of lines)
        for (const value of [line.uncached, line.cacheWrite, line.cacheRead, line.output])
          expect(Number.isInteger(value) && value >= 0).toBe(true)
    }
  })
})
