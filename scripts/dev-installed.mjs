#!/usr/bin/env node
// Run this checkout's desktop dev build on a fresh clone of the installed app's data, so it opens the same
// Node as the installed app without touching it. docs/data-layer/data-root.md covers both folder layouts.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Runtime files the Node recreates. Worktrees stay out because tasks point at the real ones by absolute path.
// Harness accounts stay out because the dev build uses the installed folders (ACORN_AGENT_ACCOUNTS_DIR).
const SKIP = new Set(['node.lock', 'logs', 'worktrees', 'compile-cache', 'agent-accounts'])

function defaultPaths() {
  const app = join(homedir(), 'Library', 'Application Support', 'com.acorn.desktop')
  const clone = join(homedir(), '.cache', 'acorn-installed')
  // A dev build reads its custody folder from the sibling `<root>-shell`, not from the root's parent.
  return { source: join(app, 'node'), sourceCustody: app, target: join(clone, '.acorn'), targetCustody: join(clone, '.acorn-shell') }
}

function runningPid(root) {
  const lock = join(root, 'node.lock')
  const pid = existsSync(lock) ? Number(readFileSync(lock, 'utf8').trim()) : 0
  if (!pid) return 0
  try { process.kill(pid, 0); return pid } catch (error) { return error.code === 'EPERM' ? pid : 0 }
}

function clone(from, to, skip) {
  rmSync(to, { recursive: true, force: true })
  mkdirSync(to, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(from)) {
    if (skip.has(name)) continue
    // -c makes APFS clones, so even a root of many gigabytes copies in seconds and shares its blocks.
    const result = spawnSync('cp', ['-c', '-R', join(from, name), join(to, name)], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`Couldn't clone ${join(from, name)}: ${result.stderr.trim()}`)
  }
}

/** Replace the clone with a fresh copy of the installed app's Node root and custody folder. */
export function cloneInstalled(paths) {
  if (!existsSync(join(paths.source, 'node.json'))) throw new Error(`No installed Node at ${paths.source}.`)
  // Without this file the dev build makes a new key and can't open the Node's sealed keys.
  if (!existsSync(join(paths.sourceCustody, 'data.key'))) throw new Error(`No data key at ${join(paths.sourceCustody, 'data.key')}. The installed app keeps it in the keychain, which a dev build doesn't read.`)
  for (const root of [paths.source, paths.target]) {
    const pid = runningPid(root)
    if (pid) throw new Error(`A Node is running on ${root} (process ${pid}). Quit it first, because both would use the same Node identity and ports.`)
  }
  clone(paths.source, paths.target, SKIP)
  clone(paths.sourceCustody, paths.targetCustody, new Set([...SKIP, basename(paths.source)]))
  dropRefreshableConnections(join(paths.target, 'core.sqlite'))
}

// A refresh token works once, so whichever app renews a shared sign-in first signs the other one out.
// The clone drops those connections, such as the acorn account, and the dev build signs in on its own.
function dropRefreshableConnections(file) {
  if (!existsSync(file)) return
  const db = new DatabaseSync(file)
  try {
    db.exec('DELETE FROM integrations WHERE encrypted_refresh_token IS NOT NULL')
  } finally {
    db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.platform !== 'darwin') throw new Error('This script clones the macOS desktop app only.')
    const paths = defaultPaths()
    cloneInstalled(paths)
    console.error(`Cloned the installed app's data into ${dirname(paths.target)}.`)
    const run = spawnSync('pnpm', ['--filter', '@acorn/desktop', 'dev', ...process.argv.slice(2)], {
      cwd: REPO,
      stdio: 'inherit',
      // Skip MCP registration so the Claude and Codex CLIs keep pointing at the installed app.
      env: {
        ...process.env,
        ACORN_DATA_DIR: paths.target,
        ACORN_SKIP_MCP_REGISTRATION: '1',
        ACORN_AGENT_ACCOUNTS_DIR: join(paths.source, 'agent-accounts'),
      },
    })
    process.exitCode = run.status ?? 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
