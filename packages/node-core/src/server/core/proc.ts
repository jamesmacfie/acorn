// The process broker. See docs/security/process-and-paths.md § Process, path, and configuration controls for the
// guarantee this gives every caller.
import { basename } from 'node:path'
import { childEnv } from '../taskEnv'
import { emitEvent, measure } from '../telemetry/collector'
import { spawnsReady } from './loginShellPath'
import { lowerPriority } from './priority'
import type { ProcResult, SpawnHooks, SpawnSpec } from './procSpawn'

// Per stream, not combined: matches the cap plugins/http already enforces on command variables.
export const DEFAULT_MAX_OUTPUT_BYTES = 1 << 20
export const DEFAULT_TIMEOUT_MS = 30_000
// SIGTERM lets a shell run its traps and a compose stack stop its containers; SIGKILL after this stops a
// process that ignores it from wedging the caller forever.
export const KILL_GRACE_MS = 2_000

export type ProcSpec = {
  file: string
  args?: readonly string[]
  // Required, and required to be absolute by the callers that have a worktree: an inherited cwd is how a
  // task-scoped command ends up running against the wrong checkout.
  cwd: string
  // Merged over the allowlisted base. Callers pass buildSessionEnv() output here; applying childEnv twice
  // is idempotent.
  env?: Record<string, string>
  // Exact names or `PREFIX_*` globs to carry over from the parent environment in addition to the base
  // allowlist. Use for tool configuration (DOCKER_HOST, GIT_*), never for credentials.
  passthrough?: readonly string[]
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
  stdin?: string
  // `latin1` maps each stdout byte to one character, for a caller that slices binary output by byte
  // counts, such as `git cat-file --batch`. Defaults to UTF-8.
  stdoutEncoding?: 'utf8' | 'latin1'
  // Live output, chunk by chunk, for a caller that streams a tail while the command runs. Off by
  // default: the collected, capped result is still what `runProcess` resolves with, and a chunk sent
  // here is a copy, not a replacement. Text is decoded across chunk boundaries, so a multi-byte
  // character split by a pipe read arrives whole. Chunks keep coming after the output cap is reached,
  // because a tail is what a reader watches and the cap is about how much is kept.
  onStdout?: (text: string) => void
  onStderr?: (text: string) => void
  // How long a group member gets between SIGTERM and SIGKILL. Overridable mainly so the escalation path
  // can be tested deterministically under load: a 2s default plus scheduling makes a full-suite run flaky,
  // and loosening the assertion instead would be testing nothing.
  killGraceMs?: number
  // `background` runs the child at a lower CPU priority than the default, for work nobody is waiting on:
  // a poll, or a read that feeds a dashboard. Leave it `interactive` for anything a person waits for.
  priority?: 'interactive' | 'background'
}

export type { ProcResult } from './procSpawn'

// Which parent variables a child may see. Everything not named here is absent, including every ACORN_*
// token the node injects into its own process and every secret binding.
export function brokerEnv(
  spec: Pick<ProcSpec, 'env' | 'passthrough'>,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out = childEnv(parent)
  for (const rule of spec.passthrough ?? []) {
    if (rule.endsWith('*')) {
      const prefix = rule.slice(0, -1)
      // A bare '*' would copy the whole parent environment, secrets included, which would quietly restore
      // the behaviour this allowlist exists to remove. Refuse it rather than trust that no caller writes
      // it.
      if (!prefix) throw new Error("brokerEnv passthrough must name a prefix; a bare '*' would defeat the allowlist.")
      for (const [key, value] of Object.entries(parent)) if (key.startsWith(prefix) && value) out[key] = value
    } else {
      const value = parent[rule]
      if (value) out[rule] = value
    }
  }
  return { ...out, ...spec.env }
}

// Every spawn, as one histogram, and one event for each of the two ways a spawn ends badly without
// throwing. `git.ts` times its own spawns as well, because "how long does git take" and "how long
// does this node spend starting children" are different questions and the git one is the one a
// reader asks first.
//
// The label is the binary's base name, never the path a caller composed: a metric name and its
// labels have to be patterns, and `/opt/homebrew/bin/docker` and `/usr/local/bin/docker` are the
// same fact about the same tool (docs/telemetry/model.md § The attribute vocabulary). The owner comes off
// the ambient context, so a spawn under a plugin's route is that plugin's.
const procLabel = (file: string): string => basename(file)

// Never rejects on a non-zero exit: the exit code is data, and every current call site branches on it
// anyway. Only a programming error (bad spec) can throw.
export async function runProcess(spec: ProcSpec): Promise<ProcResult> {
  // The login-shell PATH probe, if this build started one. It runs behind the boot rather than in
  // front of it, so this is where a spawn pays for it: once, and only if it arrives first
  // (core/loginShellPath.ts). `spec.timeoutMs` covers the command, not the wait, which is why the
  // probe carries its own five-second ceiling.
  //
  // Outside the histogram below, deliberately. The first spawn of a boot can wait five seconds
  // here, and one sample of five seconds would describe every spawn after it.
  await spawnsReady()
  const label = procLabel(spec.file)
  return measure('core', 'proc.spawn', () => spawnProcess(spec, label), { file: label })
}

// Starting a child blocks the thread that asks until the child is running, and on a Mac short of memory
// that takes long enough to hold up every request behind it. So the spawn runs on a worker thread
// (./procWorker.ts), and on this one only where a build has no worker file or the worker has stopped.
// `ACORN_SPAWN_INLINE=1` keeps every spawn on this thread, for telling the two apart.
let offThread: Promise<typeof import('./procWorkerClient').spawnInWorker | null> | undefined

async function spawnProcess(spec: ProcSpec, label: string): Promise<ProcResult> {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const plain: SpawnSpec = {
    file: spec.file,
    args: [...(spec.args ?? [])],
    cwd: spec.cwd,
    env: brokerEnv(spec),
    timeoutMs,
    maxOutputBytes,
    killGraceMs: spec.killGraceMs ?? KILL_GRACE_MS,
    stdin: spec.stdin,
    stdoutEncoding: spec.stdoutEncoding,
  }
  const hooks: SpawnHooks = {
    signal: spec.signal,
    onStdout: spec.onStdout,
    onStderr: spec.onStderr,
    onPid: spec.priority === 'background' ? (pid) => lowerPriority(pid, 'background') : undefined,
  }
  offThread ??= (process.env.ACORN_SPAWN_INLINE ? Promise.reject() : import('./procWorkerClient')).then(
    (client) => client.spawnInWorker,
    () => null,
  )
  // Both halves load on the first spawn, so a boot doesn't pay for either.
  const result = await ((await offThread)?.(plain, hooks) ?? (await import('./procSpawn')).spawnCaptured(plain, hooks))
  // Events rather than attributes on the histogram: both are rare, both are worth seeing one at a
  // time, and neither belongs in a distribution.
  if (result.timedOut) emitEvent('core', 'proc.timeout', { seam: 'proc.spawn', file: label, 'timeout.ms': timeoutMs })
  if (result.truncated)
    emitEvent('core', 'proc.truncated', { seam: 'proc.spawn', file: label, 'max.bytes': maxOutputBytes })
  return result
}

export class ProcessError extends Error {
  constructor(
    readonly result: ProcResult,
    message: string,
  ) {
    super(message)
    this.name = 'ProcessError'
  }
}

// For the majority of call sites, which want stdout or an exception. `stderr` is truncated in the message
// because it can be long, and because a failing command's stderr is the one place a credential passed on
// a command line would surface.
export async function runProcessOrThrow(
  spec: ProcSpec,
  allowedExitCodes: readonly number[] = [0],
): Promise<ProcResult> {
  const result = await runProcess(spec)
  if (result.spawnError) throw new ProcessError(result, `${spec.file}: ${result.spawnError}`)
  if (result.timedOut)
    throw new ProcessError(result, `${spec.file} timed out after ${spec.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`)
  if (result.aborted) throw new ProcessError(result, `${spec.file} aborted`)
  if (result.truncated) {
    throw new ProcessError(
      result,
      `${spec.file} produced more than ${spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES} bytes of output`,
    )
  }
  if (result.code === null || !allowedExitCodes.includes(result.code)) {
    throw new ProcessError(
      result,
      `${spec.file} exited ${result.code ?? result.signal}: ${result.stderr.trim().slice(0, 500)}`,
    )
  }
  return result
}
