import { Badge } from 'acorn-plugin-sdk/remote'
import { Show } from 'solid-js'
import { estimateSessionCost, sessionCacheUsage, type SessionCostEstimate } from './sessionCost'
import { sessionCacheLabel, sessionCostLabel } from './sessionCostLabel'
import type { SessionHeaderProps } from './sessionHeaderContract'

const label = (cost: SessionCostEstimate) => sessionCostLabel(cost.amountUsd, cost.source === 'estimated')

// A readout, so a `Badge` and not a `Chip`, which is the kit's interactive node. Its explanation is
// the badge's styled tip.
export function SessionCostBadge(props: SessionHeaderProps) {
  const own = () => estimateSessionCost(props)
  // Null when nothing was spawned. Spawned turns carry their own counts, whatever the provider.
  const spawned = () =>
    props.subagentTurns?.length
      ? estimateSessionCost({
          ...props,
          tokenAccounting: 'per-turn',
          costAccounting: 'per-turn',
          turns: props.subagentTurns,
        })
      : null
  return (
    <Show when={own()}>
      {(value) => {
        // Accessors, because this callback runs once while each new turn changes the numbers.
        const total = (): SessionCostEstimate => {
          const sub = spawned()
          if (!sub) return value()
          return {
            amountUsd: value().amountUsd + sub.amountUsd,
            source: value().source === 'estimated' || sub.source === 'estimated' ? 'estimated' : 'provider',
          }
        }
        const tip = () => {
          const source =
            total().source === 'estimated'
              ? 'Estimated from the tokens used and the prices in Limits and cost. Your bill may differ.'
              : 'Session cost reported by the provider.'
          const cache = sessionCacheUsage(props)
          const explanation = cache ? `${source} ${sessionCacheLabel(cache)}` : source
          if (!props.subagentTurns?.length) return explanation
          const sub = spawned()
          return `This session: ${label(value())}\nSubagent sessions: ${sub ? label(sub) : 'unknown'}\n\n${explanation}`
        }
        return (
          <Badge size="xs" tip={tip()}>
            {label(total())}
          </Badge>
        )
      }}
    </Show>
  )
}
