import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { cloneInstalled } from './dev-installed.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// An installed app folder: custody files beside the `node` root, plus runtime files the clone leaves out.
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'acorn-dev-installed-')))
  roots.push(base)
  const app = join(base, 'com.acorn.desktop')
  const paths = { source: join(app, 'node'), sourceCustody: app, target: join(base, 'clone/.acorn'), targetCustody: join(base, 'clone/.acorn-shell') }
  mkdirSync(join(paths.source, 'worktrees/task'), { recursive: true })
  mkdirSync(join(paths.source, 'logs'))
  mkdirSync(join(app, 'compile-cache'))
  writeFileSync(join(paths.source, 'node.json'), '{"nodeId":"same"}')
  writeFileSync(join(paths.source, 'node.lock'), '999999999')
  writeFileSync(join(app, 'data.key'), 'a'.repeat(64))
  return paths
}

test('clones the root and custody into the dev layout, leaving runtime files out', () => {
  const paths = fixture()
  mkdirSync(paths.target, { recursive: true })
  writeFileSync(join(paths.target, 'stale'), 'old run')
  cloneInstalled(paths)
  assert.equal(readFileSync(join(paths.target, 'node.json'), 'utf8'), '{"nodeId":"same"}')
  assert.equal(readFileSync(join(paths.targetCustody, 'data.key'), 'utf8'), 'a'.repeat(64))
  for (const gone of ['stale', 'node.lock', 'logs', 'worktrees']) assert.ok(!existsSync(join(paths.target, gone)), gone)
  for (const gone of ['node', 'compile-cache']) assert.ok(!existsSync(join(paths.targetCustody, gone)), gone)
})

test('refuses while the installed Node is running', () => {
  const paths = fixture()
  writeFileSync(join(paths.source, 'node.lock'), String(process.pid))
  assert.throws(() => cloneInstalled(paths), /A Node is running/)
  assert.ok(!existsSync(paths.target))
})
