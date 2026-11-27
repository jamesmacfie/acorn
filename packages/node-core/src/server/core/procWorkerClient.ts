// The main thread's side of the spawn worker (./procWorker.ts). Loaded on the first spawn, not at boot.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ProcResult, SpawnHooks, SpawnSpec } from './procSpawn'

type Reply = { id: number } & (
  | { pid: number | undefined }
  | { out: string }
  | { err: string }
  | { result: ProcResult }
  | { error: string }
)
type Waiting = {
  spec: SpawnSpec
  hooks: SpawnHooks
  started?: true
  resolve: (result: ProcResult) => void
  reject: (error: Error) => void
}

const waiting = new Map<number, Waiting>()
let seq = 0
// Undefined until the first spawn, and null once there is no worker to use: this build has no worker
// file, or the worker stopped. A stopped worker isn't started again, since whatever stopped it would.
let worker: Worker | null | undefined

function startWorker(): Worker | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = import.meta.url.endsWith('.ts')
    ? [join(here, 'procWorker.ts')]
    : [join(here, 'proc-worker.js'), join(here, '..', 'proc-worker.js')]
  const entry = candidates.find(existsSync)
  if (!entry) return null
  let started: Worker
  try {
    // No inherited flags: a parent started with `--eval` or `--input-type` passes on ones a worker refuses.
    started = new Worker(entry, { execArgv: [] })
  } catch {
    // A runtime that refuses worker threads still gets its spawns, on the caller's thread.
    return null
  }
  // Held open only while a child is running: a one-shot command has to wait for its answer, and the
  // Node's exit must not wait on a thread that only waits for work.
  started.unref()
  started.on('message', (reply: Reply) => {
    const held = waiting.get(reply.id)
    if (!held) return
    if ('pid' in reply) {
      held.started = true
      return held.hooks.onPid?.(reply.pid)
    }
    if ('out' in reply) return held.hooks.onStdout?.(reply.out)
    if ('err' in reply) return held.hooks.onStderr?.(reply.err)
    waiting.delete(reply.id)
    if (!waiting.size) started.unref()
    if ('result' in reply) held.resolve(reply.result)
    else held.reject(new Error(reply.error))
  })
  // A command the worker never started runs on this thread instead, so a worker that can't start costs
  // nothing but the thread. One it did start is still running with nothing left to reap it, so its
  // caller hears that it could not be followed, the way it hears that a binary is missing.
  const lost = (): void => {
    worker = null
    for (const [id, held] of waiting) {
      waiting.delete(id)
      if (!held.started) {
        void import('./procSpawn')
          .then((spawn) => spawn.spawnCaptured(held.spec, held.hooks))
          .then(held.resolve, held.reject)
        continue
      }
      held.resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
        spawnError: 'The spawn worker stopped.',
      })
    }
  }
  started.once('error', lost)
  started.once('exit', lost)
  return started
}

/** Run one child on the worker thread, or answer null when this spawn has to run on the caller's. */
export function spawnInWorker(spec: SpawnSpec, hooks: SpawnHooks): Promise<ProcResult> | null {
  if (worker === undefined) worker = startWorker()
  const thread = worker
  if (!thread) return null
  const id = ++seq
  return new Promise((resolve, reject) => {
    const abort = (): void => thread.postMessage({ id, abort: true })
    const done = (): void => hooks.signal?.removeEventListener('abort', abort)
    waiting.set(id, {
      spec,
      hooks,
      resolve: (result) => (done(), resolve(result)),
      reject: (error) => (done(), reject(error)),
    })
    thread.ref()
    thread.postMessage({ id, spec, live: [!!hooks.onStdout, !!hooks.onStderr], aborted: !!hooks.signal?.aborted })
    hooks.signal?.addEventListener('abort', abort, { once: true })
  })
}
