import { expect, it } from 'vitest'
import type { SpawnSpec } from './procSpawn'
import { spawnInWorker } from './procWorkerClient'

const spec = (script: string): SpawnSpec => ({
  file: 'sh',
  args: ['-c', script],
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? '' },
  timeoutMs: 10_000,
  maxOutputBytes: 1 << 20,
  killGraceMs: 200,
})

it('runs a child on the worker thread and hands back its output, live chunks, and pid', async () => {
  const chunks: string[] = []
  const pids: (number | undefined)[] = []
  const run = spawnInWorker(spec('printf hello'), {
    onStdout: (text) => chunks.push(text),
    onPid: (pid) => pids.push(pid),
  })
  // Null would mean the spawn fell back to this thread, which is the case the worker exists to avoid.
  expect(run).not.toBeNull()
  expect(await run).toMatchObject({ code: 0, stdout: 'hello', spawnError: null })
  expect(chunks.join('')).toBe('hello')
  expect(pids).toEqual([expect.any(Number)])
})

it('kills a child whose caller aborts', async () => {
  const controller = new AbortController()
  const run = spawnInWorker(spec('sleep 30'), { signal: controller.signal })
  controller.abort()
  expect(await run).toMatchObject({ aborted: true, code: null })
})

it('says a missing binary could not start', async () => {
  expect(await spawnInWorker({ ...spec(''), file: 'acorn-no-such-binary' }, {})).toMatchObject({ spawnError: 'ENOENT' })
})
