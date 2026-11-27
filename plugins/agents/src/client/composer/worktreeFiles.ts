import { createSignal } from 'solid-js'
import { createQuery } from '@tanstack/solid-query'
import { readJson } from '@acorn/plugin-api/client'
import { editorFilesRoute } from '@acorn/plugin-editor/contract/api.ts'

// Outside the hook, whose `taskId` accessor reaches the composer: the cached entry keeps its last
// `queryFn`, and must not keep a composer alive (docs/caching.md § Renderer query cache).
const worktreeFilesOptions = (taskId: string) => ({
  queryKey: ['agents', 'worktree-files', taskId],
  queryFn: () => readJson<string[]>(editorFilesRoute(taskId)),
})

/** The worktree's files, for the composer's `@` completions. The walk is a route on the editor
 *  plugin. Nothing is read until `want` is called, because the list is large on a big repository and
 *  most visits to a task never type `@`. Held in the query cache per task, because a session switch
 *  mounts a new composer and focuses it, and each one walked the whole worktree again. */
export function useWorktreeFiles(taskId: () => string) {
  const [wanted, setWanted] = createSignal(false)
  const files = createQuery(() => ({ ...worktreeFilesOptions(taskId()), enabled: wanted() }))
  return {
    want: () => setWanted(true),
    // `.data` only once there is some, because reading it on an empty cache suspends the composer.
    paths: () => (files.isPending ? [] : (files.data ?? [])),
    loading: () => files.isLoading,
    error: () => files.isError,
  }
}
