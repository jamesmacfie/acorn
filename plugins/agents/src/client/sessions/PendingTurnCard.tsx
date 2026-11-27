import { Show } from 'solid-js'
import { Card, Inline, Spinner, Stack, Text } from '@acorn/plugin-api/ui'
import AgentMarkdown from './ManagedAgentMarkdown'
import type { PendingTurn } from '../composer/pendingTurns'

/** A sent message the Node hasn't drawn yet, shaped like the message card that replaces it. */
export default function PendingTurnCard(props: { entry: PendingTurn; taskId: string }) {
  return (
    <Card pad="sm" stripe="accent">
      <Stack gap="row">
        <Inline>
          <Text emphasis="eyebrow">You</Text>
          <Spinner size="sm" label="Sending" />
          <Text emphasis="eyebrow">Sending…</Text>
        </Inline>
        <Show when={props.entry.text}>
          <AgentMarkdown text={props.entry.text} taskId={props.taskId} />
        </Show>
        <Show when={props.entry.attachments.length}>
          <Text emphasis="muted" wrap>
            {props.entry.attachments.map((attachment) => attachment.filename).join(', ')}
          </Text>
        </Show>
      </Stack>
    </Card>
  )
}
