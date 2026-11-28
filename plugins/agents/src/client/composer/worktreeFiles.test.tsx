import { render } from 'solid-js/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

const readJson = vi.fn(async (_path: string): Promise<unknown> => ['src/a.ts'])
vi.mock('@acorn/plugin-api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@acorn/plugin-api/client')>()),
  readJson: (path: string) => readJson(path),
}))

const { useWorktreeFiles } = await import('./worktreeFiles')

const disposers: (() => void)[] = []
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  readJson.mockClear()
})

// One composer's reader, under the given client, the way a session switch mounts a fresh composer.
const reader = (client: QueryClient) => {
  let files!: ReturnType<typeof useWorktreeFiles>
  const Probe = () => {
    files = useWorktreeFiles(() => 't1')
    return null
  }
  disposers.push(
    render(
      () => (
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>
      ),
      document.createElement('div'),
    ),
  )
  return files
}

describe('the worktree file list', () => {
  it('is not read until it is wanted, and a second composer on the task reads the cached list', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
    const first = reader(client)
    await Promise.resolve()
    expect(readJson).not.toHaveBeenCalled()

    first.want()
    await vi.waitFor(() => expect(first.paths()).toEqual(['src/a.ts']))
    const second = reader(client)
    second.want()
    await Promise.resolve()
    expect(second.paths()).toEqual(['src/a.ts'])
    expect(readJson.mock.calls).toEqual([['/v1/p/editor/tasks/t1/editor/files']])
  })
})
