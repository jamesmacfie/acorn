import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEV_BUILD_MARKER, reconcileBundledPlugins } from './bundled'
import { bundledPluginStatePath, markPluginUserManaged, readBundledPluginState } from './bundledState'
import { installPlugin, pluginDir, uninstallPlugin } from './installer'
import { PLUGIN_API_MAJOR } from './manifest'
import { ACORN_BASELINE } from '@acorn/protocol/baseline.ts'
import { pluginDbPath } from './storage'
import { openDb } from '../bindings'
import { schema } from '../db'

let root = ''
let resources = ''

const packageAt = (parent: string, version: string, marker = version, id = 'rollbar'): string => {
  const dir = join(parent, id)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(
    join(dir, 'acorn-plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version,
      baseline: ACORN_BASELINE,
      apiVersion: PLUGIN_API_MAJOR,
      node: './dist/node.js',
    }),
  )
  writeFileSync(join(dir, 'dist/node.js'), `export default ${JSON.stringify(marker)}\n`)
  return dir
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acorn-bundled-data-'))
  resources = mkdtempSync(join(tmpdir(), 'acorn-bundled-resources-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(resources, { recursive: true, force: true })
})

describe('bundled plugin reconciliation', () => {
  it('seeds a fresh profile and records app ownership', () => {
    packageAt(resources, '1.0.0')

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ installed: ['rollbar'], failures: [] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('1.0.0')
    expect(readBundledPluginState(root, 'rollbar')).toMatchObject({ status: 'installed', version: '1.0.0' })
  })

  it('repairs missing ownership state after exact package placement', () => {
    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    rmSync(bundledPluginStatePath(root))

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ installed: [], updated: [], failures: [] })
    expect(readBundledPluginState(root, 'rollbar')).toMatchObject({ status: 'installed', version: '1.0.0' })
  })

  it('repairs a missing installed package while preserving its original installation time', () => {
    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    const before = readBundledPluginState(root, 'rollbar')
    rmSync(pluginDir(root, 'rollbar'), { recursive: true })

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ installed: ['rollbar'], failures: [] })
    expect(readBundledPluginState(root, 'rollbar')).toEqual(before)
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('1.0.0')
  })

  it('preserves a changed installed target rather than trusting its recorded fingerprint', () => {
    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    writeFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'owner changes')
    packageAt(resources, '2.0.0')

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ preserved: ['rollbar'], failures: [] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toBe('owner changes')
    expect(readBundledPluginState(root, 'rollbar')).toMatchObject({ status: 'user' })
  })

  it("updates only the app-owned package while preserving an old profile's Rollbar records", async () => {
    const db = openDb(join(root, 'core.sqlite'))
    const now = Date.now()
    await db
      .insert(schema.workspaces)
      .values({ id: 'workspace', name: 'Work', isDefault: true, sort: 0, createdAt: now, updatedAt: now })
    await db
      .insert(schema.projects)
      .values({ id: 'project', name: 'App', workspaceId: 'workspace', createdAt: now, updatedAt: now })
    await db.insert(schema.integrations).values({
      id: 'rollbar-connection',
      userId: 'owner',
      provider: 'rollbar',
      label: 'Production',
      encryptedCredentials: 'encrypted-secret',
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(schema.tasks).values({
      id: 'task',
      title: 'Checkout failed',
      origin: 'rollbar',
      projectId: 'project',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(schema.taskLinks).values({
      taskId: 'task',
      integrationId: 'rollbar-connection',
      provider: 'rollbar',
      identifier: '142',
      createdAt: now,
    })
    db.close()

    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    writeFileSync(pluginDbPath(root, 'rollbar'), 'plugin data')

    packageAt(resources, '2.0.0')
    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ updated: ['rollbar'], failures: [] })

    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('2.0.0')
    expect(readFileSync(pluginDbPath(root, 'rollbar'), 'utf8')).toBe('plugin data')
    const reopened = openDb(join(root, 'core.sqlite'))
    expect(
      await reopened
        .select({
          provider: schema.integrations.provider,
          encryptedCredentials: schema.integrations.encryptedCredentials,
        })
        .from(schema.integrations),
    ).toEqual([{ provider: 'rollbar', encryptedCredentials: 'encrypted-secret' }])
    expect(await reopened.select({ origin: schema.tasks.origin }).from(schema.tasks)).toEqual([{ origin: 'rollbar' }])
    expect(
      await reopened
        .select({ provider: schema.taskLinks.provider, identifier: schema.taskLinks.identifier })
        .from(schema.taskLinks),
    ).toEqual([{ provider: 'rollbar', identifier: '142' }])
    reopened.close()
  })

  it('keeps an uninstall sticky across restarts and bundled updates', () => {
    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    uninstallPlugin(root, 'rollbar')
    packageAt(resources, '2.0.0')

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ removed: ['rollbar'] })
    expect(existsSync(pluginDir(root, 'rollbar'))).toBe(false)
    expect(readBundledPluginState(root, 'rollbar')).toMatchObject({ status: 'removed' })
  })

  it('does not overwrite a version the owner installed themselves', async () => {
    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    const workshop = mkdtempSync(join(tmpdir(), 'acorn-bundled-override-'))
    const override = packageAt(workshop, '9.0.0', 'owner version')
    await installPlugin(root, { path: override })

    packageAt(resources, '2.0.0')
    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ preserved: ['rollbar'] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('owner version')
    expect(readBundledPluginState(root, 'rollbar')).toMatchObject({ status: 'user' })
    rmSync(workshop, { recursive: true, force: true })
  })

  it('preserves an unknown pre-existing package instead of claiming it', () => {
    packageAt(resources, '2.0.0', 'app version')
    const installedRoot = join(root, 'plugins')
    packageAt(installedRoot, '1.0.0', 'existing version')

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ preserved: ['rollbar'] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('existing version')
  })

  it('replaces a developer’s own build:plugin output, and keeps doing so after the first time', () => {
    // Byte-for-byte the case above, an unrecorded directory in the data root, except for the marker
    // `build:plugin` leaves when it writes there. Without it the two are indistinguishable, so a dev
    // build would be marked `user` and then survive every app rebuild.
    const devBuild = () => {
      const dir = packageAt(join(root, 'plugins'), '1.0.0', 'dev version')
      writeFileSync(join(dir, DEV_BUILD_MARKER), '2026-01-01T00:00:00.000Z\n')
    }
    packageAt(resources, '2.0.0', 'app version')
    devBuild()

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ updated: ['rollbar'], preserved: [] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('app version')
    expect(readBundledPluginState(root, 'rollbar')).toMatchObject({ status: 'installed', version: '2.0.0' })
    // `place` replaced the directory, so the marker went with it: an ordinary bundled package again.
    expect(existsSync(join(pluginDir(root, 'rollbar'), DEV_BUILD_MARKER))).toBe(false)

    // The second dev build is the harder case: there is a row now, saying 'installed' with a
    // fingerprint the rebuild invalidated, which is the same trap one step later.
    devBuild()
    packageAt(resources, '3.0.0', 'newer app version')
    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ updated: ['rollbar'], preserved: [] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('newer app version')
  })

  it('leaves an owner-installed package alone even when it carries a dev marker', () => {
    // The marker is evidence about how a directory got there, not an override of ownership. A `user`
    // row is a decision someone made through the installer and still returns before any of this.
    packageAt(resources, '2.0.0', 'app version')
    const dir = packageAt(join(root, 'plugins'), '1.0.0', 'owner version')
    writeFileSync(join(dir, DEV_BUILD_MARKER), 'x\n')
    markPluginUserManaged(root, 'rollbar')

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ preserved: ['rollbar'], updated: [] })
    expect(readFileSync(join(pluginDir(root, 'rollbar'), 'dist/node.js'), 'utf8')).toContain('owner version')
  })

  it('removes an app-owned package the app stops shipping, and leaves the rest', () => {
    packageAt(resources, '1.0.0')
    packageAt(resources, '1.0.0', '1.0.0', 'linear')
    reconcileBundledPlugins(root, resources)
    rmSync(join(resources, 'linear'), { recursive: true })

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ retired: ['linear'], failures: [] })
    expect(existsSync(pluginDir(root, 'linear'))).toBe(false)
    expect(readBundledPluginState(root, 'linear')).toBeUndefined()
    expect(existsSync(pluginDir(root, 'rollbar'))).toBe(true)
  })

  it('keeps a changed copy of a package the app stops shipping, as the owner’s', () => {
    packageAt(resources, '1.0.0')
    packageAt(resources, '1.0.0', '1.0.0', 'linear')
    reconcileBundledPlugins(root, resources)
    writeFileSync(join(pluginDir(root, 'linear'), 'dist/node.js'), 'owner changes')
    rmSync(join(resources, 'linear'), { recursive: true })

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ retired: [], preserved: ['linear'] })
    expect(readFileSync(join(pluginDir(root, 'linear'), 'dist/node.js'), 'utf8')).toBe('owner changes')
    expect(readBundledPluginState(root, 'linear')).toMatchObject({ status: 'user' })
  })

  it('removes nothing when the app ships no packages to compare against', () => {
    packageAt(resources, '1.0.0')
    reconcileBundledPlugins(root, resources)
    rmSync(join(resources, 'rollbar'), { recursive: true })

    expect(reconcileBundledPlugins(root, resources)).toMatchObject({ retired: [] })
    expect(existsSync(pluginDir(root, 'rollbar'))).toBe(true)
  })
})
