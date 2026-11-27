// One bounded child process: spawn it, capture its output up to a cap, and kill its group on a deadline
// or an abort. No policy and no telemetry, so the spawn worker can import this file without the rest of
// the Node (./procWorker.ts). The broker in ./proc.ts chooses the environment and records the outcome.
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

/** Plain values only, because a spec crosses to the spawn worker as a message. */
export type SpawnSpec = {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  maxOutputBytes: number
  killGraceMs: number
  stdin?: string | undefined
  stdoutEncoding?: 'utf8' | 'latin1' | undefined
}

export type SpawnHooks = {
  signal?: AbortSignal | undefined
  onStdout?: ((text: string) => void) | undefined
  onStderr?: ((text: string) => void) | undefined
  /** The child's pid as soon as it has one, for the broker to lower its priority. */
  onPid?: ((pid: number | undefined) => void) | undefined
}

export type ProcResult = {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  // At least one stream hit maxOutputBytes. The process was not killed for it; some callers want the side
  // effect to complete and only sample the output.
  truncated: boolean
  // Set when the process could not be started at all (ENOENT for a missing binary). Distinguishing this
  // from "ran and failed" is what lets a caller say "docker is not installed".
  spawnError: string | null
}

export function spawnCaptured(spec: SpawnSpec, hooks: SpawnHooks = {}): Promise<ProcResult> {
  const { maxOutputBytes } = spec
  return new Promise((resolve) => {
    // Detached, so its own process group, so the kill below reaps grandchildren too. A `sh -c` wrapper
    // that spawns a dev server is the normal case here, not the exotic one.
    const child = spawn(spec.file, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: [spec.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: true,
    })
    hooks.onPid?.(child.pid)

    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false
    let escalation: NodeJS.Timeout | null = null

    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        // A negative pid is the whole group. Falls back to the direct child if the group is already gone
        // (ESRCH) or the platform refuses.
        if (child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch {
        try {
          child.kill(signal)
        } catch {
          // Already dead. Nothing to do.
        }
      }
    }

    const killTree = (): void => {
      signalGroup('SIGTERM')
      escalation ??= setTimeout(() => signalGroup('SIGKILL'), spec.killGraceMs)
      escalation.unref?.()
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, spec.timeoutMs)

    const abort = (): void => {
      aborted = true
      killTree()
    }
    if (hooks.signal?.aborted) abort()
    else hooks.signal?.addEventListener('abort', abort, { once: true })

    // Bytes first, decode once at the end.
    //
    // Decoding each chunk with `chunk.toString()` corrupts any multi-byte character that straddles a pipe
    // chunk boundary: a 64 KiB read can split a 3-byte character in half and each half decodes to U+FFFD.
    // Preserve partial sequences across chunks with a StringDecoder before exposing text to callers.
    //
    // Accumulating Buffers also makes the cap exact. Slicing a decoded string to a byte length cuts
    // mid-character, so the result could exceed maxOutputBytes and end in U+FFFD; slicing the byte stream
    // cannot overshoot.
    const buffers: { out: Buffer[]; err: Buffer[] } = { out: [], err: [] }
    const sizes = { out: 0, err: 0 }
    const capture = (which: 'out' | 'err', chunk: Buffer): void => {
      const remaining = maxOutputBytes - sizes[which]
      if (remaining <= 0) {
        truncated = true
        return
      }
      if (chunk.byteLength > remaining) {
        truncated = true
        buffers[which].push(chunk.subarray(0, remaining))
        sizes[which] = maxOutputBytes
        return
      }
      buffers[which].push(chunk)
      sizes[which] += chunk.byteLength
    }
    // One decoder per stream for the live callbacks, separate from the one the capture uses at the end:
    // a partial multi-byte sequence has to carry across chunks here too.
    const live = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') }
    const forward = (which: 'out' | 'err', chunk: Buffer): void => {
      const sink = which === 'out' ? hooks.onStdout : hooks.onStderr
      if (!sink) return
      const text = live[which].write(chunk)
      if (text) sink(text)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      capture('out', chunk)
      forward('out', chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      capture('err', chunk)
      forward('err', chunk)
    })

    if (spec.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // A process that exits without reading stdin gives EPIPE. Its exit code is the real answer.
      })
      child.stdin.end(spec.stdin)
    }

    const settle = (result: Omit<ProcResult, 'stdout' | 'stderr' | 'timedOut' | 'aborted' | 'truncated'>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // The SIGKILL escalation is not cleared here. The direct child exiting is exactly the case where a
      // group member that ignored SIGTERM is still alive: its parent is gone, the pipes closed, 'close'
      // fired, and clearing the timer at that moment would leave the survivor running forever, as a
      // grandchild that traps TERM shows. The timer is unref'd, so letting it run costs nothing and cannot
      // hold the process open.
      hooks.signal?.removeEventListener('abort', abort)
      resolve({
        ...result,
        stdout: decode(buffers.out, spec.stdoutEncoding),
        stderr: decode(buffers.err),
        timedOut,
        aborted,
        truncated,
      })
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      settle({ code: null, signal: null, spawnError: error.code ?? error.message })
    })
    child.on('close', (code, signal) => {
      settle({ code, signal, spawnError: null })
    })
  })
}

// Decode accumulated chunks as one stream. StringDecoder carries a partial multi-byte sequence across
// chunk boundaries, which `chunk.toString()` does not, and `.end()` is deliberately not
// called, so a sequence left incomplete by the output cap is dropped rather than flushed as U+FFFD.
// Dropping it is what keeps the result both valid UTF-8 and within maxOutputBytes.
function decode(chunks: readonly Buffer[], encoding: 'utf8' | 'latin1' = 'utf8'): string {
  const decoder = new StringDecoder(encoding)
  let out = ''
  for (const chunk of chunks) out += decoder.write(chunk)
  return out
}
