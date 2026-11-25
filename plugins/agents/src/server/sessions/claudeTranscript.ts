import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { claudeUsageRecord } from '../usage/claudeDailyUsage'
import { MAIN_THREAD, type CostContent, type CostPiece, type CostSource, type TimedCostRequest } from './costLines'

// A managed Claude session's model requests, read from Claude Code's own transcript, because Claude over
// ACP reports a running cost and no tokens (docs/managed-agents/cost-lines.md). Only sizes and names
// leave this module: never the text, tool input, or output it reads.

const ACORN_CONTEXT = /<acorn-context\b[\s\S]*?<\/acorn-context>/g
// shortcut: an image counts as about 1,600 tokens whatever its size. Read its dimensions if images
// turn out to carry real spend.
const IMAGE_CHARS = 6_400

type Json = Record<string, unknown>
const asObject = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null
const blocksOf = (content: unknown): Json[] =>
  typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : Array.isArray(content)
      ? content.flatMap((block) => {
          const object = asObject(block)
          return object ? [object] : []
        })
      : []
const textChars = (content: unknown): number =>
  blocksOf(content).reduce(
    (total, block) =>
      total +
      (typeof block.text === 'string'
        ? block.text.length
        : block.type === 'image'
          ? IMAGE_CHARS
          : JSON.stringify(block).length),
    0,
  )

/**
 * One thread's requests, from its JSONL. A response spans one record per content block, each with the
 * response's usage, so records are joined by message ID and request ID and the last one's usage wins,
 * as `deduplicateClaudeUsage` does. `toolThreads` learns the thread of each tool call, which names a
 * subagent's parent. `prompt` is the piece the thread's own user text is: `you` for the session, and
 * `startup` for a subagent, whose prompt its parent wrote.
 */
function claudeThreadRequests(
  content: string,
  thread: string,
  toolThreads: Map<string, string>,
  prompt: CostPiece,
): TimedCostRequest[] {
  type Building = TimedCostRequest & { calls: Array<{ tool: string; chars: number }> }
  const requests: Building[] = []
  const byKey = new Map<string, Building>()
  const toolNames = new Map<string, string>()
  const calls = new Set<string>()
  let added: CostContent[] = []
  let compacted = false
  const text = (value: string, meta: boolean) => {
    if (meta) return added.push({ piece: 'other', chars: value.length })
    let context = 0
    for (const match of value.matchAll(ACORN_CONTEXT)) context += match[0].length
    if (context) added.push({ piece: 'acorn-context', chars: context })
    if (value.length > context)
      added.push({ piece: prompt === 'you' || !requests.length ? prompt : 'other', chars: value.length - context })
  }

  for (const line of content.split('\n')) {
    // The request blobs hold whole prompts and are the bulk of the file, and nothing here reads them.
    if (!line || line.startsWith('{"type":"api-request')) continue
    let root: Json | null
    try {
      root = asObject(JSON.parse(line))
    } catch {
      continue
    }
    // A subagent's records once sat in the session's own file. They are read from the subagent's.
    if (!root || (thread === MAIN_THREAD && root.isSidechain === true)) continue
    const usage = claudeUsageRecord(root)
    if (usage) {
      const key = usage.messageId && usage.requestId ? `${usage.messageId}\0${usage.requestId}` : null
      let request = key ? byKey.get(key) : undefined
      if (!request) {
        request = {
          thread,
          model: usage.model,
          at: usage.timestamp,
          uncached: 0,
          cacheWrite: 0,
          cacheRead: 0,
          output: 0,
          added,
          calls: [],
          compacted,
        }
        requests.push(request)
        if (key) byKey.set(key, request)
        added = []
        compacted = false
      }
      request.uncached = usage.inputTokens
      request.cacheWrite = usage.cacheWriteTokens
      request.cacheRead = usage.cacheReadTokens
      request.output = usage.outputTokens
      for (const block of blocksOf(asObject(root.message)?.content)) {
        if (block.type !== 'tool_use' || typeof block.id !== 'string' || calls.has(block.id)) continue
        const name = typeof block.name === 'string' ? block.name : 'unknown'
        calls.add(block.id)
        toolNames.set(block.id, name)
        toolThreads.set(block.id, thread)
        request.calls.push({ tool: name, chars: JSON.stringify(block.input ?? {}).length })
      }
    } else if (root.type === 'user') {
      const message = asObject(root.message)
      if (root.isCompactSummary === true) {
        added.push({ piece: 'compaction', chars: textChars(message?.content) })
        compacted = true
        continue
      }
      for (const block of blocksOf(message?.content)) {
        if (block.type === 'text' && typeof block.text === 'string') text(block.text, root.isMeta === true)
        else if (block.type === 'tool_result')
          added.push({
            piece: 'tool',
            tool: toolNames.get(String(block.tool_use_id)) ?? 'unknown',
            chars: textChars(block.content),
          })
        else if (block.type === 'image') added.push({ piece: 'other', chars: IMAGE_CHARS })
      }
    } else if (root.type === 'attachment' && Array.isArray(root.rendered)) {
      // Hook output, reminders, and the like that Claude Code adds to the prompt.
      const chars = root.rendered.reduce<number>((total, part) => total + textChars(asObject(part)?.content), 0)
      if (chars) added.push({ piece: 'other', chars })
    } else if (root.type === 'system' && root.subtype === 'compact_boundary') compacted = true
  }
  return requests
}

const readOrNull = (path: string) => readFile(path, 'utf8').catch(() => null)
const parseObject = (text: string | null): Json | null => {
  try {
    return text === null ? null : asObject(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * The session's transcript under `<home>/projects/<cwd slug>/<ref>.jsonl`, and each subagent's beside
 * it in `<ref>/subagents/agent-*.jsonl`. A subagent's `.meta.json` names its `toolUseId`, which is
 * Acorn's `AgentSubagent.id`, so a subagent's thread is that ID. Null when the transcript is gone:
 * Claude Code deletes it after 30 days by default.
 */
export async function readClaudeTranscript(home: string, ref: string): Promise<CostSource | null> {
  const projects = join(home, 'projects')
  for (const folder of await readdir(projects, { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory()) continue
    const main = await readOrNull(join(projects, folder.name, `${ref}.jsonl`))
    if (main === null) continue
    const toolThreads = new Map<string, string>()
    const requests = claudeThreadRequests(main, MAIN_THREAD, toolThreads, 'you')
    const subagentsDir = join(projects, folder.name, ref, 'subagents')
    const subagents: Array<{ id: string; role: string }> = []
    for (const name of (await readdir(subagentsDir).catch(() => [])).sort()) {
      if (!name.endsWith('.meta.json')) continue
      const meta = parseObject(await readOrNull(join(subagentsDir, name)))
      const content = await readOrNull(join(subagentsDir, name.replace(/\.meta\.json$/, '.jsonl')))
      if (typeof meta?.toolUseId !== 'string' || content === null) continue
      const role = typeof meta.agentType === 'string' ? meta.agentType : 'subagent'
      subagents.push({ id: meta.toolUseId, role })
      requests.push(...claudeThreadRequests(content, meta.toolUseId, toolThreads, 'startup'))
    }
    // Parents resolve once every thread is read, because a nested subagent's spawning call is in another
    // subagent's file.
    const threads = new Map(
      subagents.map(({ id, role }) => [id, { parent: toolThreads.get(id) ?? MAIN_THREAD, role }] as const),
    )
    return { requests, threads }
  }
  return null
}
