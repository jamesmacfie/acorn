// Per-plugin SQLite (docs/data-layer/plugin-databases.md § Plugin databases).
//
// Two reasons this is a separate function rather than a parameter on openDb:
//
//   1. Core cannot import a plugin's schema. @acorn/node-core is a lib, and a lib importing a plugin
//      breaks the "shared libraries never import a plugin" rule in tools/arch/boundaries.test.ts. So each
//      tier supplies its own chain: a built-in
//      declares the module it sits beside, a loaded package declares a confined directory in its
//      manifest. Core owns the file either way.
//   2. The handle stays in the owning plugin's closure, not on `Env`. `c.env` reaches every core and
//      plugin route, so a per-plugin DB there would be readable by all of them.
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import type { PluginStorage } from '../pluginHost/types'
import { assertPluginMigrationHistory, pluginMigrationsFolder } from './migrations'
import { drizzleOverSqlite, openSqlite } from '../storage/sqlite'
import { installPluginStoragePolicy } from './storagePolicy'
import { pluginDbFiles, securePluginDbFiles, validatePluginDbFiles } from './pluginDbFiles'

// One directory for every plugin DB, so a backup can enumerate them without knowing the plugin list
// (docs/data-layer/backup-and-retention.md § Backup and import), and so `plugins/` stays visibly separate from core.sqlite.
export const PLUGIN_DB_DIR = 'plugins'

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]*$/

export type PluginDatabase = ReturnType<typeof drizzleOverSqlite> & {
  batch: <T extends readonly unknown[]>(statements: T) => Promise<unknown[]>
  close: () => void
}

export const pluginDbPath = (dataDir: string, plugin: string): string =>
  join(resolve(dataDir), PLUGIN_DB_DIR, `${plugin}.sqlite`)

/** The folder a loaded plugin with `permissions.node.dataFolder` may write. Backups skip it, because
 *  they copy only the databases. */
export const pluginDataFolder = (dataDir: string, plugin: string): string =>
  join(resolve(dataDir), PLUGIN_DATA_DIR, plugin)

export const PLUGIN_DATA_DIR = 'plugin-data'

/** Give a renamed built-in the database it had under its old id. Moves the files once, before
 *  anything opens either one, and does nothing when there is no old database or the new id already
 *  has one, so a fresh install and every later boot are no-ops. The write-ahead log and shared-memory
 *  files move before the database, so a crash halfway leaves the database where the next boot retries.
 *  Mixed-version path until 2027-01-09. */
export function adoptRenamedPluginDb(dataDir: string, from: string, to: string): boolean {
  const source = pluginDbPath(dataDir, from)
  const target = pluginDbPath(dataDir, to)
  if (!existsSync(source) || existsSync(target)) return false
  const sources = pluginDbFiles(source)
  const targets = pluginDbFiles(target)
  for (let index = sources.length - 1; index >= 0; index--) {
    if (existsSync(sources[index]!)) renameSync(sources[index]!, targets[index]!)
  }
  return true
}

/** Create the three exact paths an isolated plugin realm may read and write. The realm is never
 * granted the containing directory, because that would also grant every other plugin database. */
export function preparePluginDbFiles(dataDir: string, plugin: string): readonly string[] {
  if (!PLUGIN_ID_RE.test(plugin)) throw new Error(`Plugin database id must match ${PLUGIN_ID_RE.source}: '${plugin}'.`)
  const databasePath = pluginDbPath(dataDir, plugin)
  const dir = join(resolve(dataDir), PLUGIN_DB_DIR)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // The data root can be a host alias, such as /var on macOS. Its immediate plugins directory
  // must itself be a real directory, rather than a link redirecting every owned database path.
  if (!lstatSync(dir).isDirectory()) throw new Error('Plugin database directory must be a directory.')
  const fd = openSync(
    dir,
    constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error('Plugin database directory must be a directory.')
    // Windows directory handles cannot be fchmodded. Access there is governed by the data
    // root's ACL; POSIX hosts enforce owner-only permissions on the validated descriptor.
    if (process.platform !== 'win32') fchmodSync(fd, 0o700)
  } finally {
    closeSync(fd)
  }
  return securePluginDbFiles(databasePath, true)
}

export function openPluginDb(
  dataDir: string,
  plugin: string,
  options: { migrationsFolder: string; prepared?: boolean; loaded?: boolean },
): PluginDatabase {
  // The plugin id becomes a filename, so validate it here rather than trusting the caller. Same rule
  // the route registry applies to a plugin's namespace.
  if (!PLUGIN_ID_RE.test(plugin)) throw new Error(`Plugin database id must match ${PLUGIN_ID_RE.source}: '${plugin}'.`)

  const databasePath = pluginDbPath(dataDir, plugin)
  // Same hardening as openDb: the directory and the files are created privately before journal_mode,
  // because SQLite derives WAL/SHM permissions from the database file. An isolated realm receives
  // exact-file grants and therefore asks the parent to prepare them before it starts.
  if (!options.prepared) preparePluginDbFiles(dataDir, plugin)
  validatePluginDbFiles(databasePath)

  const sqlite = openSqlite(
    databasePath,
    options.loaded ? { initialize: installPluginStoragePolicy, allowBackup: false } : {},
  )
  try {
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('busy_timeout = 5000')

    // Same session and same handle as openDb (server/bindings.ts). A plugin schema may declare foreign
    // keys, and server/storage/sqlite.ts keeps enforcement off to match better-sqlite3, so no plugin gets
    // enforcement it was never written against.
    const db = drizzleOverSqlite(sqlite)
    assertPluginMigrationHistory(plugin, options.migrationsFolder, sqlite)
    // Reload rolls back registrations, not schema.
    //
    // A live reload runs the candidate's init while the previous instance is still serving, so a
    // dev-loop iteration that adds a migration applies it here, mid-process, against a second handle
    // on the same file. If that init then throws, the host restores every registration and cannot
    // un-migrate. Nothing in this system has down-migrations, so the author iterating on the plugin
    // owns the data they just reshaped.
    migrate(db, { migrationsFolder: options.migrationsFolder })
    // Don't open these files with node:fs from here on. SQLite holds POSIX locks on them, and closing
    // any descriptor to a file drops every lock this process holds on it. Without its lock on the
    // -shm file, the next process to open the database, even `sqlite3 -readonly`, resets that file.
    // This process then reads its memory map past the end of the file and dies with SIGBUS. The
    // preflight above already created the files with private modes.

    const withBatch = db as unknown as PluginDatabase
    // `.batch([...])` as a synchronous transaction, matching openDb. All-or-nothing within this file
    // only, since a transaction never spans databases (docs/data-layer/plugin-databases.md § Plugin databases).
    withBatch.batch = (async (statements: ReadonlyArray<{ run(): unknown }>) =>
      db.transaction((_tx) => statements.map((stmt) => stmt.run()))) as PluginDatabase['batch']
    withBatch.close = () => sqlite.close()
    return withBatch
  } catch (error) {
    // No caller owns this handle until the factory returns. A rejected history or failed migration
    // therefore has to close it here or reload leaves an unreachable WAL lock behind.
    try {
      sqlite.close()
    } catch {
      // Preserve the validation/migration error; it is the actionable failure.
    }
    throw error
  }
}

// The compiled tier's half of `ctx.storage`, so a built-in stops hand-rolling a lifecycle the host
// owns for loaded plugins. Same factory, filename, and hardening as the loader's binding
// (server/plugins/loader.ts). Only the chain differs: a built-in's ships with the app and resolves from
// the module that declared it, a loaded package's is confined to its own directory by its manifest.
//
// Lazy, like the loader's. Nothing touches the filesystem until the plugin's init calls open(), so
// the host can build this for every plugin in the graph and a disabled plugin creates no database.
export function builtinPluginStorage(dataDir: string, plugin: string, moduleUrl: string): PluginStorage {
  // A module URL, not a directory, because the ancestor walk starts from the plugin's own module
  // (server/plugins/migrations.ts). Checked here because fileURLToPath otherwise throws a bare "Invalid
  // URL" that names no plugin.
  if (!moduleUrl.startsWith('file:')) {
    throw new Error(
      `Plugin '${plugin}' declares migrationsModule '${moduleUrl}'; it must be that module's own import.meta.url.`,
    )
  }
  return { open: () => openPluginDb(dataDir, plugin, { migrationsFolder: pluginMigrationsFolder(plugin, moduleUrl) }) }
}
