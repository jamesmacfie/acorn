import { execFile } from 'node:child_process'
import { availableParallelism, loadavg } from 'node:os'
import type { WsServerFrame } from '@acorn/protocol/ws.ts'

// Whether the whole machine is saturated, read once for the Node. The windows slow their background
// clocks while it is (docs/schedules.md § Under load), and the telemetry sampler gauges the same swap
// reading rather than starting its own `sysctl` (./runtimePressure.ts).

// Two runnable threads per core, or nine tenths of swap in use, is where a click starts queueing
// behind every other process on the machine.
const LOAD_PER_CPU = 2
const SWAP_FULL = 0.9
// Reading swap spawns a process, so it's read far less often than the load.
const SWAP_EVERY_MS = 60_000
// The frame is a lease rather than an edge. A window that joins late or misses one catches up within
// one interval, and one that stops hearing it goes back to its own pace (client-core
// infra/node/hostPressure.ts).
const LEASE_EVERY_MS = 10_000

export type SwapUsage = { used: number; total: number }

const UNITS: Record<string, number> = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 }

/** `total = 11264.00M  used = 10159.12M ...` from `sysctl -n vm.swapusage`, in bytes. */
export function parseSwapUsage(text: string): SwapUsage | null {
  const bytes = (key: string) => {
    const match = new RegExp(`${key} = ([\\d.]+)([KMGT])`).exec(text)
    return match ? Math.round(Number(match[1]) * UNITS[match[2]!]!) : null
  }
  const used = bytes('used')
  const total = bytes('total')
  return used === null || total === null ? null : { used, total }
}

let swap: { at: number; reading: Promise<SwapUsage | null> } | null = null

/** Swap in use and its current size, or null where it can't be read. One `sysctl` a minute however
 *  many callers ask. */
export function readSwap(): Promise<SwapUsage | null> {
  const now = Date.now()
  if (swap && now - swap.at < SWAP_EVERY_MS) return swap.reading
  const reading: Promise<SwapUsage | null> =
    process.platform !== 'darwin'
      ? Promise.resolve(null)
      : new Promise((resolve) =>
          execFile('sysctl', ['-n', 'vm.swapusage'], { timeout: 2_000 }, (error, stdout) =>
            resolve(error ? null : parseSwapUsage(stdout)),
          ),
        )
  swap = { at: now, reading }
  return reading
}

export const hostSaturated = (load: number, cpus: number, swapUsage: SwapUsage | null): boolean =>
  load / Math.max(1, cpus) >= LOAD_PER_CPU || (!!swapUsage?.total && swapUsage.used / swapUsage.total >= SWAP_FULL)

/** Owned by the WebSocket hub, since the frame only has its sockets to reach (../transport/wsHub.ts). */
export function watchHostPressure(broadcast: (frame: WsServerFrame) => void): () => void {
  const timer = setInterval(() => {
    void readSwap().then((swapUsage) => {
      if (hostSaturated(loadavg()[0]!, availableParallelism(), swapUsage)) broadcast({ channel: 'host:pressure' })
    })
  }, LEASE_EVERY_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}
