// "Shared to #billing in Slack" in the composer of a session Slack started, because what's typed there
// posts to the thread (docs/integrations/slack/conversation-rules.md § Mirroring).
import { createQuery } from '@tanstack/solid-query'
import { Show } from 'solid-js'
import { Text } from '@acorn/plugin-api/ui'
import { fetchSharedTo } from './slackClient'

// Built outside the component on purpose. The query cache keeps an entry's last `queryFn` for a day
// after its composer unmounts, and a closure made inside the component would keep that composer's
// whole session view alive with it, one per session ever opened.
const sharedToOptions = (sessionId: string) => ({
  queryKey: ['slack', 'shared', sessionId],
  queryFn: () => fetchSharedTo(sessionId),
  staleTime: 60_000,
})

export function SlackComposerNote(props: { taskId: string; sessionId: string }) {
  const shared = createQuery(() => sharedToOptions(props.sessionId))
  return <Show when={shared.data?.sharedTo}>{(place) => <Text emphasis="muted">Shared to {place()}</Text>}</Show>
}
