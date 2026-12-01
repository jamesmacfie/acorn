import { randomUUID } from 'node:crypto'
import type { AgentSession, AgentTurn } from '../../contract/wire.ts'
import type { AgentStore } from './store'
import { renderSessionConversation } from './sessionReference'

export const agentTurnInputText = (turn: AgentTurn): string =>
  turn.input
    .flatMap((part) => {
      if (part.type === 'text') return [part.text]
      if (part.type === 'file') return [`@${part.path}`]
      if (part.type === 'context') return [`[Context: ${part.label}]`]
      return [`[Attachment: ${part.attachmentId}]`]
    })
    .join('\n\n')

/** `instruction` opens the copy, for the agent to read before the history. Without `history` the part
 *  holds only the instruction, for a handoff the person sent without the copy. */
export async function buildForkContext(
  store: AgentStore,
  source: AgentSession,
  instruction?: string,
  history = true,
): Promise<Extract<AgentTurn['input'][number], { type: 'context' }>> {
  const snapshotContent = history
    ? [
        ...(instruction ? [instruction, ''] : []),
        'This is an explicit Acorn context-copy fork, not provider-native history.',
        'The provider has not seen this snapshot until it is included with a new turn.',
        '',
        renderSessionConversation(await store.exportSnapshot(source.id)).text,
      ].join('\n')
    : (instruction ?? '')
  return {
    type: 'context',
    contextId: randomUUID(),
    label: `History copied from ${source.title}`,
    content: snapshotContent,
    source: 'agents',
    resourceId: source.id,
    provenance: `Managed session ${source.id}, events through sequence ${source.lastEventSeq}`,
    deepLink: { pane: 'agents', intent: { sessionId: source.id } },
    byteSize: Buffer.byteLength(snapshotContent, 'utf8'),
    estimatedTokens: Math.ceil(Buffer.byteLength(snapshotContent, 'utf8') / 4),
    freshness: 'cached',
    sensitivity: 'workspace',
    capturedAt: Date.now(),
  }
}
