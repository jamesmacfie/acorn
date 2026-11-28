import type { QueryClient } from '@tanstack/solid-query'
import { onPluginFrame } from '@acorn/plugin-api/client'
import { managedAgentApi } from './managedClient'

const spawnedTurnsRoot = ['agents', 'spawned-turns'] as const

/** The finished turns of every session spawned under `sessionId`, for the header's cost split. Built
 *  here and not in the pane, so the cached query holds no closure over the view that read it. */
export const spawnedTurnsOptions = (sessionId: string) => ({
  queryKey: [...spawnedTurnsRoot, sessionId],
  queryFn: ({ signal }: { signal?: AbortSignal }) => managedAgentApi.spawnedTurns(sessionId, signal),
})

/** Reads the spawned turns again whenever any turn's facts are recorded. Only a mounted query refetches,
 *  so this is one small read per open pane per finished turn. Returns the unsubscribe. */
export const followSpawnedTurns = (queryClient: QueryClient): (() => void) =>
  onPluginFrame('agents', 'plugin:agents:turn-facts', () => {
    void queryClient.invalidateQueries({ queryKey: spawnedTurnsRoot })
  })
