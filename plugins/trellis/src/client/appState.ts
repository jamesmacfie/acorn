import { createQuery, useQueryClient } from '@tanstack/solid-query'
import { readJson } from '@acorn/plugin-api/client'
import { appStateRoute } from '../shared/api'
import type { AppState, SavedState } from '../embed/appState'

// Outside the view, so a cached app's state doesn't keep the card or pane that last read it alive
// (docs/caching.md § Renderer query cache).
const savedStateOptions = (nodeId: string, appId: string) => ({
  queryKey: ['trellis-state', nodeId, appId],
  queryFn: async () => (await readJson<{ state: AppState }>(appStateRoute(appId), { nodeId })).state,
  // Views of this window write the cache themselves; another window's ticks arrive on the next open.
  staleTime: Infinity,
})

/** The saved state every view of an app in this window shares, a card and the pane at once included,
 *  kept in one query cache entry (docs/agent-built-apps.md § App state). */
export function createSavedState(nodeId: string, appId: string): SavedState {
  const queryClient = useQueryClient()
  const options = savedStateOptions(nodeId, appId)
  const query = createQuery(() => options)
  return {
    loading: () => query.isPending,
    current: () => (query.isSuccess ? query.data : undefined),
    set: (state) => queryClient.setQueryData(options.queryKey, state),
  }
}
