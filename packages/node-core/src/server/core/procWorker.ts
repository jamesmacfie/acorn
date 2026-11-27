// The spawn worker: runs the broker's children off the Node's main thread (./proc.ts says why). One
// message starts a child, and another with the same id aborts it. Run from source in tests and in dev,
// so its imports carry their `.ts`.
import { parentPort } from 'node:worker_threads'
import { spawnCaptured, type SpawnSpec } from './procSpawn.ts'

type Start = { id: number; spec: SpawnSpec; live: [out: boolean, err: boolean]; aborted: boolean }
type Abort = { id: number; abort: true }

const port = parentPort!
const aborts = new Map<number, AbortController>()

port.on('message', (message: Start | Abort) => {
  const { id } = message
  if ('abort' in message) return void aborts.get(id)?.abort()
  const controller = new AbortController()
  if (message.aborted) controller.abort()
  aborts.set(id, controller)
  spawnCaptured(message.spec, {
    signal: controller.signal,
    onPid: (pid) => port.postMessage({ id, pid }),
    onStdout: message.live[0] ? (text) => port.postMessage({ id, out: text }) : undefined,
    onStderr: message.live[1] ? (text) => port.postMessage({ id, err: text }) : undefined,
  })
    .then(
      (result) => port.postMessage({ id, result }),
      (error: unknown) => port.postMessage({ id, error: error instanceof Error ? error.message : String(error) }),
    )
    .finally(() => aborts.delete(id))
})
