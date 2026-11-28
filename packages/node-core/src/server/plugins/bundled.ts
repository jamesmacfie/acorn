import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { resolveInRoot } from '../core/fs'
import { pluginDir, pluginInstallRoot, sweepDebris } from './installer'
import { PLUGIN_API_MAJOR, readPluginManifestResult, speaksApiVersion, type PluginManifest } from './manifest'
import {
  appOwnedPluginIds,
  forgetBundledPlugin,
  markBundledPluginInstalled,
  markPluginUserManaged,
  readBundledPluginState,
} from './bundledState'
import { createLogger } from '../telemetry/logger'
import {
  MAX_PLUGIN_FILE_BYTES,
  MAX_PLUGIN_PACKAGE_BYTES,
  MAX_PLUGIN_PACKAGE_DEPTH,
  MAX_PLUGIN_PACKAGE_ENTRIES,
  pluginDirectoryEntries,
  streamPluginFile,
  visitPluginFile,
} from './packageFiles'

const log = createLogger('plugins')

export type BundledPluginReconcileResult = {
  installed: string[]
  updated: string[]
  preserved: string[]
  removed: string[]
  /** App-owned packages the app stopped shipping, taken out of the data root. */
  retired: string[]
  failures: Array<{ id: string; reason: string }>
}

const packageFingerprint = (root: string): string => {
  const hash = createHash('sha256')
  let entries = 0
  let bytes = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_PLUGIN_PACKAGE_DEPTH) throw new Error('Bundled package exceeds its depth limit.')
    for (const entry of pluginDirectoryEntries(dir, MAX_PLUGIN_PACKAGE_ENTRIES - entries).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (++entries > MAX_PLUGIN_PACKAGE_ENTRIES) throw new Error('Bundled package exceeds its entry limit.')
      const path = join(dir, entry.name)
      const rel = relative(root, path)
      if (entry.isSymbolicLink()) throw new Error(`bundled package contains a symlink (${rel})`)
      if (entry.isDirectory()) {
        hash.update(`d\0${rel}\0`)
        walk(path, depth + 1)
        continue
      }
      if (!entry.isFile()) throw new Error(`bundled package contains an unsupported entry (${rel})`)
      visitPluginFile(root, path, Math.min(MAX_PLUGIN_FILE_BYTES, MAX_PLUGIN_PACKAGE_BYTES - bytes), (fd, stats) => {
        hash.update(`f\0${rel}\0${stats.size}\0`)
        bytes += streamPluginFile(
          fd,
          stats.size,
          Math.min(MAX_PLUGIN_FILE_BYTES, MAX_PLUGIN_PACKAGE_BYTES - bytes),
          (chunk) => hash.update(chunk),
        )
      })
    }
  }
  walk(root, 0)
  return hash.digest('hex')
}

/** Whether the package at `dir` is still the exact bundle reconciliation recorded for `id`. False for
 * anything an owner installed, edited, or built over it since. */
export function matchesBundledFingerprint(dataRoot: string, id: string, dir: string): boolean {
  const state = readBundledPluginState(dataRoot, id)
  if (state?.status !== 'installed') return false
  try {
    return packageFingerprint(dir) === state.fingerprint
  } catch {
    return false
  }
}

const packageManifest = (dir: string, expectedId: string): PluginManifest => {
  // The result form, so a bundled package that fails reconciliation names the field that broke
  // rather than saying "invalid". This sentence prints at boot and is the only account anyone gets
  // (docs/plugins/loaded-plugins.md § Failures are contained).
  const read = readPluginManifestResult(dir)
  if (!read.ok) throw new Error(read.reason)
  const manifest = read.manifest
  if (manifest.id !== expectedId)
    throw new Error(`manifest id '${manifest.id}' does not match directory '${expectedId}'`)
  if (!speaksApiVersion(manifest.apiVersion)) {
    throw new Error(`built for plugin API ${manifest.apiVersion}; this app speaks ${PLUGIN_API_MAJOR}`)
  }
  // A harness's adapter entry is a package-relative path acorn runs (docs/managed-agents/harnesses.md §
  // Harnesses), so it belongs under the same check as the code entrypoints.
  const declaredPaths = [
    manifest.node,
    manifest.client,
    manifest.migrations,
    ...manifest.contributions.harnesses.map((harness) => harness.spawn.entry),
    ...manifest.contributions.skills.map((skill) => skill.path),
  ]
  for (const declared of declaredPaths) {
    if (!declared) continue
    const path = resolveInRoot(dir, declared)
    if (!path || !existsSync(path)) throw new Error(`declared path '${declared}' is missing or escapes the package`)
  }
  return manifest
}

const place = (dataRoot: string, id: string, source: string): void => {
  const target = pluginDir(dataRoot, id)
  const root = pluginInstallRoot(dataRoot)
  const incoming = join(root, `${id}.incoming-${randomUUID().slice(0, 8)}`)
  cpSync(source, incoming, { recursive: true, errorOnExist: true, force: false })
  const displaced = existsSync(target) ? join(root, `${id}.old-${randomUUID().slice(0, 8)}`) : null
  if (displaced) renameSync(target, displaced)
  try {
    renameSync(incoming, target)
  } catch (error) {
    if (displaced) renameSync(displaced, target)
    rmSync(incoming, { recursive: true, force: true })
    throw error
  }
  if (displaced) rmSync(displaced, { recursive: true, force: true })
}

/** Written by `apps/node/scripts/build-plugin.mjs` into a package it builds straight into the data
 * root, never into `--package-root` staging. Reconciliation needs the marker to tell a developer's
 * own build from an owner-installed package (docs/plugins/loaded-plugins.md § Loaded plugins). Spelled again here
 * rather than imported, because the script is plain ESM with no build step, and one filename in two
 * places beats a build dependency between a script and this package. */
export const DEV_BUILD_MARKER = '.acorn-dev-build'

const bundledDirectories = (root: string): string[] => {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** Reconcile trusted app resources into the node-owned plugin directory before the loader scans it.
 * Unknown and owner-installed packages win. Bytes recorded as bundled, and a developer's own
 * `build:plugin` output, get updated. */
export function reconcileBundledPlugins(dataRoot: string, bundledRoot: string): BundledPluginReconcileResult {
  const result: BundledPluginReconcileResult = {
    installed: [],
    updated: [],
    preserved: [],
    removed: [],
    retired: [],
    failures: [],
  }
  sweepDebris(dataRoot)

  const shipped = bundledDirectories(bundledRoot)
  for (const id of shipped) {
    try {
      const source = join(bundledRoot, id)
      const manifest = packageManifest(source, id)
      const fingerprint = packageFingerprint(source)
      const target = pluginDir(dataRoot, id)
      const state = readBundledPluginState(dataRoot, id)

      if (state?.status === 'removed') {
        result.removed.push(id)
        continue
      }
      if (state?.status === 'user') {
        result.preserved.push(id)
        continue
      }

      if (existsSync(target)) {
        let targetFingerprint: string | null = null
        try {
          if (lstatSync(target).isDirectory() && statSync(target).isDirectory()) {
            targetFingerprint = packageFingerprint(target)
          }
        } catch {
          // An unreadable or non-directory target is not ours to replace.
        }

        // Covers the crash window after placement but before the state file write, and an owner who
        // installed the byte-identical package. Either way these are the app's exact bytes.
        if (targetFingerprint === fingerprint) {
          markBundledPluginInstalled(dataRoot, id, manifest.version, fingerprint, state?.installedAt)
          continue
        }

        // A developer's own `build:plugin` output, treated as app-owned so a newer bundled version
        // wins (docs/plugins/loaded-plugins.md § Loaded plugins). Checked before the state test, not only in the
        // no-row case, because a second dev build over an already-reconciled package leaves an
        // 'installed' row whose fingerprint has drifted. `place` replaces the directory, so the
        // marker goes with it and the package is an ordinary bundled one until the next build.
        if (existsSync(join(target, DEV_BUILD_MARKER))) {
          place(dataRoot, id, source)
          markBundledPluginInstalled(dataRoot, id, manifest.version, fingerprint, state?.installedAt)
          // Loud, like the loader's built-in-shadowing line. "The version running is not the one
          // you built" is the hardest thing to work out later.
          log.warn(`${id}: replaced a dev build in ${target} with the bundled package from ${source}`)
          result.updated.push(id)
          continue
        }

        if (!state || state.status !== 'installed' || targetFingerprint !== state.fingerprint) {
          markPluginUserManaged(dataRoot, id)
          result.preserved.push(id)
          continue
        }
        place(dataRoot, id, source)
        markBundledPluginInstalled(dataRoot, id, manifest.version, fingerprint, state.installedAt)
        result.updated.push(id)
        continue
      }

      // Removed and user-managed rows returned above. An 'installed' row with no target is an
      // interrupted placement and is safe to retry. No row means a fresh profile.
      place(dataRoot, id, source)
      markBundledPluginInstalled(dataRoot, id, manifest.version, fingerprint, state?.installedAt)
      result.installed.push(id)
    } catch (error) {
      result.failures.push({ id, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  // A package the app placed and no longer ships goes, while it's still the app's exact bytes, so a
  // plugin dropped from the roster doesn't keep loading an old copy forever. A changed copy becomes the
  // owner's. An empty roster gives nothing to compare against, so nothing is retired then.
  if (shipped.length) {
    for (const id of appOwnedPluginIds(dataRoot)) {
      if (shipped.includes(id)) continue
      try {
        const target = pluginDir(dataRoot, id)
        if (existsSync(target) && !matchesBundledFingerprint(dataRoot, id, target)) {
          markPluginUserManaged(dataRoot, id)
          result.preserved.push(id)
          continue
        }
        rmSync(target, { recursive: true, force: true })
        forgetBundledPlugin(dataRoot, id)
        result.retired.push(id)
      } catch (error) {
        result.failures.push({ id, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return result
}
