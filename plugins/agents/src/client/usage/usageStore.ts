import { createSignal, type Accessor } from 'solid-js'
import { latestSignal, type ClientScheduleContribution } from '@acorn/plugin-api/client'
import type { AgentUsageSnapshot } from '../../shared/usage'
import { agentUsageClient, type AgentUsageClient } from './usageClient'

// Matches the Node's snapshot lifetime (`createAgentUsageService`). A Claude probe starts the CLI
// and takes several seconds per account, so a shorter poll costs more than a fresher number is worth.
// A client schedule rather than a timer of its own, so a hidden window starts no probe and a saturated
// machine waits longer between them (docs/schedules.md § Under load).
const POLL_MS = 15 * 60_000

export type AgentUsageStore = {
  snapshot: Accessor<AgentUsageSnapshot | null>
  loading: Accessor<boolean>
  refreshing: Accessor<boolean>
  refreshingProviderId: Accessor<string | null>
  error: Accessor<string>
  init(): () => void
  /** The schedule's read, which asks only while something on screen shows usage. */
  poll(): Promise<void>
  ensure(): Promise<void>
  refresh(): Promise<void>
  refreshProvider(providerId: string): Promise<void>
}

export function createAgentUsageStore(client: AgentUsageClient): AgentUsageStore {
  const [snapshot, setSnapshot] = createSignal<AgentUsageSnapshot | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [refreshing, setRefreshing] = createSignal(false)
  const [refreshingProviderId, setRefreshingProviderId] = createSignal<string | null>(null)
  const [error, setError] = createSignal('')
  let consumers = 0
  const usageRead = latestSignal()

  const load = async (force: boolean, providerId?: string): Promise<void> => {
    if (force && refreshing()) return
    const signal = usageRead.next()
    if (force) {
      setRefreshing(true)
      setRefreshingProviderId(providerId ?? null)
    } else if (!snapshot()) setLoading(true)
    setError('')
    try {
      const result = await (providerId ? client.refreshProvider(providerId) : force ? client.refresh() : client.read())
      if (!signal.aborted) setSnapshot(result)
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'Agent usage could not be loaded.')
    } finally {
      if (force) {
        setRefreshing(false)
        setRefreshingProviderId(null)
      }
      if (!signal.aborted) {
        setLoading(false)
      }
    }
  }

  return {
    snapshot,
    loading,
    refreshing,
    refreshingProviderId,
    error,
    init() {
      consumers += 1
      if (consumers === 1) void load(false)
      let active = true
      return () => {
        if (!active) return
        active = false
        consumers = Math.max(0, consumers - 1)
      }
    },
    poll: () => (consumers ? load(false) : Promise.resolve()),
    ensure: () => (snapshot() ? Promise.resolve() : load(false)),
    refresh: () => load(true),
    refreshProvider: (providerId) => load(true, providerId),
  }
}

export const agentUsageStore = createAgentUsageStore(agentUsageClient)

export const agentUsageScheduleContribution: ClientScheduleContribution = {
  id: 'agents.usage',
  intervalMs: POLL_MS,
  run: () => agentUsageStore.poll(),
}
