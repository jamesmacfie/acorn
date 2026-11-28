import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

// Architecture boundary enforcement. Every rule below is stated, with the failure it prevents, in
// docs/architecture/packages.md § Package boundaries. Read that first, then this for the mechanics.
//
// The scanner resolves relative and bare @acorn/* specifiers, so the package graph is checked across
// intra-package and cross-package imports alike. Test files follow the same rules as production files
// unless a rule names an exception.

const ROOT = (() => {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error('Could not locate the workspace root')
    dir = parent
  }
})()

const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css']

type Pkg = { name: string; dir: string; src: string; kind: 'app' | 'plugin' | 'lib' }

// Derived from the filesystem, never hardcoded: a new package is covered the day it is added.
const PACKAGES: Pkg[] = ['apps', 'packages', 'plugins', 'tools', 'examples']
  .flatMap((base) => {
    const dir = join(ROOT, base)
    if (!existsSync(dir)) return []
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'package.json')))
      .map((e) => join(dir, e.name))
  })
  .map((dir) => {
    const name = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string }).name
    // Kind comes from where a package lives, not its name (docs/architecture/packages.md § Package
    // boundaries): the `@acorn/plugin-` name prefix would classify `@acorn/plugin-api`, a shared
    // library every plugin imports, as a plugin.
    const base = basename(dirname(dir))
    const kind: Pkg['kind'] = base === 'apps' ? 'app' : base === 'plugins' ? 'plugin' : 'lib'
    return { name, dir, src: join(dir, 'src'), kind }
  })

const byName = new Map(PACKAGES.map((p) => [p.name, p]))
const pkgOf = (file: string): Pkg | undefined => PACKAGES.find((p) => file.startsWith(p.dir + '/'))

const packageExports = new Map(
  PACKAGES.map((pkg) => {
    const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as {
      exports?: Record<string, string>
    }
    return [pkg.name, manifest.exports ?? {}] as const
  }),
)

function exportedFile(pkg: Pkg, subpath: string): string | null {
  const exports = packageExports.get(pkg.name)!
  const key = subpath ? `./${subpath}` : '.'
  const exact = exports[key]
  if (exact) return resolveFile(join(pkg.dir, exact))
  for (const [pattern, target] of Object.entries(exports)) {
    const star = pattern.indexOf('*')
    if (star < 0) continue
    const prefix = pattern.slice(0, star)
    const suffix = pattern.slice(star + 1)
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue
    const matched = key.slice(prefix.length, key.length - suffix.length)
    return resolveFile(join(pkg.dir, target.replace('*', matched)))
  }
  return null
}

// Every import form, including side-effect `import '…'` and the vi.mock family: a mock path is a real
// dependency edge, and missing them lets an edge such as database -> editor go undeclared.
//
// It does not strip comments, and that is a sharp edge: a comment containing an import call becomes a
// phantom edge and fails the resolver rule below. Stripping would mean parsing, and missing a real edge
// hidden after a `//` is the worse failure. Describe a moved import in prose, not in a form that parses.
const IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bvi\.(?:mock|doMock|importActual|importMock)\s*\(\s*)(['"])([^'"\n]+)\1/g

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(tsx?|jsx?|mjs|cjs)$/.test(e.name)) out.push(p)
  }
  return out
}

function resolveFile(abs: string): string | null {
  if (existsSync(abs) && statSync(abs).isFile()) return abs
  for (const ext of EXTS) if (existsSync(abs + ext)) return abs + ext
  for (const ext of EXTS) {
    const i = join(abs, 'index' + ext)
    if (existsSync(i)) return i
  }
  return null
}

/** A resolved edge target: a first-party file, a bare external, or unresolvable. */
type Target = { file: string | null; external: string | null; pkg: Pkg | undefined }

function resolveSpec(from: string, spec: string): Target {
  // Vite import queries pick a loader, not a filesystem path. Keep the original specifier for
  // diagnostics but resolve the underlying module, so `?raw` and `?url` stay covered.
  const fileSpec = spec.split(/[?#]/, 1)[0]
  if (fileSpec.startsWith('.')) {
    const file = resolveFile(resolve(dirname(from), fileSpec))
    return { file, external: null, pkg: file ? pkgOf(file) : undefined }
  }
  if (fileSpec.startsWith('@acorn/')) {
    const [scope, name, ...rest] = fileSpec.split('/')
    const pkg = byName.get(`${scope}/${name}`)
    if (!pkg) return { file: null, external: null, pkg: undefined }
    const file = exportedFile(pkg, rest.join('/'))
    return { file, external: null, pkg }
  }
  return {
    file: null,
    external: spec.split('/')[0].startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0],
    pkg: undefined,
  }
}

type Edge = { fromFile: string; fromPkg: Pkg; spec: string; target: Target; isTest: boolean }

const EDGES: Edge[] = PACKAGES.flatMap((p) =>
  walk(p.src)
    .concat(walk(join(p.dir, 'test')), walk(join(p.dir, 'scripts')))
    .flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      const out: Edge[] = []
      let m: RegExpExecArray | null
      IMPORT_RE.lastIndex = 0
      while ((m = IMPORT_RE.exec(text))) {
        out.push({
          fromFile: file,
          fromPkg: p,
          spec: m[2],
          target: resolveSpec(file, m[2]),
          isTest: /\.test\.tsx?$/.test(file),
        })
      }
      return out
    }),
)

const rel = (f: string) => relative(ROOT, f)
const firstParty = EDGES.filter((e) => e.target.pkg)
const crossPackage = firstParty.filter((e) => e.target.pkg!.name !== e.fromPkg.name)

// The first path segment of a file inside its package's src/: 'client', 'server', 'main', 'contract',
// 'shared', and so on.
const segment = (pkg: Pkg, file: string): string => relative(pkg.src, file).split('/')[0]

// contract/ is the one cross-plugin import surface (docs/plugins/package-shape.md § Package shape). A plugin may
// import another plugin's contract/; anything else is a coupling edge.
const isContract = (pkg: Pkg | undefined, file: string | null): boolean =>
  !!pkg && !!file && pkg.kind === 'plugin' && segment(pkg, file) === 'contract'
// embed/ is a client surface a plugin lends another client to draw with, such as trellis's app runtime
// in the browser extension (docs/plugins/package-shape.md § Package shape). An app imports it only
// through a listed edge, as it does contract/.
const isEmbed = (pkg: Pkg | undefined, file: string | null): boolean =>
  !!pkg && !!file && pkg.kind === 'plugin' && segment(pkg, file) === 'embed'

// Test scaffolding by location, not filename: a `.test.ts` suffix, a package's test/ or e2e/ tree, or
// its testkit/, whose helpers are test-only but deliberately unsuffixed.
const isTestCode = (file: string): boolean =>
  /\.test\.tsx?$/.test(file) || /\/(test|e2e|testkit)(\/|\.ts$)/.test(rel(file))

// Kit purity, shared by the two tiers that have to hold it: a plugin's tree/ and its client/. Both
// draw only kit nodes, so both are scanned for the same three things — a raw element, a class or an
// inline style or an innerHTML, and a stylesheet in the directory. What differs between the tiers is
// only which directories are scanned, whether the components barrel is banned (tree) or the normal
// way to draw (client), and whether test files are exempt — the client tier's jsdom tests render
// regions and may scaffold, and a tree directory has never needed the exemption.
//
// Closing tags and the void elements, not opening tags: `Promise<void>` and `createSignal<string>`
// are the same shape as `<div ` and there is no honest way to tell them apart with a regex.
const RAW_TAG = /<\/[a-z][a-z0-9]*>|<(?:br|hr|img|input|textarea|area|base|col|embed|link|meta|source|track|wbr)[\s/>]/

function kitPurity(dir: string, { skipTests = false } = {}): { offences: string[]; scanned: number } {
  const offences: string[] = []
  let scanned = 0
  for (const file of walk(join(ROOT, dir))) {
    if (file.endsWith('.css')) offences.push(`${rel(file)}: a stylesheet`)
    if (!file.endsWith('.tsx') || (skipTests && isTestCode(file))) continue
    scanned++
    // Comments may hold prose about markup, and prose is allowed to name a div.
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    if (RAW_TAG.test(code)) offences.push(`${rel(file)}: a raw element`)
    if (/\bclass=|\bclassList=|\bstyle=|innerHTML/.test(code))
      offences.push(`${rel(file)}: a class, a style or an innerHTML`)
  }
  return { offences, scanned }
}

// Which side of the client/node split a file sits on, from its path inside its package.
function side(pkg: Pkg, file: string): 'client' | 'node' | 'shared' {
  if (pkg.name === '@acorn/client-core') return 'client'
  if (pkg.name === '@acorn/node-core') return 'node'
  if (pkg.name === '@acorn/protocol') return 'shared'
  // The facade carries both halves, so it's classified per entrypoint. Otherwise `node/` falls through
  // to 'shared' and a renderer importing @acorn/plugin-api/node drags node code into the bundle with no
  // rule firing. Testkit files count as node unless their name marks a client-only seam.
  if (pkg.name === '@acorn/plugin-api') {
    // Bare entrypoint files (`node.ts`, `client.ts`, `testkit.ts`) classify like the folders of the same name.
    const seg = segment(pkg, file).replace(/\.ts$/, '')
    if (seg === 'testkit') return file.endsWith('/client.ts') || file.endsWith('.client.ts') ? 'client' : 'node'
    return seg === 'node' ? 'node' : 'client'
  }
  const seg = relative(pkg.src, file).split('/')[0]
  if (seg === 'client' || seg === 'embed') return 'client'
  // `entries` and `composition` are apps/node's two folders (docs/local-development.md).
  if (['server', 'mcp', 'entries', 'composition'].includes(seg)) return 'node'
  return 'shared'
}

describe('architecture boundaries', () => {
  // Anti-vacuity for the suite: every assertion below is "expect empty", which a broken resolver would
  // satisfy trivially.
  it('sees a non-trivial package graph (anti-vacuity)', () => {
    expect(PACKAGES.length).toBeGreaterThanOrEqual(20)
    expect(EDGES.length).toBeGreaterThan(2000)
    expect(crossPackage.length).toBeGreaterThan(500)
    expect(crossPackage.some((e) => e.spec.startsWith('@acorn/'))).toBe(true)
  })

  it('every first-party specifier resolves to a real file', () => {
    const broken = EDGES.filter((e) => e.spec.startsWith('@acorn/') && !e.target.file).map(
      (e) => `${rel(e.fromFile)}: ${e.spec}`,
    )
    expect([...new Set(broken)].sort()).toEqual([])
  })

  it('no relative import escapes its own package', () => {
    const escapes = firstParty
      .filter((e) => e.spec.startsWith('.') && e.target.pkg!.name !== e.fromPkg.name)
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect([...new Set(escapes)].sort()).toEqual([])
  })

  it('every @acorn dependency is declared in package.json', () => {
    const undeclared: string[] = []
    for (const p of PACKAGES) {
      const manifest = JSON.parse(readFileSync(join(p.dir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const declared = new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
      ])
      for (const e of crossPackage.filter((x) => x.fromPkg.name === p.name)) {
        if (!declared.has(e.target.pkg!.name)) undeclared.push(`${p.name} -> ${e.target.pkg!.name}`)
      }
    }
    expect([...new Set(undeclared)].sort()).toEqual([])
  })

  it('nothing imports an app (composition roots are leaves)', () => {
    const into = crossPackage
      .filter((e) => e.target.pkg!.kind === 'app' && e.fromPkg.kind !== 'app')
      .map((e) => `${e.fromPkg.name} -> ${e.target.pkg!.name}`)
    expect([...new Set(into)].sort()).toEqual([])
  })

  it('shared libraries never import a plugin', () => {
    // Acyclicity alone doesn't catch this: a plugin whose only upstream is @acorn/protocol closes no
    // cycle.
    const inverted = crossPackage
      .filter((e) => e.fromPkg.kind === 'lib' && e.target.pkg!.kind === 'plugin')
      .map((e) => `${e.fromPkg.name} -> ${e.target.pkg!.name}`)
    expect([...new Set(inverted)].sort()).toEqual([])
  })

  it('apps never import each other', () => {
    const appToApp = crossPackage
      .filter((e) => e.fromPkg.kind === 'app' && e.target.pkg!.kind === 'app')
      .map((e) => `${e.fromPkg.name} -> ${e.target.pkg!.name}`)
    expect([...new Set(appToApp)].sort()).toEqual([])
  })

  it("an app imports a plugin's contract/ or embed/ only through a listed edge", () => {
    // Each entry is an app depending on one specific plugin, with the reason. The same list is in
    // docs/first-party-plugins.md § What the apps import from plugins. Activation entrypoints
    // (`node/index.ts`, `client/index.ts`) aren't listed, because composition roots exist to import them.
    const APP_CONTRACT_IMPORTS = new Map([
      // The CLI's built-in `agent` and `workflow` commands read these plugins' route shapes.
      [
        'apps/cli/src/agentCommands.ts -> plugins/agents/src/contract/wire.ts',
        'agent session, turn, and event responses',
      ],
      ['apps/cli/src/projection.ts -> plugins/agents/src/contract/wire.ts', 'projects agent rows into CLI resources'],
      [
        'apps/cli/src/workflowCommands.ts -> plugins/workflows/src/contract/wire.ts',
        'workflow run, step, and definition responses',
      ],
      // The browser extension's native bridge relays managed agent sessions.
      ['apps/cli/src/browser/agents.ts -> plugins/agents/src/contract/wire.ts', 'agent session shapes it relays'],
      // The route that issues relay tickets, which custody can't name because a library names no plugin's
      // route, so the app that has the account plugin passes it in.
      ['apps/desktop/src/helper/helperMain.ts -> plugins/account/src/contract/routes.ts', 'the relay ticket route'],
      ['apps/tui/src/platform.ts -> plugins/account/src/contract/routes.ts', 'the relay ticket route'],
      ['apps/cli/src/browser/bridge.ts -> plugins/account/src/contract/routes.ts', 'the relay ticket route'],
      // The same reason: a remote Node's preview listener forwards to the preview plugin's proxy route.
      ['apps/desktop/src/helper/helperServer.ts -> plugins/preview/src/contract/routes.ts', 'the preview proxy route'],
      [
        'apps/cli/src/browser/agents.ts -> plugins/agents/src/contract/appApproval.ts',
        'app approval wording and targets',
      ],
      ['apps/cli/src/browser/agents.ts -> plugins/agents/src/contract/lifecycle.ts', 'agent lifecycle socket frames'],
      [
        'apps/cli/src/browser/agents.ts -> plugins/agents/src/contract/sessionModel.ts',
        'the session model summary line',
      ],
      ['apps/cli/src/browser/bridge.ts -> plugins/agents/src/contract/wire.ts', 'agent shapes in bridge messages'],
      [
        'apps/cli/src/browser/agents.ts -> plugins/agents/src/contract/newSessionChoices.ts',
        'the new-session harness and custom agent choices',
      ],
      [
        'apps/cli/src/browser/bridge.ts -> plugins/agents/src/contract/newSessionChoices.ts',
        'custom agent shapes in bridge messages',
      ],
      // It names an agent's app in the conversation as the desktop's app card does.
      [
        'apps/cli/src/browser/agents.ts -> plugins/trellis/src/contract/appShowCall.ts',
        "an app_show call's app, revision, and note",
      ],
      // It also relays workflow definitions and runs, and the agents a run started.
      [
        'apps/cli/src/browser/bridge.ts -> plugins/workflows/src/contract/wire.ts',
        'workflow shapes in bridge messages',
      ],
      ['apps/cli/src/browser/workflows.ts -> plugins/agents/src/contract/wire.ts', "a run's agent sessions"],
      [
        'apps/cli/src/browser/workflows.ts -> plugins/workflows/src/contract/wire.ts',
        'workflow definition, run, and step shapes',
      ],
      // The desktop task header opens a terminal profile.
      [
        'apps/desktop/src/client/TaskView.tsx -> plugins/terminal/src/contract/sessionsClient.ts',
        'creates a terminal session',
      ],
      // The extension sidebar draws agent sessions.
      [
        'apps/extension/src/sidebar/Agents.tsx -> plugins/agents/src/contract/runtimeState.ts',
        'session state icon and tone',
      ],
      [
        'apps/extension/src/sidebar/Conversation.tsx -> plugins/agents/src/contract/runtimeState.ts',
        "the state line's working and waiting icons",
      ],
      ['apps/extension/src/sidebar/main.tsx -> plugins/agents/src/contract/providerMarks.ts', 'harness brand marks'],
      ['apps/extension/src/sidebar/state.tsx -> plugins/agents/src/contract/toolTone.ts', "a tool call's tone"],
      // The extension sidebar runs an agent's app with the desktop's runtime.
      [
        'apps/extension/src/sidebar/AppCard.tsx -> plugins/trellis/src/embed/AppRuntime.tsx',
        "runs an app_show call's program, bounded as the desktop bounds it",
      ],
      [
        'apps/extension/src/sidebar/TaskRow.tsx -> plugins/agents/src/contract/runtimeState.ts',
        "marks a task row with its agents' state",
      ],
      [
        'apps/extension/src/sidebar/Workspace.tsx -> plugins/agents/src/contract/runtimeState.ts',
        'marks the Agents tab while agents work',
      ],
      // The extension sidebar starts and draws workflow runs.
      [
        'apps/extension/src/sidebar/Handoff.tsx -> plugins/workflows/src/contract/itemInputs.ts',
        "prefills a workflow's inputs from the page's item",
      ],
      [
        'apps/extension/src/sidebar/Runs.tsx -> plugins/workflows/src/contract/itemInputs.ts',
        "parses and checks a workflow's inputs before a start in a task",
      ],
      [
        'apps/extension/src/sidebar/Runs.tsx -> plugins/workflows/src/contract/statusDisplay.ts',
        'run and step glyphs, tones, and elapsed times',
      ],
      // The Node composition root runs startup work through these capabilities.
      [
        'apps/node/src/composition/composition.ts -> plugins/agents/src/contract/runtime.ts',
        'agents reconcile at boot',
      ],
      [
        'apps/node/src/composition/composition.ts -> plugins/terminal/src/contract/runtime.ts',
        'tmux reconcile at boot',
      ],
      [
        'apps/node/src/composition/composition.ts -> plugins/workflows/src/contract/runner.ts',
        'workflow reconcile at boot',
      ],
      // The terminal client draws the terminal drawer itself, and hosts the workflow launch dialog.
      [
        'apps/tui/src/chrome/Sessions.tsx -> plugins/terminal/src/contract/hostClient.ts',
        'terminal sessions and their PTYs',
      ],
      [
        'apps/tui/src/chrome/Sessions.tsx -> plugins/terminal/src/contract/wire.ts',
        'terminal session and profile rows',
      ],
      [
        'apps/tui/src/chrome/Sessions.tsx -> plugins/terminal/src/contract/toolbarActions.ts',
        'the drawer toolbar point',
      ],
      [
        'apps/tui/src/chrome/Sessions.tsx -> plugins/agents/src/contract/handoffClient.ts',
        'hands a session back to managed mode',
      ],
      ['apps/tui/src/chrome/sessionPty.ts -> plugins/terminal/src/contract/wire.ts', 'PTY stream messages'],
      ['apps/tui/src/chrome/Shell.tsx -> plugins/workflows/src/contract/gitLaunch.ts', 'the launch-from-commit dialog'],
    ])
    const found = [
      ...new Set(
        EDGES.filter(
          (e) =>
            e.fromPkg.kind === 'app' &&
            !isTestCode(e.fromFile) &&
            (isContract(e.target.pkg, e.target.file) || isEmbed(e.target.pkg, e.target.file)),
        ).map((e) => `${rel(e.fromFile)} -> ${rel(e.target.file!)}`),
      ),
    ].sort()
    expect(found, 'anti-vacuity: the scan sees a listed edge').toContain(
      'apps/cli/src/projection.ts -> plugins/agents/src/contract/wire.ts',
    )
    expect(
      found.filter((edge) => !APP_CONTRACT_IMPORTS.has(edge)),
      'List each new edge in APP_CONTRACT_IMPORTS with its reason, and on docs/first-party-plugins.md.',
    ).toEqual([])
    expect(
      [...APP_CONTRACT_IMPORTS.keys()].filter((edge) => !found.includes(edge)),
      'These listed edges are gone. Remove them here and on docs/first-party-plugins.md.',
    ).toEqual([])
  })

  it('protocol is a pure sink: zod only, no first-party imports, no node/electron', () => {
    const proto = EDGES.filter((e) => e.fromPkg.name === '@acorn/protocol')
    const allowed = new Set(['zod', 'vitest'])
    const badExternal = proto
      .filter((e) => e.target.external && !allowed.has(e.target.external))
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    const badFirstParty = proto
      .filter((e) => e.target.pkg && e.target.pkg.name !== '@acorn/protocol')
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect([...new Set([...badExternal, ...badFirstParty])].sort()).toEqual([])
  })

  it('the OpenUI renderer imports nothing from Acorn', () => {
    // docs/architecture/packages.md § A renderer built to publish: it must build outside this repository.
    const own = EDGES.filter((e) => e.fromPkg.name === '@acorn/openui-solid')
    const allowed = new Set(['@openuidev/lang-core', 'solid-js', 'zod', 'vitest'])
    const offenders = own
      .filter((e) => (e.target.pkg ? e.target.pkg.name !== '@acorn/openui-solid' : !allowed.has(e.target.external!)))
      .filter((e) => !(isTestCode(e.fromFile) && e.spec.startsWith('node:')))
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect(own.length).toBeGreaterThan(5) // anti-vacuity: the package was scanned
    expect([...new Set(offenders)].sort()).toEqual([])
  })

  it('spawning a child process is an enumerated exception to the broker', () => {
    // Every entry below is a considered exception to the broker, with its reason inline. See
    // docs/architecture/packages.md § Package boundaries and docs/security/process-and-paths.md § Process, path, and
    // configuration controls.
    const CHILD_PROCESS_OK = new Set([
      // Core, and the broker itself.
      'packages/node-core/src/server/core/procSpawn.ts', // the broker's spawn, shared with its worker thread
      'packages/node-core/src/server/storage/archive.ts', // bounded git archive
      'packages/node-core/src/server/headless.ts', // one-shot agent run, streams stdout as it goes
      'packages/node-core/src/server/mcpRegister.ts', // registers the MCP server with a CLI
      'packages/node-core/src/server/profiles.ts', // probes whether an agent CLI is installed
      'packages/node-core/src/server/core/loginShellPath.ts', // the login-shell PATH probe, once at boot
      'packages/node-core/src/server/transport/listener.ts', // lsof and ps, only when the wanted port is taken
      'packages/node-core/src/server/telemetry/hostPressure.ts', // sysctl swap read, once a minute; the broker imports the collector this feeds
      'packages/node-core/src/server/power.ts', // the keep-awake inhibitor, held open until released or the Node dies
      // The supervised node's own child.
      'packages/custody/src/supervision/serviceHost.ts',
      'packages/custody/src/local/launch.ts', // starts a standalone Node on launcher pipes for the two below
      'apps/tui/src/node/supervise.ts', // `acorn` supervising the node it started, when it started one
      'apps/cli/src/supervision/lifecycle.ts', // explicit background Node lifecycle commands
      'apps/cli/src/supervision/service.ts', // launchctl, systemctl, loginctl, and schtasks for `acorn node service`
      // Long-lived engines. Each owns its children's lifetime, and the broker has no model for that.
      'plugins/terminal/src/server/terminal.ts', // PTYs
      'plugins/agents/src/server/drivers/jsonRpcProcess.ts', // child stream types for JSON-RPC
      'plugins/agents/src/server/processes/ownedProcess.ts', // duplex provider and read-only usage groups
      'plugins/agents/src/server/drivers/codexDriver.ts',
      'plugins/agents/src/server/drivers/authProbe.ts',
      'plugins/agents/src/server/mcpPackageInstall.ts', // bounded, device-only npm staging; broker cannot express package-manager argv
      'plugins/docker/src/server/cli.ts',
      'plugins/docker/src/server/dockerService.ts', // `docker logs -f` / `stats` streams
      'plugins/editor/src/server/searchProcess.ts', // ripgrep, streamed
    ])
    const importers = [
      ...new Set(
        // Build tooling excluded: apps/desktop/scripts/ runs at package time and never ships.
        EDGES.filter((e) => !isTestCode(e.fromFile) && !/\/scripts\//.test(rel(e.fromFile)))
          .filter((e) => e.target.external === 'node:child_process' || e.target.external === 'child_process')
          .map((e) => rel(e.fromFile)),
      ),
    ].sort()
    // Anti-vacuity: the broker itself must always be in the result, or the matcher has stopped matching.
    expect(importers).toContain('packages/node-core/src/server/core/procSpawn.ts')
    expect(importers.filter((f) => !CHILD_PROCESS_OK.has(f))).toEqual([])
  })

  it('the renderer and the other client runtimes log through the logger, not console (shrinking baseline)', () => {
    // The renderer's half of the same rule. A line written through `createLogger` reaches every sink
    // and says who wrote it (docs/telemetry/logging.md § The rule).
    //
    // The terminal client is scanned with it, because it runs client-core in process and writes
    // through the same logger. The desktop helper and `packages/custody` are the other rule's,
    // below: they are Node processes and their lines go to stderr through the node's logger.
    const CALLS_CONSOLE = /\bconsole\s*\.\s*(?:log|warn|error|info|debug)\s*\(/
    const callsConsole = (source: string): boolean =>
      CALLS_CONSOLE.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
    // Baseline, not an allowlist: entries may only be removed. The SDK modules run in a plugin's
    // own frame or worker, where its console is the one an author has open.
    const CONSOLE_BASELINE = [
      // IS the logger.
      'packages/client-core/src/infra/telemetry/logger.ts',
      // These modules run inside a plugin's frame or worker. The bundle has no host logger, and its
      // console is the one a plugin author opens while debugging.
      'packages/client-core/src/host/frames/sdk/bridgePort.ts',
      'packages/client-core/src/host/frames/sdk/bridgeTelemetry.ts',
      'packages/client-core/src/host/frames/sdk/connection.ts',
      'packages/client-core/src/host/frames/sdk/frameMount.ts',
      'packages/client-core/src/host/frames/sdk/treeChannel.ts',
      // The terminal client's two deliberate ones. Its stderr is the screen, so neither is a log
      // line (docs/tui/reporting.md § What the terminal client reports).
      //
      // How to get a pairing code, for a running node this device holds no token for. It prints
      // before the renderer exists.
      'apps/tui/src/node/open.ts',
      // "Open the data folder" in a terminal is the path itself, printed on the way out because the
      // renderer owns the screen until then.
      'apps/tui/src/platform.ts',
    ]
    const SCANNED = ['packages/client-core/src', 'apps/desktop/src/client', 'apps/desktop/src/shell', 'apps/tui/src']
    const files = SCANNED.flatMap((dir) => walk(join(ROOT, dir))).filter((file) => !isTestCode(file))
    expect(files.length).toBeGreaterThan(300) // anti-vacuity: the walker found the renderer
    expect(
      files
        .filter((file) => callsConsole(readFileSync(file, 'utf8')))
        .map(rel)
        .sort(),
    ).toEqual([...CONSOLE_BASELINE].sort())
    // And the logger itself must still be the file doing it, or it has been hollowed out.
    expect(callsConsole(readFileSync(join(ROOT, 'packages/client-core/src/infra/telemetry/logger.ts'), 'utf8'))).toBe(
      true,
    )
  })

  it('the node logs through the logger, not console (shrinking baseline)', () => {
    // A log line written through `console.error` carries nothing but the prefix the author typed:
    // no owner, no scrubbing, and no way for a sink to see it. `createLogger` gives all three
    // (docs/telemetry/logging.md § Logging).
    //
    // A source scan and not a graph edge: `console` is a global, so there is no import to trace.
    // Comments are stripped, or the logger's own comments about `console.error` would fail it.
    // Tests are exempt: many of them spy on `console.warn` and `console.error`, which is exactly how
    // the logger's output is asserted.
    const CALLS_CONSOLE = /\bconsole\s*\.\s*(?:log|warn|error|info|debug)\s*\(/
    const callsConsole = (source: string): boolean =>
      CALLS_CONSOLE.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
    // Baseline, not an allowlist: entries may only be removed. Three files, all deliberate.
    const CONSOLE_BASELINE = [
      // IS the logger, plus the `ACORN_PERF=1` printer beside it.
      'packages/node-core/src/server/telemetry/logger.ts',
      // Writes two things that are not log lines: the handshake JSON a launcher parses off stdout
      // and the lifecycle tests read, and the pairing banner a person at this terminal is here to
      // read. Its own log lines already go through the logger.
      'apps/node/src/entries/standalone.ts',
      // The desktop helper's stdout is the line protocol Rust parses. Those two writes are the
      // handshake, not log lines; everything else in the file goes through the logger
      // (docs/shell/process.md § The shell process).
      'apps/desktop/src/helper/helperMain.ts',
    ]
    // The helper and the custody stack are here rather than with the renderer's
    // rule: they are Node processes, they already depend on node-core, and their lines belong on stderr
    // (docs/shell/node-child.md § What the helper reports).
    const SCANNED = ['packages/node-core/src', 'apps/node/src', 'packages/custody/src', 'apps/desktop/src/helper']
    const files = SCANNED.flatMap((dir) => walk(join(ROOT, dir))).filter((file) => !isTestCode(file))
    expect(files.length).toBeGreaterThan(150) // anti-vacuity: the walker found the node
    expect(
      files
        .filter((file) => callsConsole(readFileSync(file, 'utf8')))
        .map(rel)
        .sort(),
    ).toEqual([...CONSOLE_BASELINE].sort())
    // Anti-vacuity: the predicate must still recognise the forms it exists to catch.
    expect(callsConsole('console.warn(`[hooks] ${id} failed:`, error)')).toBe(true)
    expect(callsConsole("if (x) console.log('hi')")).toBe(true)
    expect(callsConsole('console\n  .error(x)')).toBe(true)
    expect(callsConsole('// a bare `console.error` carries no owner')).toBe(false)
    expect(callsConsole("log.error('unhandled error')")).toBe(false)
    // And the logger itself must still be the file doing it, or it has been hollowed out.
    expect(callsConsole(readFileSync(join(ROOT, 'packages/node-core/src/server/telemetry/logger.ts'), 'utf8'))).toBe(
      true,
    )
  })

  it('plugins log through their own logger, not console (empty baseline)', () => {
    // The third console rule, and the strictest, because a plugin has no reason to be an exception.
    // A plugin's line goes through `ctx.log` where a context is in reach, and through
    // `createLogger(tag, '<plugin id>')` from `@acorn/plugin-api` where one is not: a module-level
    // engine, a route factory, a driver (docs/plugin-authoring/telemetry.md § Telemetry and logging).
    //
    // The baseline is empty and stays empty. The arguments the other two rules make for their entries, that stdout is a
    // wire, that the file is the logger, that `kit/` may import nothing, are true of no file under `plugins/`.
    const CALLS_CONSOLE = /\bconsole\s*\.\s*(?:log|warn|error|info|debug)\s*\(/
    const callsConsole = (source: string): boolean =>
      CALLS_CONSOLE.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
    const files = readdirSync(join(ROOT, 'plugins'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => walk(join(ROOT, 'plugins', entry.name, 'src')))
      .filter((file) => !isTestCode(file))
    expect(files.length).toBeGreaterThan(300) // anti-vacuity: the walker found the plugins
    expect(
      files
        .filter((file) => callsConsole(readFileSync(file, 'utf8')))
        .map(rel)
        .sort(),
    ).toEqual([])
    // Anti-vacuity: a field named `console` is not a call, and the predicate must keep ignoring it.
    expect(callsConsole('session.console.push(text)')).toBe(false)
    expect(callsConsole("console.warn('[github] pruned 3 rows')")).toBe(true)
  })

  it('a loaded plugin that draws a tree writes no DOM and ships no stylesheet', () => {
    // The tree path's whole premise: the plugin names acorn's components and the host draws them
    // (docs/plugins/tree-contract.md § The tree contract). A raw element or a class in one of these directories is
    // markup the host cannot draw, cannot style with the reader's pack, and cannot give focus or ARIA
    // to — it would render as the labelled placeholder and nothing would say why.
    //
    // The components barrel is the other half of the rule, and the subtler one. A tree bundle is built
    // with the JSX preset pointed at the remote adapter, so a shell component pulled onto its graph is
    // compiled into a tree of its own rather than into a document, and the result is neither. This is
    // the one check the client tier does not share: a compiled pane is *supposed* to import the barrel.
    const TREE_DIRS = [
      'plugins/http/src/tree',
      'plugins/database/src/tree',
      'plugins/linear/src/tree',
      'plugins/review-guide/src/tree',
      'plugins/rollbar/src/tree',
      'plugins/sentry/src/tree',
      'plugins/sentry-telemetry/src/tree',
    ]
    const offences: string[] = []
    let scanned = 0
    for (const dir of TREE_DIRS) {
      const pure = kitPurity(dir)
      offences.push(...pure.offences)
      scanned += pure.scanned
      for (const file of walk(join(ROOT, dir))) {
        if (!file.endsWith('.tsx')) continue
        const code = readFileSync(file, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
        if (/from '@acorn\/plugin-api\/ui'/.test(code)) offences.push(`${rel(file)}: the components barrel`)
      }
    }
    expect(scanned).toBeGreaterThan(10) // anti-vacuity: the walker found the tree directories
    expect(offences.sort()).toEqual([])
  })

  it('a tree reaches the host through the bridge it was mounted with, never connect()', () => {
    // In a tree worker, `connect()` resolves to the bundle's shared port, and the host refuses every
    // request on it from a bundle whose SDK hands each tree its own bridge (host/tree/workerHost.ts).
    // A pane that does shows "this bridge is not bound to a mounted tree" on open, and a test that mocks
    // the client module can't see it, so only a static rule does.
    const offences: string[] = []
    let scanned = 0
    for (const plugin of readdirSync(join(ROOT, 'plugins'))) {
      const dir = join(ROOT, 'plugins', plugin, 'src/tree')
      if (!existsSync(dir)) continue
      for (const file of walk(dir)) {
        if (!/\.tsx?$/.test(file) || isTestCode(file)) continue
        scanned++
        const code = readFileSync(file, 'utf8')
        if (/import\s*\{[^}]*\bconnect\b[^}]*\}\s*from '@acorn\/plugin-api\/ui\/sdk'/.test(code))
          offences.push(rel(file))
      }
    }
    expect(scanned).toBeGreaterThan(10) // anti-vacuity: the walker found the tree directories
    expect(offences.sort()).toEqual([])
  })

  it('a compiled plugin pane writes no DOM either', () => {
    // Same rule, other tier. A compiled pane runs in the shell's process and could reach for a `<form>`
    // or a `class` and have it work, but only on a host that draws to a document: a terminal client
    // draws the same panes to cells and can see the kit nodes, not the markup between them.
    //
    // An exception costs a line here and a comment saying why it survives. The editor's image preview
    // is the one exception. The kit has no image node, so it draws an `<img>` with inline sizing, and a
    // terminal client sees nothing there. An `Image` kit node with a text projection on the terminal
    // would empty this.
    const CLIENT_DOM_BASELINE: string[] = [
      'plugins/editor/src/client/ImagePreview.tsx: a class, a style or an innerHTML',
      'plugins/editor/src/client/ImagePreview.tsx: a raw element',
    ]
    // Walked rather than listed, so a new plugin is covered on the commit that creates it.
    const offences: string[] = []
    let scanned = 0
    for (const plugin of readdirSync(join(ROOT, 'plugins'), { withFileTypes: true })) {
      if (!plugin.isDirectory()) continue
      for (const tier of ['client', 'embed']) {
        const pure = kitPurity(`plugins/${plugin.name}/src/${tier}`, { skipTests: true })
        offences.push(...pure.offences)
        scanned += pure.scanned
      }
    }
    expect(scanned).toBeGreaterThan(40) // anti-vacuity: the walker found the client directories
    expect(offences.sort()).toEqual([...CLIENT_DOM_BASELINE].sort())
  })

  it('plugins reach the host only through @acorn/plugin-api', () => {
    // `"exports": { "./*": "./src/*" }` gives the module system no encapsulation, so this is where a
    // plugin's import surface is enforced instead: the facade, the wire types, another plugin's
    // contract/, and its own files.
    const ALLOWED_CSS = new Set([
      // A stylesheet isn't re-exportable, since `export … from` carries bindings and this file has none.
      // Core-owned CSS for a core-owned component the plugin renders.
      '@acorn/client-core/features/workspaces/projects.css',
    ])
    // `@acorn/diff-document` beside protocol: a runtime-neutral contract with no host state in it,
    // which a provider's node builds diff documents with and its client hands the viewer
    // (docs/diff-rendering/document.md § The document). `@acorn/change-request-ui`: the review views
    // every code host plugin draws over a neutral model, built only on the facade
    // (docs/plugins/change-request-ui.md).
    // `@acorn/openui-solid`: the OpenUI renderer, which imports nothing from Acorn, and which the apps host
    // plugin binds to the kit (docs/architecture/packages.md § A renderer built to publish).
    // `create-acorn-plugin`: the published scaffold, which depends on nothing, and which the apps host
    // writes when an app turns into a plugin (docs/agent-built-apps/project-apps.md § Turn into a plugin).
    const SHARED = new Set([
      '@acorn/plugin-api',
      '@acorn/protocol',
      '@acorn/diff-document',
      '@acorn/change-request-ui',
      '@acorn/openui-solid',
      'create-acorn-plugin',
    ])
    const offenders = crossPackage
      .filter((e) => e.fromPkg.kind === 'plugin' && !isTestCode(e.fromFile))
      .filter((e) => !SHARED.has(e.target.pkg!.name))
      .filter((e) => !isContract(e.target.pkg, e.target.file))
      .filter((e) => !ALLOWED_CSS.has(e.spec))
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    // Anti-vacuity: the facade must actually be carrying the traffic.
    expect(crossPackage.filter((e) => e.target.pkg!.name === '@acorn/plugin-api').length).toBeGreaterThan(200)
    expect([...new Set(offenders)].sort()).toEqual([])
  })

  it('plugin tests reach core through the facade testkits', () => {
    const deep = EDGES.filter((e) => e.fromPkg.kind === 'plugin' && isTestCode(e.fromFile)).filter(
      (e) => e.spec.startsWith('@acorn/node-core/') || e.spec.startsWith('@acorn/client-core/'),
    )
    expect(deep.map((e) => `${rel(e.fromFile)}: ${e.spec}`)).toEqual([])
    expect(EDGES.filter((e) => e.spec === '@acorn/plugin-api/testkit').length).toBeGreaterThan(4)
    expect(EDGES.filter((e) => e.spec === '@acorn/plugin-api/testkit/client').length).toBeGreaterThan(2)
  })

  it('the testkit is imported only by tests', () => {
    // Keeps a production file from importing test scaffolding, which is how a tmp-dir SQLite factory
    // ends up shipped. Any package's testkit/, not just node-core's.
    // One exception: the agent-automation seeder, which writes fixtures into a throwaway data root
    // before the window starts and is test scaffolding by purpose (docs/testing/desktop.md § The large-surface
    // fixture). It never ships: apps/desktop/scripts/ is build and dev tooling. The site's fixture is
    // one of its fixtures, in a module of its own.
    const seeders = new Set(['apps/desktop/scripts/agent/seed.ts', 'apps/desktop/scripts/agent/siteSnapshots.ts'])
    const offenders = EDGES.filter((e) => !isTestCode(e.fromFile) && !seeders.has(rel(e.fromFile)))
      .filter((e) => e.target.file?.includes('/src/testkit/') || e.target.file?.endsWith('/src/testkit.ts'))
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect([...new Set(offenders)].sort()).toEqual([])
  })

  it('plugins broadcast through the plugin context (shrinking baseline)', () => {
    // Plugins reach the hub and the notifier through `ctx.events`, never a direct import. Keep this
    // ratchet empty: a new direct import is a regression, not an item to append here.
    const BROADCAST_BASELINE: string[] = []
    const HUB = ['@acorn/node-core/server/transport/wsHub.ts', '@acorn/node-core/server/notify.ts']
    const offenders = EDGES.filter((e) => e.fromPkg.kind === 'plugin' && !e.isTest)
      .filter((e) => HUB.includes(e.spec))
      .map((e) => rel(e.fromFile))
    expect([...new Set(offenders)].sort()).toEqual([...BROADCAST_BASELINE].sort())
  })

  it('every plugin package declares an explicit exports map', () => {
    // The module system keeps apps out of a plugin's internals: a plugin's `exports` map names four
    // kinds of subpath and nothing else, so a deep import is a `tsc` error at the import site rather
    // than a test failure somewhere else in the repo.
    //
    // What the compiler cannot tell you is that a map went back to `"./*": "./src/*"`, which would
    // reopen every path at once and break no build. That is what this checks. It also checks that
    // every declared target exists, because a map entry pointing at a moved file fails only for
    // whoever imports it next.
    // An empty map is a declaration too: a plugin whose entry is a relative path in its plugin config
    // resolves no subpath from outside, and `{}` says so where a missing field says nothing at all.
    const KINDS = /^\.\/(node\/index\.ts|client\/index\.ts|contract\/\*|embed\/\w+\.tsx?|testkit|testkit\/client)$/
    const problems: string[] = []
    for (const pkg of PACKAGES.filter((p) => p.kind === 'plugin')) {
      const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as {
        exports?: Record<string, string> | string
      }
      const exports = manifest.exports
      if (!exports || typeof exports === 'string') {
        problems.push(`${pkg.name}: no exports map`)
        continue
      }
      for (const [subpath, target] of Object.entries(exports)) {
        // `linear` and `rollbar` each declare their server index as a subpath on top of the four kinds, because a
        // `vi.mock` has to name the module the code under test imports and both plugins' routes import their own
        // `../index` relatively. Their testkits record it; nothing else may.
        const extra =
          subpath === './server/index.ts' && ['@acorn/plugin-linear', '@acorn/plugin-rollbar'].includes(pkg.name)
        if (!KINDS.test(subpath) && !extra)
          problems.push(`${pkg.name}: ${subpath} is not an entrypoint, contract/, an embed/ file, or testkit`)
        const resolved = target.replace('/*', '')
        if (!existsSync(join(pkg.dir, resolved))) problems.push(`${pkg.name}: ${subpath} -> ${target} does not exist`)
      }
    }
    expect(problems.sort()).toEqual([])
    // Anti-vacuity: the maps exist and carry traffic, rather than every plugin having an empty one.
    const entrypoints = EDGES.filter((e) => e.target.pkg?.kind === 'plugin' && e.target.pkg.name !== e.fromPkg.name)
    expect(entrypoints.length).toBeGreaterThan(40)
  })

  it('libraries publish only enumerated, existing source entrypoints', () => {
    const limits: Record<string, number> = {
      // Includes the static dependency policy capability, the secret check contracts, the plugin_authoring
      // point list, the browser handoff contract, which the extension and its native host read
      // without the whole manifest contract, and the project site association rules, which the Node,
      // the native host, and the extension share without the `api.ts` facade, and the list of client apps
      // a plugin can name, which custody reads without the manifest contract, and the manifest vocabulary
      // the plugin_authoring tool and the public site's plugin reference share, and the artwork reference
      // and rail presentation answer, which the tree host, the rail, and the examples read without it,
      // the `panel_show` reader and the tool call JSON it reads, which both clients' panel cards, the app
      // card, and the native host share without the Node loading them at boot, the record change rules
      // that workflow loops, record triggers, and their preview share, the starter trigger check and
      // event feed description the Node and the plugin SDK share, and the relay protocol, which the relay,
      // the Node's tunnel, and custody's socket factory share without the broker contract, and the account API's
      // types and signed token format, which the sign-in plugin, the relay, and the hosted service share,
      // and the phone channel's messages, which the Node's channel endpoint and the phone app share.
      '@acorn/protocol': 99,
      // client-core publishes narrow entrypoints where a consumer can't take a barrel that pulls in
      // renderer-only modules. Pure leaves the terminal, logic tests or remote trees need: model-provider
      // error guidance, `kit/lib/savedSignal`, `kit/lib/formatChord`, `kit/lib/ansi`, and the address
      // parser. JSX-free state both hosts import: `host/tree/arbitration`, so `slotFills` doesn't load the
      // tree host, `host/linkPreview/linkPreview`, `host/annotations/statusAnnotations`, and the git pane's
      // task launch signal and draft model. Lazy chunks the desktop registers on their own: each settings
      // page, the model picker popover, `features/editor/documentCustody`, `ContributionBoundary`, and
      // `LinkPreviewHost` (docs/frontend/startup-budget.md). The token and style pack stylesheets, which
      // the browser extension loads without the app's own stylesheet.
      '@acorn/client-core': 220, // Includes the clone run the desktop's Clone from URL and the terminal's setup screen share, which the workspaces barrel would load at the desktop's startup, the capability key a plugin provides a clone's follow-up under, which the workflows plugin's client entry reaches at startup without that barrel, the capability key a code host provides its change request line card under, which every code host's client entry reaches at startup without the diff barrel, the check for the phone's sandbox domain, which its first screen asks before the tree host loads, the fleet actions the phone's Nodes screen forgets a Node with, the pairing request model the desktop's dialog and the terminal client share, the agent panel card the agents plugin draws, the capability keys agents and workflows provide for a kept dashboard panel, the card frame and plan panel an app card draws with, the run panel and panel view host the extension sidebar draws a panel's run with, the desktop's panel view host, the registry of dashboard cells a plugin draws, with its Add to dashboard, the no-projects surface, workspace rail, device preference reader, SelectionActions, the Markdown fence model and view, the four stylesheets the extension sidebar loads, TreeHost for the site's component pages, the anchored popover and focus restore the sidebar's Go to task draws on, Artwork and NodePathForm for the plugin API's components barrel, the Inter font file the site preloads, the Performance settings page, the trigger dialog's suggested triggers, the request body the mobile shell's transport sends before the seam exists, the draft form the phone loads when **New task** is pressed, the workspace tile the phone's list of workspaces draws, the plugin frame's stylesheet list, which the desktop's staging and the phone's sandbox build both read, and the reorder state a reorderable Rows shares with the terminal's.
      // Includes `mcp/fileGuard`, the read block's file guard, a build entry like `mcp/loopHook`
      // (docs/managed-agents/read-block.md). The manifest parser and the core facet list, which the
      // public site's plugin reference reads to check its examples and list the grants. `mcp/toolOutputDir`,
      // so the Claude harness can let an agent read the folder where a cut tool result's full text goes.
      // Includes `server/storage/nodeRelay.ts`, the relay and owner record the account plugin's lazy routes read,
      // which stays out of the Node's static graph that way, and `server/transport/channelKey.ts`, the key a
      // phone pins, which the same routes register without loading the channel.
      '@acorn/node-core': 70,
      '@acorn/custody': 10,
      '@acorn/dashboards-core': 18, // Shared SQL/in-memory summary and time-bucket semantics, the plan's labels, its outline, the plan-writing guide the studio and panel_guide share, and the heatmap's cells HeatmapView draws.
      // The document model, and the store a code host's Node half keeps documents in.
      '@acorn/diff-document': 3,
    }
    const problems: string[] = []
    for (const [name, limit] of Object.entries(limits)) {
      const pkg = byName.get(name)!
      const exports = packageExports.get(name)!
      if (!Object.keys(exports).length || Object.keys(exports).length > limit) {
        problems.push(`${name}: expected 1–${limit} entrypoints, found ${Object.keys(exports).length}`)
      }
      for (const [subpath, target] of Object.entries(exports)) {
        if (subpath.includes('*') || target.includes('*')) problems.push(`${name}: ${subpath} is a wildcard`)
        if (/\.test\.[cm]?[jt]sx?$/.test(subpath) || /\.test\.[cm]?[jt]sx?$/.test(target)) {
          problems.push(`${name}: ${subpath} exports a test file`)
        }
        if (
          !target.startsWith('./src/') ||
          !existsSync(join(pkg.dir, target)) ||
          !statSync(join(pkg.dir, target)).isFile()
        ) {
          problems.push(`${name}: ${subpath} -> ${target} is missing or outside src`)
        }
        if (target.includes('/testkit/') && !subpath.startsWith('./testkit')) {
          problems.push(`${name}: ${subpath} publishes testkit through a production path`)
        }
      }
    }
    const protocolExports = packageExports.get('@acorn/protocol')!
    expect(protocolExports['./plugin/contract.ts']).toBe('./src/plugin/contract.ts')
    expect(Object.keys(protocolExports).filter((path) => path.startsWith('./plugin/manifest/'))).toEqual([])
    expect(problems.sort()).toEqual([])
  })

  it('the module resolver refuses private library modules', () => {
    for (const name of ['@acorn/client-core', '@acorn/node-core', '@acorn/custody', '@acorn/dashboards-core']) {
      const pkg = byName.get(name)!
      const targets = new Set(Object.values(packageExports.get(name)!))
      const privateFile = walk(pkg.src).find(
        (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !targets.has(`./${relative(pkg.dir, file)}`),
      )
      expect(privateFile, `${name} needs a private module to test`).toBeDefined()
      const spec = `${name}/${relative(pkg.src, privateFile!).replace(/\\/g, '/')}`
      const resolver = createRequire(join(pkg.dir, 'package.json'))
      expect(() => resolver.resolve(spec), spec).toThrow()
    }
  })

  it('protocol declares no plugin route', () => {
    // docs/architecture/packages.md § Package boundaries: @acorn/protocol owns no plugin's wire
    // surface.
    const proto = byName.get('@acorn/protocol')!
    const files = walk(proto.src)
    // Anti-vacuity: the suite's own guard counts packages and edges, not protocol's files, so a walk
    // that returned nothing would satisfy the assertion below.
    expect(files.length).toBeGreaterThan(15)
    const offenders = files
      .filter((f) => !isTestCode(f) && readFileSync(f, 'utf8').includes('/v1/p/'))
      .map((f) => relative(proto.src, f))
    expect([...new Set(offenders)].sort()).toEqual([])
  })

  it('shared runtime code does not execute a named plugin route', () => {
    // Parse literals instead of scanning prose. Namespace builders such as `/v1/p/${pluginId}` are
    // allowed; a concrete plugin name in a library route sends a request around its owner.
    const offenders: string[] = []
    let scanned = 0
    for (const pkg of PACKAGES.filter((item) => item.kind === 'lib')) {
      for (const file of walk(pkg.src)) {
        if (isTestCode(file) || file.includes('/testkit/') || !/\.[cm]?[jt]sx?$/.test(file)) continue
        scanned++
        const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
        const visit = (node: ts.Node): void => {
          if (
            ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddle(node) ||
            ts.isTemplateTail(node)
          ) {
            if (/\/v1\/p\/[a-z][a-z0-9-]*(?:\/|$)/.test(node.text)) offenders.push(`${rel(file)}: ${node.text}`)
          }
          ts.forEachChild(node, visit)
        }
        visit(source)
      }
    }
    expect(scanned).toBeGreaterThan(300)
    expect(offenders.sort()).toEqual([])
    // Parsing every library file takes about a second alone and more than five inside `pnpm test`.
  }, 30_000)

  it('the reserved plugin route segment is spelled the same on both sides of the client/node boundary', () => {
    // Two spellings that must not drift (docs/architecture/packages.md § Package boundaries).
    const client = byName.get('@acorn/client-core')!
    const node = byName.get('@acorn/node-core')!
    const corePaths = readFileSync(join(client.src, 'host/registries/commands/corePaths.ts'), 'utf8')
    const manifest = readFileSync(join(node.src, 'server/plugins/manifest.ts'), 'utf8')
    const segment = /^(?:export )?const PLUGIN_ROUTE_SEGMENT = '([^']+)'/m.exec(corePaths)?.[1]
    expect(segment).toBe('x')
    expect(manifest).toContain(`\`/p/:projectId/${segment}/\${manifest.id}/\``)
  })

  it('protocol modules named for a plugin are an enumerated, shrinking set', () => {
    // A plugin's types can accumulate here. Each survivor has a reason:
    const PLUGIN_NAMED_BASELINE = [
      // The account API is what the relay, the sign-in plugin, and the hosted service say to each other
      // (docs/account-api.md), and the Node's identity file stores its keys. It isn't the `account`
      // plugin's wire, which is the plugin's own routes.
      'account.ts',
      'accountKeys.ts',
      'accountToken.ts',
      // `NoteLocation` addresses a task, workspace or global scope, which is core's own scheme.
      'notes.ts',
    ]
    // These names use core vocabulary rather than naming plugin dependencies.
    const NAME_COLLISIONS = ['agentContext.ts', 'contextMenus.ts', 'contextTime.ts']
    // Git is also core's VCS vocabulary. A `git` file name alone cannot imply plugin ownership.
    const pluginNames = PACKAGES.filter((p) => p.kind === 'plugin' && p.name !== '@acorn/plugin-git').map((p) =>
      p.name.replace('@acorn/plugin-', ''),
    )
    const proto = byName.get('@acorn/protocol')!
    const named = walk(proto.src)
      // Source ownership folders do not change whether a module names a plugin.
      .map((f) => basename(f))
      .filter((f) => !f.endsWith('.test.ts'))
      .filter((f) => !NAME_COLLISIONS.includes(f))
      // Matched on the file name, not the contents: a comment can't create a dependency, and scanning
      // prose for 'context' or 'http' would flag half of core's English.
      .filter((f) =>
        pluginNames.some((n) =>
          f
            .toLowerCase()
            .replace(/s?\.ts$/, '')
            .includes(n.replace(/s$/, '')),
        ),
      )
    expect([...new Set(named)].sort()).toEqual([...PLUGIN_NAMED_BASELINE].sort())
  })

  it('core never names a plugin', () => {
    // The claim docs/plugins/adding-a-contribution.md § Adding a plugin contribution makes: a fourth tracker, harness or
    // terminal-shaped plugin is one roster line and no core edit. A plugin id spelled inside
    // `packages/*` is how that claim stops being true, so each surviving one is named here with its
    // reason and the list may only shrink.
    //
    // Production code only. A test naming a plugin is a fixture, and counting those would make this
    // impossible to zero, the same reasoning the schema and testkit ratchets use. `packages/plugin-api`
    // is exempt whole: a facade names plugins in its re-export paths, which is what a facade is.
    //
    // Ten roster ids are also core's own words. Where that is the whole reason, the entry says so.
    const NAMES_A_PLUGIN_OK = new Map([
      // The shared review views: a diff line opens in the `editor` pane, as the changes pane's does, and
      // the Linked issues section enriches Linear tickets through the host's ref resolution.
      ['packages/change-request-ui/src/views/ChangeRequestDiff.tsx', "'editor' is the pane a diff line opens in"],
      ['packages/change-request-ui/src/views/detailModel.ts', "'linear' is the provider of the linked tickets"],
      ['packages/protocol/src/data/dataSources.ts', 'preview is a query mode, not the preview plugin'],
      ['packages/protocol/src/transport/relay.ts', "'browser' is the relay's stream kind for a phone's browser"],
      ['packages/node-core/src/server/db/schema.ts', "'account' is the provider account column of a connection row"],
      ['packages/dashboards-core/src/plan.ts', "'account' is a field name in a data plan"],
      ['packages/client-core/src/features/dashboards/EquivalenceForm.tsx', "'account' is a field name in a data plan"],
      ['packages/plugin-types/src/contracts/data.ts', 'preview is a published query mode, not the preview plugin'],
      ['packages/plugin-types/src/contracts/coreProjects.ts', "'terminal' is a project setup-script trigger"],
      ['packages/plugin-types/src/contracts/agents.ts', "'context' is a review-input provenance kind"],
      ['packages/node-core/src/server/dataSources/runtime.ts', 'preview is a query mode, not the preview plugin'],
      [
        'packages/client-core/src/features/dataSources/SourceQueryEditor.tsx',
        'preview is a data-query mode, not the preview plugin',
      ],
      ['packages/client-core/src/features/dashboards/studio/PanelStudio.tsx', 'preview is a dashboard run mode'],
      ['packages/client-core/src/features/dashboards/studio/stageFormParts.tsx', 'context is a binding address'],
      ['packages/client-core/src/features/dashboards/dashboardClient.ts', 'preview is a dashboard run mode'],
      ['packages/client-core/src/features/dataSources/fieldPickerModel.ts', 'context is a binding address'],
      ['packages/dashboards-core/src/outline.ts', 'context is a binding address; database is a Lucide icon name'],
      [
        'packages/dashboards-core/src/panelGuide.ts',
        "context is a binding address; 'github' is a worked example's source, which the GitHub plugin's tests keep valid",
      ],
      ['packages/node-core/src/server/dashboards/run.ts', 'context is a binding address and preview is a run mode'],
      ['packages/node-core/src/server/dataSources/coreTasks.ts', 'context is a binding address in a starter plan'],
      ['packages/node-core/src/server/queries/sourceContext.ts', 'context is a host binding'],
      ['packages/node-core/src/server/queries/validation.ts', 'context is a binding address'],
      ['packages/protocol/src/dashboards/panels.ts', 'preview is a dashboard run mode'],
      ['packages/protocol/src/data/queries/contextTime.ts', 'context is a binding address'],
      ['packages/protocol/src/data/queries/dataQueryResolution.ts', 'context is a binding address'],
      ['packages/protocol/src/data/values/dataBindings.ts', 'context is a binding address'],
      // `terminal` the UI style pack, which is a shape-and-density choice with no plugin behind it.
      ['packages/client-core/src/features/settings/StyleGallery.tsx', "the 'terminal' UI style"],
      ['packages/client-core/src/features/settings/uiStyles.ts', "the 'terminal' UI style"],
      ['packages/client-core/src/host/frames/PluginFrame.tsx', "the 'terminal' UI style, passed to a frame"],
      ['packages/client-core/src/host/tree/RemoteTree.tsx', "the 'terminal' UI style, passed to a tree"],
      // `terminal` the client app a plugin's manifest can list in `clients`.
      ['packages/protocol/src/plugin/clients.ts', "the 'terminal' client app"],
      // `terminal` the moment a setup script runs, and `terminal` the command palette category.
      ['packages/client-core/src/features/settings/ProjectConfigTabs.tsx', "the 'terminal' setup-script trigger"],
      ['packages/node-core/src/server/routes/projects/projects.ts', "the 'terminal' setup-script trigger"],
      ['packages/node-core/src/server/worktrees/taskWorktree.ts', "the 'terminal' setup-script trigger"],
      ['packages/protocol/src/transport/api/projects.ts', "the 'terminal' setup-script trigger"],
      ['packages/client-core/src/host/registries/commands/commands.ts', "the 'terminal' command category"],
      // `terminal` the channel prefix of core's own `terminal:sessions-changed` event, which is a noun
      // and not the roster id. Any plugin that starts a session emits it and the shell hears it
      // (@acorn/protocol/nodeEvents.ts).
      ['packages/protocol/src/plugin/manifest/commandDescriptors.ts', "the 'terminal' command category"],
      // `terminal` an agent controller and a driver kind; `context` an agent input part.
      ['packages/protocol/src/agents/agentContext.ts', "'context' the agent input part"],
      ['packages/protocol/src/transport/extensionBridge.ts', "'context' the agent input part the sidebar sends"],
      ['packages/client-core/src/features/agent/contextSnapshot.ts', "'context' the agent input part"],
      ['packages/client-core/src/host/chrome/chromeData.ts', "'context' the agent input part"],
      ['packages/node-core/src/server/plugins/coreFacets.ts', "'context' the core facet name"],
      [
        'packages/node-core/src/server/plugins/nodePluginWorker.ts',
        "'context' the RPC path and 'http' the Node builtin",
      ],
      ['packages/protocol/src/plugin/nodeBuiltins.ts', "'http' the Node builtin family"],
      ['packages/node-core/src/server/plugins/storagePolicy.ts', "'memory' the SQLite temp_store value"],
      // `database` the layer a workflow definition was found in: a row in acorn's own store rather
      // than a file somebody committed. Nothing to do with the database plugin.
      // Where a task's terminals live is a node question, asked of the roster
      // (infra/node/hostCapabilities.ts). Sanctioned permanently: "does this host have that plugin"
      // is the host's own question, and the probe is what lets a compiled plugin's absence degrade
      // cleanly rather than crash. What stays out of core is each decision that uses the answer, not
      // the asking.
      ['packages/client-core/src/features/tabs/TabRail.tsx', 'the host-capability probe'],
      ['packages/client-core/src/features/settings/ProjectSettings.tsx', 'the host-capability probe'],
      // `github` the website an installable plugin comes from, which is a different thing wearing the
      // same word, and `github` the brand mark every glyph named `brand:github` resolves through.
      ['packages/client-core/src/features/settings/plugins/InstallPlugin.tsx', "'github' the install source kind"],
      ['packages/client-core/src/host/trust/approval.ts', "'github' the install source kind"],
      ['packages/node-core/src/server/agentTools/pluginRequests.ts', "'github' the install source kind"],
      ['packages/protocol/src/plugin/source.ts', "'github' the shared install source kind"],
      ['packages/client-core/src/kit/tokens/brandMarks.ts', "'github' the brand mark"],
      // The rest, each a plain collision with a word core already had.
      ['packages/client-core/src/features/editor/DocumentSurface.tsx', "'editor' the rectangle kind"],
      ['packages/client-core/src/kit/components/content/Rectangle.tsx', "'editor' the rectangle kind"],
      ['packages/client-core/src/host/trust/permissions.ts', "'database' a Lucide icon name"],
      ['packages/client-core/src/kit/components/inputs/IconPicker.tsx', "'database' and 'terminal', Lucide icon names"],
      ['packages/protocol/src/integrations/mcp.ts', "'http' the MCP transport"],
      ['packages/protocol/src/chrome/settingsPages.ts', "'agents' the settings rail group"],
      // Shared by both hosts so the terminal lists the same pages. Search words name the services a
      // Services page lists, which is text a person types, not a branch on a plugin.
      [
        'packages/client-core/src/features/settings/corePages.ts',
        "'agents' the settings rail group, and service names as search words",
      ],
    ])

    // A `//` outside a string starts a comment. Prose is allowed to name a plugin. A `//` inside a multi-line template
    // literal truncates early, which can only hide a match, never invent one.
    const codeOnly = (source: string): string =>
      source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((line) => {
          let quote: string | null = null
          for (let i = 0; i < line.length; i++) {
            const ch = line[i]
            if (quote) {
              if (ch === '\\') i++
              else if (ch === quote) quote = null
            } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
            else if (ch === '/' && line[i + 1] === '/') return line.slice(0, i)
          }
          return line
        })
        .join('\n')

    // Core's `git` literals name the VCS and commands, not the Git plugin. Check explicit package,
    // route, and source ids separately so this collision does not hide a real plugin dependency.
    const roster = new Set(
      PACKAGES.filter((p) => p.kind === 'plugin' && p.name !== '@acorn/plugin-git').map((p) =>
        p.name.replace('@acorn/plugin-', ''),
      ),
    )
    const namesGitPlugin = (source: string): boolean =>
      /@acorn\/plugin-git\b|\/v1\/p\/git(?:\/|\b)|\bgit\.worktrees\b/.test(codeOnly(source))
    const namesAPlugin = (source: string): string[] => {
      const found = new Set<string>()
      for (const m of codeOnly(source).matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)) {
        const literal = m[1] ?? m[2]
        if (roster.has(literal)) found.add(literal)
      }
      return [...found].sort()
    }

    const offenders: string[] = []
    const matched = new Set<string>()
    let scanned = 0
    for (const pkg of PACKAGES.filter((p) => p.kind === 'lib' && p.name !== '@acorn/plugin-api')) {
      for (const file of walk(pkg.src)) {
        if (isTestCode(file)) continue
        scanned++
        const source = readFileSync(file, 'utf8')
        if (namesGitPlugin(source)) offenders.push(`${rel(file)}: git plugin reference`)
        const names = namesAPlugin(source)
        if (!names.length) continue
        matched.add(rel(file))
        if (!NAMES_A_PLUGIN_OK.has(rel(file))) offenders.push(`${rel(file)}: ${names.join(', ')}`)
      }
    }
    expect(offenders.sort()).toEqual([])
    // And no exception outlives the code it excuses.
    expect([...NAMES_A_PLUGIN_OK.keys()].filter((path) => !matched.has(path)).sort()).toEqual([])

    // Anti-vacuity: the walk covers core, the matcher finds a name in code, and does not find one in
    // the prose around it.
    expect(scanned).toBeGreaterThan(300)
    expect(namesAPlugin("const x = 'linear'")).toEqual(['linear'])
    expect(namesGitPlugin("import x from '@acorn/plugin-git/client/index.ts'")).toBe(true)
    expect(namesGitPlugin("const x = 'git'")).toBe(false)
    expect(namesAPlugin('const x = "github"')).toEqual(['github'])
    expect(namesAPlugin("// this used to branch on 'linear'")).toEqual([])
    expect(namesAPlugin("/* moved to 'github' */")).toEqual([])
    expect(namesAPlugin("const url = 'https://example.com' // and 'linear'")).toEqual([])
  })

  it('only core reaches the machine identity store', () => {
    // Core seams are not reachable around (docs/architecture/packages.md § Package boundaries).
    const IDENTITY_STORE_OK = new Set(['packages/node-core', 'apps/node'])
    const offenders = PACKAGES.flatMap((p) =>
      walk(p.src)
        .filter((f) => !/\.test\.tsx?$/.test(f))
        .filter((f) => /\bACTIVE_IDENTITY\b\s*[.:=)]/.test(readFileSync(f, 'utf8')))
        .map(() => relative(ROOT, p.dir)),
    )
    expect([...new Set(offenders)].filter((p) => !IDENTITY_STORE_OK.has(p)).sort()).toEqual([])
    // Anti-vacuity: the regex must still match the declaration and the two reads in the auth middleware.
    expect([...new Set(offenders)]).toContain('packages/node-core')
  })

  it('only custody touches the third-party plugin cache and trust store', () => {
    // Core seams are not reachable around (docs/architecture/packages.md § Package boundaries).
    // client-core/host/plugins/host.ts is the one door on the renderer side, speaking hashes and
    // decisions only.
    // Three hosts, one store each. `apps/desktop` reaches it from its helper, `apps/tui` from its own
    // custody module, which is the only file in that package that names either class
    // (the rule below holds it there), and `apps/mobile` keeps the rules' own classes in the page, since
    // a phone's browser has no second process (docs/mobile/plugin-custody.md).
    const PLUGIN_STORE_OK = new Set(['packages/custody', 'apps/desktop', 'apps/tui', 'apps/mobile'])
    const offenders = PACKAGES.flatMap((p) =>
      walk(p.src)
        .filter((f) => /\b(?:PluginCache|PluginTrustStore|BundleCache|TrustStore)\b/.test(readFileSync(f, 'utf8')))
        .map(() => relative(ROOT, p.dir)),
    )
    expect([...new Set(offenders)].filter((p) => !PLUGIN_STORE_OK.has(p)).sort()).toEqual([])
    // Anti-vacuity: the regex must still find the classes and their tests.
    expect([...new Set(offenders)]).toContain('packages/custody')
  })

  it('nothing in the tree imports electron', () => {
    // One shell, Tauri, and no Electron dependency in any manifest (docs/shell.md). A flat ban, so
    // there is nothing to exempt and nothing to shrink.
    //
    // A source scan as well as an edge scan, because a lazy adapter can reach for electron through
    // `createRequire` rather than an import, which an edge scan alone would miss.
    const naming = [...new Set(EDGES.filter((e) => e.target.external === 'electron').map((e) => e.fromFile))]
    expect(naming.map(rel).sort()).toEqual([])
    // Any call whose sole argument is the string, which covers
    // `createRequire(import.meta.url)('electron')`. Comments are stripped so prose about Electron
    // is not a failure.
    const LAZY_REQUIRE = /\(\s*['"]electron['"]\s*\)/
    const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const files = PACKAGES.flatMap((p) => walk(p.src))
    expect(
      files
        .filter((f) => LAZY_REQUIRE.test(withoutComments(readFileSync(f, 'utf8'))))
        .map(rel)
        .sort(),
    ).toEqual([])
    // And out of the manifests, so nobody reinstalls it by accident.
    const manifestOf = (p: Pkg) =>
      JSON.parse(readFileSync(join(p.dir, 'package.json'), 'utf8')) as Record<
        string,
        Record<string, string> | undefined
      >
    const declares = (p: Pkg, name: string) =>
      ['dependencies', 'devDependencies'].some((field) => manifestOf(p)[field]?.[name])
    expect(
      PACKAGES.filter((p) => declares(p, 'electron'))
        .map((p) => p.name)
        .sort(),
    ).toEqual([])

    // Anti-vacuity: an empty result has to mean "nothing matched", not "nothing was scanned". Each of
    // the three scans is shown finding something it should.
    expect(files.length).toBeGreaterThan(500)
    expect(LAZY_REQUIRE.test(`const e = createRequire(import.meta.url)('electron')`)).toBe(true)
    expect(LAZY_REQUIRE.test(`// createRequire(import.meta.url)('electron') is what this replaced`)).toBe(true)
    expect(withoutComments(`// createRequire(import.meta.url)('electron')`)).toBe('')
    expect(EDGES.some((e) => e.target.external === '@tauri-apps/api')).toBe(true)
    expect(PACKAGES.filter((p) => declares(p, 'typescript')).length).toBeGreaterThan(5)
  })

  it('the Tauri surface stays inside the shell', () => {
    // The renderer's one door to a host is the platform seam, and the bridge that fills it is the only
    // file that may name a Tauri binding (docs/testing/layers.md § Test layers). `src/client` is the
    // renderer and shares this package with the shell, so the rule names the shell folder rather than
    // the package.
    const SHELL = join(ROOT, 'apps', 'desktop', 'src', 'shell') + '/'
    const naming = [...new Set(EDGES.filter((e) => e.target.external === '@tauri-apps/api').map((e) => e.fromFile))]
    expect(
      naming
        .filter((f) => !f.startsWith(SHELL))
        .map(rel)
        .sort(),
    ).toEqual([])
    // Anti-vacuity: the bridge must still be the file that carries it.
    expect(naming.map(rel)).toContain('apps/desktop/src/shell/bridge.ts')
  })

  it('the platform seam is the only door to the host (shrinking baseline)', () => {
    // A source scan rather than a graph edge, because the global is read rather than imported:
    // `acornGlobal` is module-private inside platform/index.ts, so `window.acorn` is the only spelling
    // left to police. Comments are stripped. Tests are exempt permanently: stubbing
    // `globalThis.window` is how the platform implementation gets exercised.
    const READS_GLOBAL = /\bwindow\s*(?:\.\s*acorn\b|\?\.\s*acorn\b|\[\s*['"]acorn['"]\s*\])/
    const readsHostGlobal = (source: string): boolean =>
      READS_GLOBAL.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
    const SEAM = join(ROOT, 'packages', 'client-core', 'src', 'infra', 'platform') + '/'
    // The bridge writes the global rather than reading it, so it doesn't match. Named here so the
    // next implementation knows where the other end of this contract lives.
    const files = PACKAGES.flatMap((p) => walk(p.src))
      .filter((f) => !isTestCode(f) && !f.startsWith(SEAM))
      .filter((f) => readsHostGlobal(readFileSync(f, 'utf8')))
    // Baseline, not an allowlist: entries may only be removed. If the seam
    // doesn't carry what you need, widen the seam.
    const PLATFORM_BASELINE: string[] = []
    expect(files.map(rel).sort()).toEqual(PLATFORM_BASELINE)
    // Anti-vacuity: the predicate must still recognise the forms it exists to catch.
    expect(readsHostGlobal('const off = window.acorn?.onClosePane?.(cb)')).toBe(true)
    expect(readsHostGlobal('window.acorn?.preview?.evict(taskId)')).toBe(true)
    expect(readsHostGlobal('if (!window.acorn?.terminal) return null')).toBe(true)
    expect(readsHostGlobal("window['acorn'].nodeFetch(id, req)")).toBe(true)
    expect(readsHostGlobal('// the `window.acorn` global is declared in the platform seam')).toBe(false)
    expect(readsHostGlobal('const w = window.acornish')).toBe(false)
    // And the seam itself must still be doing the reading, or it's been hollowed out.
    expect(readsHostGlobal(readFileSync(join(SEAM, 'index.ts'), 'utf8'))).toBe(true)
  })

  it('only the Node-aware picker and the device install target open the folder picker', () => {
    // The picker returns a path on this client's disk. A caller that sends it to a Node has to check
    // that the Node is local first, and that check is easy to forget, so `pickNodeFolder` makes it for
    // everyone (docs/architecture/packages.md § Runtime rules).
    const CALLS_PICKER = /\bpickFolder\s*\(/
    const callsPicker = (source: string): boolean =>
      CALLS_PICKER.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
    const callers = PACKAGES.flatMap((p) => walk(p.src))
      .filter((f) => !isTestCode(f) && callsPicker(readFileSync(f, 'utf8')))
      .map(rel)
      .sort()
    expect(callers).toEqual([
      'packages/client-core/src/features/settings/plugins/InstallPlugin.tsx',
      'packages/client-core/src/features/workspaces/addProject.ts',
    ])
    // Anti-vacuity: the declaration isn't a call, and prose about the picker isn't one either.
    expect(callsPicker('const path = await pickFolder()')).toBe(true)
    expect(callsPicker('export const pickFolder = async (): Promise<string | null> =>')).toBe(false)
    expect(callsPicker('// `pickFolder()` is for paths this device reads')).toBe(false)
  })

  it('the terminal client keeps custody out of everything that draws', () => {
    // The desktop runs the renderer and the broker in two processes, so "the renderer never holds a
    // token" is structural. The TUI is one process, so the same promise is a module boundary instead,
    // and this is it (docs/tui/process.md § Shell and broker in one process). Custody — the token
    // store, the fleet store, the broker, pairing — is reachable from the process model and from the
    // seam that installs it, and from nothing that draws a cell.
    //
    // `plugins/custody.ts` is on the list for the same reason `platform.ts` is: it is what the seam
    // installs, it holds bundles and consent rather than a token, and nothing in it draws. It is also
    // the only file in this package allowed to name `PluginCache` or `PluginTrustStore` (the rule
    // above), so widening this does not widen that.
    const MAY_HOLD_A_TOKEN = /^apps\/tui\/src\/(node\/|platform\.ts$|plugins\/custody\.ts$)/
    const importers = [
      ...new Set(
        EDGES.filter((e) => e.fromPkg.name === '@acorn/tui' && !isTestCode(e.fromFile))
          .filter((e) => e.target.pkg?.name === '@acorn/custody')
          .map((e) => rel(e.fromFile)),
      ),
    ].sort()
    expect(importers.filter((file) => !MAY_HOLD_A_TOKEN.test(file))).toEqual([])
    // Anti-vacuity: the seam must still be the thing that installs the broker.
    expect(importers).toContain('apps/tui/src/platform.ts')
  })

  it('the phone’s web app holds no custody and no Node code', () => {
    // A phone's browser keeps its device token under a key it won't hand over, in the one module that
    // reads it (docs/relay/phone-channel.md). Custody and the Node's own code are for processes that run
    // on a computer, and none of it belongs in what the browser loads. The one exception is the custody
    // rules, which have no host in them (the rule below), so the phone makes the decisions a computer does.
    const importers = EDGES.filter((e) => e.fromPkg.name === '@acorn/mobile' && !isTestCode(e.fromFile))
      .filter((e) => ['@acorn/custody', '@acorn/node-core'].includes(e.target.pkg?.name ?? ''))
      .filter((e) => e.spec !== '@acorn/custody/rules')
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect(importers).toEqual([])
    // Anti-vacuity: the phone must still be what opens the channel, and what keeps plugin bundles.
    expect(EDGES.some((e) => e.fromPkg.name === '@acorn/mobile' && e.target.pkg?.name === '@acorn/channel')).toBe(true)
    expect(EDGES.some((e) => e.fromPkg.name === '@acorn/mobile' && e.spec === '@acorn/custody/rules')).toBe(true)
  })

  it('the custody rules reach no host, so a computer and a phone run the same ones', () => {
    // `packages/custody/src/rules/` decides what a plugin bundle is worth and how consent is recorded
    // (docs/security/plugin-bundles.md). A phone's browser loads it, so it can't import `node:`, a Node
    // package, or the rest of custody, which are all for a computer. Storage, hashing, and the logger
    // arrive as arguments.
    const offenders = EDGES.filter(
      (e) => /\/packages\/custody\/src\/rules\//.test(e.fromFile) && !isTestCode(e.fromFile),
    )
      .filter(
        (e) =>
          e.spec.startsWith('node:') ||
          e.target.pkg?.name === '@acorn/node-core' ||
          (e.target.pkg?.name === '@acorn/custody' && !/\/packages\/custody\/src\/rules\//.test(e.target.file ?? '')),
      )
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect(offenders).toEqual([])
    expect(EDGES.some((e) => /\/packages\/custody\/src\/rules\//.test(e.fromFile))).toBe(true)
  })

  it('the channel library reaches the network only through a socket it is handed', () => {
    // A Node and a phone's browser run the same code (docs/relay/phone-channel.md), so it can't import
    // what only one of them has.
    const offenders = EDGES.filter((e) => e.fromPkg.name === '@acorn/channel' && !isTestCode(e.fromFile))
      .filter((e) => e.spec.startsWith('node:') || e.spec === 'ws')
      .filter((e) => !rel(e.fromFile).endsWith('/testkit.ts'))
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect(offenders).toEqual([])
    expect(EDGES.some((e) => e.fromPkg.name === '@acorn/channel')).toBe(true)
  })

  it('the terminal focus store knows the keyboard and not the screen', () => {
    // `apps/tui/src/keys/` is the keyboard's: five levels, one settle pass, and no idea which region
    // is the rail (docs/tui/focus.md § Focus regions). Everything the shell knows about its own
    // arrangement arrives through `setTopology` and `setPaneCycler`, installed from `chrome/Shell.tsx`.
    // An import the other way lets a key module find a region by spelling its id.
    const reaching = EDGES.filter((e) => e.fromPkg.name === '@acorn/tui' && !isTestCode(e.fromFile))
      .filter((e) => /\/src\/keys\//.test(e.fromFile))
      .filter((e) => e.target.pkg?.name === '@acorn/tui')
      .filter((e) => !!e.target.file && /\/src\/(chrome|kit)\//.test(e.target.file))
      .map((e) => `${rel(e.fromFile)} => ${rel(e.target.file!)}`)
    expect([...new Set(reaching)].sort()).toEqual([])
    // Anti-vacuity: the scan must still be seeing this package's key modules at all.
    const scanned = EDGES.filter((e) => e.fromPkg.name === '@acorn/tui' && /\/src\/keys\//.test(e.fromFile))
    expect(scanned.length).toBeGreaterThan(5)
  })

  it('client code never imports node code, and vice versa', () => {
    const crossed = firstParty
      .filter((e) => !e.isTest)
      .filter((e) => {
        const from = side(e.fromPkg, e.fromFile)
        const to = side(e.target.pkg!, e.target.file!)
        return (from === 'client' && to === 'node') || (from === 'node' && to === 'client')
      })
      .map((e) => `${rel(e.fromFile)} => ${rel(e.target.file!)}`)
    expect([...new Set(crossed)].sort()).toEqual([])
  })

  it('plugin-api is a facade: re-exports only, and only of the core packages', () => {
    // The moment the facade grows behaviour of its own it becomes another core package with its own
    // bugs. `@acorn/diff-document` is on the list because `ui/diff` publishes the document types the
    // viewer's port is written in (docs/diff-rendering/document.md § The document).
    const api = PACKAGES.find((p) => p.name === '@acorn/plugin-api')!
    const CORE = new Set([
      '@acorn/node-core',
      '@acorn/client-core',
      '@acorn/protocol',
      '@acorn/plugin-api',
      '@acorn/diff-document',
    ])
    const foreign = EDGES.filter(
      (e) => e.fromPkg.name === api.name && e.target.pkg && !CORE.has(e.target.pkg.name),
    ).map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    // Re-exports only: no plain imports, and no declarations. `export … from` is the whole file.
    const DECLARES = /^\s*(import\s|export\s+(const|let|var|function|class|default|async)\b)/m
    // Deliberately not isTestCode(), which would also exempt src/testkit.ts: the entrypoint a
    // plugin's node-environment suite imports, and the one that most needs the no-components rule below.
    const entrypoints = walk(api.src).filter((f) => !/\.test\.tsx?$/.test(f))
    const declaring = entrypoints.filter((f) => DECLARES.test(readFileSync(f, 'utf8'))).map(rel)
    // Only the frame-safe ui/index.ts and compiled-host ui/host.ts barrels may re-export a `.tsx`
    // module, or that entrypoint stops loading from a plugin's node-environment suite.
    //
    // A direct-specifier grep for a transitive property, so it's incomplete: `/client` reaches
    // client-core's keybindings registry in two hops, and `.tsx` isn't the only way to lose node-safety
    // — a dependency that reads `window` at module scope does it from a plain `.ts` too.
    // packages/plugin-api/src/entrypoints.test.ts is what actually knows; this stays because it's
    // instant and names the offending specifier.
    const componentEntrypoints = new Set([
      'packages/plugin-api/src/ui/index.ts',
      'packages/plugin-api/src/ui/dashboards.ts',
      'packages/plugin-api/src/ui/data-sources.ts',
      'packages/plugin-api/src/ui/host.ts',
    ])
    const componentLeak = entrypoints
      .filter((f) => !componentEntrypoints.has(rel(f)))
      .flatMap((f) =>
        (readFileSync(f, 'utf8').match(/'@acorn\/[^']+\.tsx'/g) ?? []).map((spec) => `${rel(f)}: ${spec}`),
      )
    expect(entrypoints.length).toBeGreaterThanOrEqual(4) // anti-vacuity: the walker found the entrypoints
    expect([...new Set([...foreign, ...declaring, ...componentLeak])].sort()).toEqual([])
  })

  it('client-core kit/ is pure presentation: props in, DOM out', () => {
    // kit/ is what @acorn/plugin-api/ui re-exports, so its import edges are the design-system contract.
    //
    // An allowlist of destinations within client-core, not a denylist of data modules, because a
    // denylist silently stops covering the next directory someone adds. kit/ may import kit/ and
    // infra/highlight/ (the shiki highlighter the diff model colours through). Other packages have
    // their own import rules.
    //
    // Type-only imports count too. A type owned by a feature still makes the kit depend on that
    // feature. kit/diff/DiffRows.tsx reaches kit/lib/state/draftState, which touches localStorage,
    // because the draft belongs to the comment box.
    //
    const UI_MAY_IMPORT = (file: string): boolean => {
      const p = rel(file)
      if (!p.startsWith('packages/client-core/src/')) return false
      const inner = p.slice('packages/client-core/src/'.length)
      return inner.startsWith('kit/') || inner.startsWith('infra/highlight/')
    }
    const uiDir = join(ROOT, 'packages/client-core/src/kit')
    const kitImportOffenders = (fromFile: string, specs: readonly string[]): string[] =>
      specs.flatMap((spec) => {
        const target = resolveSpec(fromFile, spec)
        if (!target.file || target.pkg?.name !== '@acorn/client-core' || UI_MAY_IMPORT(target.file)) return []
        return [`${rel(fromFile)}: ${spec}`]
      })
    const scanned = walk(uiDir).filter((file) => !isTestCode(file)).length
    const offenders = EDGES.filter(
      (edge) => edge.fromFile.startsWith(uiDir + '/') && !isTestCode(edge.fromFile),
    ).flatMap((edge) => kitImportOffenders(edge.fromFile, [edge.spec]))
    // Anti-vacuity: the walker must actually be finding the design system.
    expect(scanned).toBeGreaterThan(15)
    const syntheticFile = join(uiDir, 'components/overlays/tips.tsx')
    const forbiddenSpec = '../../../features/tabs/railMarkers'
    for (const statement of [
      `import type { RailMarkerDot } from '${forbiddenSpec}'`,
      `import { type RailMarkerDot } from '${forbiddenSpec}'`,
      `export type { RailMarkerDot } from '${forbiddenSpec}'`,
    ]) {
      const specs = Array.from(statement.matchAll(IMPORT_RE), (match) => match[2])
      expect(kitImportOffenders(syntheticFile, specs)).toEqual([`${rel(syntheticFile)}: ${forbiddenSpec}`])
    }
    expect([...new Set(offenders)].sort()).toEqual([])
  })

  it('a kit component module does nothing at import', () => {
    // The renderer build declares these files side-effect-free (apps/desktop/vite.config.ts), so the
    // bundler drops any whose exports nothing uses. Work done at module scope in one of them would be
    // dropped with it, silently and only in a production build: a registration that never happens, a
    // listener that is never added. So the top level may only import, declare, and hang a
    // subcomponent on a component (`Menu.Item = ...`). A bare import is allowed only for a stylesheet,
    // which Vite keeps whatever the rule says.
    const inert = (node: ts.Expression | undefined): boolean => {
      if (!node) return true
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
        return inert(node.expression)
      if (
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node) ||
        ts.isIdentifier(node) ||
        ts.isLiteralExpression(node)
      )
        return true
      if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind))
        return true
      if (ts.isTaggedTemplateExpression(node)) return node.tag.getText() === 'String.raw'
      if (ts.isArrayLiteralExpression(node)) return node.elements.every((e) => inert(e))
      if (ts.isObjectLiteralExpression(node)) {
        return node.properties.every((p) =>
          ts.isPropertyAssignment(p)
            ? inert(p.initializer)
            : ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p),
        )
      }
      return false
    }
    const offenders: string[] = []
    let scanned = 0
    for (const file of walk(join(ROOT, 'packages/client-core/src/kit/components'))) {
      if (!file.endsWith('.tsx') || isTestCode(file)) continue
      scanned++
      const source = ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      )
      const declared = new Set<string>()
      for (const statement of source.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name) declared.add(statement.name.text)
        if (ts.isVariableStatement(statement))
          for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) declared.add(d.name.text)
      }
      for (const statement of source.statements) {
        if (ts.isImportDeclaration(statement)) {
          const spec = (statement.moduleSpecifier as ts.StringLiteral).text
          if (statement.importClause || spec.endsWith('.css')) continue
        } else if (
          ts.isFunctionDeclaration(statement) ||
          ts.isInterfaceDeclaration(statement) ||
          ts.isTypeAliasDeclaration(statement) ||
          ts.isExportDeclaration(statement)
        ) {
          continue
        } else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
          continue
        } else if (
          ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.every((d) => inert(d.initializer))
        ) {
          continue
        } else if (
          ts.isExpressionStatement(statement) &&
          ts.isBinaryExpression(statement.expression) &&
          statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(statement.expression.left) &&
          ts.isIdentifier(statement.expression.left.expression) &&
          declared.has(statement.expression.left.expression.text) &&
          inert(statement.expression.right)
        ) {
          continue
        }
        offenders.push(`${rel(file)}:${source.getLineAndCharacterOfPosition(statement.getStart()).line + 1}`)
      }
    }
    expect(scanned).toBeGreaterThan(30)
    expect(offenders).toEqual([])
  })

  it('the command registry and its graph draw nothing', () => {
    // docs/command-palette-and-shortcuts.md. Registration, availability, the
    // execution context and the graph projection are what the desktop and the terminal share; the
    // rectangle each of them draws is not. One import of a component from this folder and the other
    // host can't use it, so the session stops being host-neutral and each renderer goes back to owning
    // its own transitions.
    //
    // Two destinations, and a component is either. A component in this repo is a `.tsx` file
    // (docs/conventions.md § Files); `host/palette/` is a renderer's own controller even where a file
    // in it happens to be `.ts`. The same line keybindings.ts's header already draws for a different
    // reason: this folder has to stay importable from a bare-Node test run.
    const dir = /\/packages\/client-core\/src\/host\/registries\/commands\//
    const reaching = EDGES.filter((e) => dir.test(e.fromFile) && !isTestCode(e.fromFile))
      .filter((e) => !!e.target.file)
      .filter((e) => e.target.file!.endsWith('.tsx') || /\/client-core\/src\/host\/palette\//.test(e.target.file!))
      .map((e) => `${rel(e.fromFile)}: ${e.spec}`)
    expect([...new Set(reaching)].sort()).toEqual([])
    // Anti-vacuity: the scan must still be seeing the folder's imports at all.
    expect(EDGES.filter((e) => dir.test(e.fromFile)).length).toBeGreaterThan(5)
  })

  // ── The palette is one session, and every row in it is a command ────────────────────────────────
  //
  // Five properties (docs/command-palette-and-shortcuts.md). What these stop is drift, which is cheap
  // and quiet in every direction.

  const SESSION = 'packages/client-core/src/host/registries/commands/sessionStore.ts'
  // Each host in two files: the one that builds the session and captures the identity, and the one
  // that draws the rows.
  const HOST_ADAPTERS = [
    'packages/client-core/src/host/palette/paletteView.ts',
    'apps/tui/src/chrome/paletteSession.ts',
  ]
  const HOST_RENDERERS = ['packages/client-core/src/host/palette/CommandPalette.tsx', 'apps/tui/src/chrome/Palette.tsx']

  it('has exactly one palette session, and both hosts render that one', () => {
    // Two hosts each owning the query, the order, the cursor and the invocation would mean a nested or
    // asynchronous command has to be built twice, or is built once and missing from the other product.
    // The three source trees a session could plausibly be written in, rather than `apps/` whole: that
    // one holds the desktop's worktree checkouts, which are other copies of this repository.
    const defining = ['packages/client-core/src', 'apps/tui/src', 'apps/desktop/src']
      .flatMap((dir) => walk(join(ROOT, dir)))
      .filter((file) => !isTestCode(file))
      .filter((file) => /\bexport function createCommandSession\b/.test(readFileSync(file, 'utf8')))
      .map(rel)
    expect(defining).toEqual([SESSION])

    // And both hosts reach it. Named rather than derived, because "no host has its own" is only half
    // the property: a host that stopped importing it would pass a count check by drawing nothing.
    for (const host of HOST_ADAPTERS) {
      const edges = EDGES.filter(
        (e) =>
          rel(e.fromFile) === host &&
          e.target.file &&
          (rel(e.target.file) === SESSION ||
            readFileSync(e.target.file, 'utf8').includes("createCommandSession } from './sessionStore.ts'")),
      )
      expect(`${host} builds a session: ${edges.length > 0}`).toBe(`${host} builds a session: true`)
    }
  })

  it('leaves the hosts nothing to compose, fetch or invoke', () => {
    // A renderer draws `rows()`, marks `selectedIndex()` and calls `activate()`. The moment one of
    // them fetches a row or runs a command itself the two products can differ, and that happens without
    // anyone deciding it, when one host needs one more row than the other.
    const FORBIDDEN: [RegExp, string][] = [
      [/\bcreateResource\b/, 'fetches rows itself'],
      [/\bfetch\(/, 'fetches rows itself'],
      [/\bexecuteCommand\b/, 'invokes a command itself'],
      [/\bbuildCommandGraph\b/, 'projects the graph itself'],
      [/\bfuzzyScore\b/, 'ranks the list itself'],
      [/\bSessionRowProvider\b/, 'hands the session rows of its own'],
    ]
    const offences: string[] = []
    for (const host of [...HOST_ADAPTERS, ...HOST_RENDERERS]) {
      const text = readFileSync(join(ROOT, host), 'utf8')
      // Comments are stripped, because prose may name what the rule forbids.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      for (const [pattern, why] of FORBIDDEN) if (pattern.test(code)) offences.push(`${host}: ${why}`)
      // A renderer may not even reach the registry. An adapter may: `paletteView.ts` registers the
      // chord that opens the palette, which is a command like any other one.
      if (HOST_RENDERERS.includes(host) && /\bcommandRegistry\b/.test(code))
        offences.push(`${host}: reads the registry itself`)
    }
    expect(offences.sort()).toEqual([])

    // Anti-vacuity: every file the scan names still exists to be scanned.
    expect([...HOST_ADAPTERS, ...HOST_RENDERERS].filter((host) => !existsSync(join(ROOT, host)))).toEqual([])
  })

  it('gives a plugin no way to draw inside the palette', () => {
    // docs/plugins/commands.md § Command kinds. A plugin returns facts and declares a closed verb; the host
    // draws them. A frame or a remote tree targeting the palette would put one palette per plugin
    // inside the one surface that owns global focus, the reserved keys and every loading and error
    // state — and it would have no terminal half at all.
    const surfaces = readFileSync(join(ROOT, 'packages/protocol/src/plugin/manifest/surfaces.ts'), 'utf8')
    const targets = /target: z\s*\.enum\(\[([^\]]*)\]\)/.exec(surfaces)
    expect(targets).not.toBeNull()
    expect(targets![1]).not.toMatch(/palette/)

    // The same question asked of the slot vocabulary, which is the other place a component is mounted
    // by name.
    const slots = readFileSync(join(ROOT, 'packages/client-core/src/host/registries/extensionPoints/slots.ts'), 'utf8')
    expect(slots).not.toMatch(/'palette'/)
  })

  it('gives a search response no way to choose what selecting it does', () => {
    // docs/command-palette-and-shortcuts/palette-data.md § Palette data. A route answer is untrusted wire input. A
    // result that could name a verb, a route or a URL would make a changing server response more
    // powerful than the manifest somebody reviewed, so the row carries display facts and identity and
    // the manifest's search command owns the one static action.
    const commands = readFileSync(join(ROOT, 'packages/protocol/src/chrome/commands.ts'), 'utf8')
    const item = /export const commandSearchItemSchema = z\.object\(\{([\s\S]*?)\n\}\)/.exec(commands)
    expect(item).not.toBeNull()
    const fields = [...item![1].matchAll(/^\s{2}([a-zA-Z]+):/gm)].map((m) => m[1])
    expect(fields.length).toBeGreaterThan(5) // anti-vacuity: the regex still finds the schema
    expect(fields.filter((f) => /^(action|actions|run|route|url|href|command|verb|onSelect)$/.test(f))).toEqual([])
  })

  it('keeps no palette-row registry beside the command one', () => {
    // A second contribution vocabulary, with `rows` and `invoke`, would have no owner, no capability
    // gate, no disposal and no shortcut, so each would need arranging separately, and only a compiled
    // plugin could supply its callbacks. A plugin that wants live rows contributes a `search` command.
    const registries = join(ROOT, 'packages/client-core/src/host/registries')
    const offenders = walk(registries)
      .filter((file) => /palette/i.test(rel(file)))
      .map(rel)
    expect(offenders).toEqual([])

    // And nothing hands the session a row source.
    const session = readFileSync(join(ROOT, SESSION), 'utf8')
    expect(session).not.toMatch(/SessionRowProvider/)
  })

  it('the package graph is acyclic (turbo topological tasks require it)', () => {
    const adj = new Map<string, Set<string>>(PACKAGES.map((p) => [p.name, new Set<string>()]))
    for (const e of crossPackage) adj.get(e.fromPkg.name)!.add(e.target.pkg!.name)
    const state = new Map<string, number>()
    const cycles: string[] = []
    const visit = (n: string, path: string[]) => {
      if (state.get(n) === 2) return
      if (state.get(n) === 1) {
        cycles.push([...path.slice(path.indexOf(n)), n].join(' -> '))
        return
      }
      state.set(n, 1)
      for (const m of adj.get(n) ?? []) visit(m, [...path, n])
      state.set(n, 2)
    }
    for (const p of PACKAGES) visit(p.name, [])
    expect([...new Set(cycles)].sort()).toEqual([])
  })

  it("the plugin SDK carries no dependency into a stranger's bundle", () => {
    // A third-party client bundle imports `@acorn/plugin-api/ui/sdk`. Its bundler follows value
    // imports through these framework-free SDK modules and the protocol leaves they use. Keep external
    // runtime dependencies out of that closure.
    //
    // The failure this catches: an SDK module taking a protocol constant from the module beside the
    // Zod schemas puts the whole of Zod into every plugin's bundle. The vite config says so in a
    // comment; a comment is not a check.
    //
    // Value imports and re-exports. An `import type` or `export type` is erased, which lets the SDK
    // name protocol types freely. The public sdk.ts entry re-exports private implementation modules.
    const CLAUSE = /\b(?:import|export)\s+(?!type\b)([^'"]*?)\s+from\s*['"]([^'"\n]+)['"]/g
    const BARE = /\bimport\s*['"]([^'"\n]+)['"]/g
    const valueSpecs = (text: string): string[] => {
      const out: string[] = []
      CLAUSE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = CLAUSE.exec(text))) {
        // A named clause of only `type X` entries is type-only in substance.
        const named = m[1].trim().match(/^\{([\s\S]*)\}$/)
        if (named && named[1].split(',').every((part) => !part.trim() || /^type\s/.test(part.trim()))) continue
        out.push(m[2])
      }
      BARE.lastIndex = 0
      while ((m = BARE.exec(text))) out.push(m[1])
      return out
    }

    const entry = join(ROOT, 'packages/client-core/src/host/frames/sdk.ts')
    const seen = new Set<string>([entry])
    const queue = [{ file: entry, path: 'sdk.ts' }]
    const offenders: string[] = []
    let reached = 0
    while (queue.length) {
      const step = queue.shift()!
      reached++
      for (const spec of valueSpecs(readFileSync(step.file, 'utf8'))) {
        const target = resolveSpec(step.file, spec)
        if (target.external) {
          offenders.push(`${step.path} -> ${spec}`)
          continue
        }
        if (!target.file || seen.has(target.file)) continue
        seen.add(target.file)
        queue.push({ file: target.file, path: `${step.path} -> ${spec}` })
      }
    }
    // Anti-vacuity: the walk has to actually reach the modules the SDK is made of.
    expect(reached).toBeGreaterThan(3)
    expect(offenders.sort()).toEqual([])
  })

  it('a plugin contract/ never re-exports its own internals', () => {
    // A contract file must not smuggle the internals back in. Transitively, not just the direct edge:
    // `contract/x -> shared/y -> server/heavy` reaches the implementation in one extra hop, and
    // `side()` classifies `shared` as 'shared', so no other rule stops it.
    const internal = (pkg: Pkg, file: string) => ['client', 'server'].includes(segment(pkg, file))
    const withinPkg = new Map<string, { file: string; spec: string }[]>()
    for (const e of firstParty) {
      if (e.target.pkg!.name !== e.fromPkg.name) continue
      const list = withinPkg.get(e.fromFile) ?? []
      list.push({ file: e.target.file!, spec: e.spec })
      withinPkg.set(e.fromFile, list)
    }
    const leaks: string[] = []
    for (const start of firstParty.filter((e) => isContract(e.fromPkg, e.fromFile))) {
      const pkg = start.fromPkg
      const seen = new Set<string>()
      const queue: { file: string; path: string }[] = [{ file: start.target.file!, path: start.spec }]
      while (queue.length) {
        const step = queue.shift()!
        if (seen.has(step.file)) continue
        seen.add(step.file)
        if (internal(pkg, step.file)) {
          leaks.push(`${rel(start.fromFile)}: ${step.path} (${rel(step.file)})`)
          continue
        }
        for (const next of withinPkg.get(step.file) ?? [])
          queue.push({ file: next.file, path: `${step.path} -> ${next.spec}` })
      }
    }
    expect([...new Set(leaks)].sort()).toEqual([])
  })

  it('plugin server code owns its own schema (shrinking baseline)', () => {
    const SCHEMA_BASELINE: string[] = []
    // Any import from core's db module that isn't exclusively type-only.
    //
    // `[^'"]*?` for the clause, not `[^;]*?`. A clause never contains a quote but a preceding import's
    // specifier does, so in semicolon-free source the lazy match would span two statements.
    const DB_IMPORT_RE = /\bimport\s+(?!type\b)([^'"]*?)\s+from\s*['"]@acorn\/node-core\/server\/db[^'"]*['"]/g
    const importsCoreTables = (text: string): boolean => {
      DB_IMPORT_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = DB_IMPORT_RE.exec(text))) {
        // A named clause of only `type X` entries is type-only in substance.
        const clause = m[1].trim()
        const named = clause.match(/^\{([\s\S]*)\}$/)
        if (named && named[1].split(',').every((part) => !part.trim() || /^type\s/.test(part.trim()))) continue
        return true
      }
      return false
    }
    // Production code only: a test that seeds core's `tasks` or `repo_paths` is legitimate, and counting
    // those would make this ratchet impossible to zero.
    const offenders = PACKAGES.filter((p) => p.kind === 'plugin')
      .filter((p) =>
        walk(p.src)
          .filter((file) => !isTestCode(file))
          .some((file) => importsCoreTables(readFileSync(file, 'utf8'))),
      )
      .map((p) => p.name.replace('@acorn/plugin-', ''))
    expect([...new Set(offenders)].sort()).toEqual([...SCHEMA_BASELINE].sort())
  })

  it('a contribution props type never names a member `ref`', () => {
    // Solid rewrites `ref={value}` on a component into a `ref(r$)` call, so a contribution whose props declare `ref` as
    // data receives a function instead: a reference panel opens with a blank title over an empty frame, and TypeScript
    // can't see it because `ref` lives on `IntrinsicAttributes`. A callback `ref` is the legitimate form, so that's
    // what the rule allows. Scoped to registries/, where the props types that cross a registry call site are declared.
    const dir = join(ROOT, 'packages/client-core/src/host/registries')
    const files = walk(dir).filter((f) => !isTestCode(f))
    // `(el) => void` and `((el) => void) | undefined` are both fine; a type is not.
    const callback = (type: ts.TypeNode): boolean => {
      if (ts.isParenthesizedTypeNode(type)) return callback(type.type)
      if (ts.isUnionTypeNode(type)) return type.types.every(callback)
      return ts.isFunctionTypeNode(type) || type.kind === ts.SyntaxKind.UndefinedKeyword
    }
    // A props type is a type or interface named `...Props`, or the `{ ... }` in `Component<{ ... }>`.
    const propsType = (owner: ts.Node): boolean => {
      if (ts.isInterfaceDeclaration(owner)) return owner.name.text.endsWith('Props')
      const parent = owner.parent
      if (ts.isTypeAliasDeclaration(parent)) return parent.name.text.endsWith('Props')
      return ts.isTypeReferenceNode(parent) && parent.typeName.getText() === 'Component'
    }
    const offenders: string[] = []
    for (const file of files) {
      // Parsed rather than matched by line, because the formatter can put a parameter or a union
      // member named `ref` on a line of its own.
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
      const visit = (node: ts.Node): void => {
        if (
          ts.isPropertySignature(node) &&
          node.name.getText() === 'ref' &&
          node.type &&
          !callback(node.type) &&
          propsType(node.parent)
        ) {
          offenders.push(`${rel(file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    // Anti-vacuity: the registries are where the contribution contracts live, and there are many.
    expect(files.length).toBeGreaterThan(15)
    expect(files.some((f) => /Props/.test(readFileSync(f, 'utf8')))).toBe(true)
    expect(offenders).toEqual([])
  })

  it('no plugin imports another outside contract/', () => {
    const seen = crossPackage
      .filter((e) => e.fromPkg.kind === 'plugin' && e.target.pkg!.kind === 'plugin')
      // Importing another plugin's contract/ is sanctioned, not coupling: it carries types and
      // capability or event ids only.
      .filter((e) => !isContract(e.target.pkg, e.target.file))
      .map((e) => `${e.fromPkg.name} -> ${e.target.pkg!.name}`)
    expect([...new Set(seen)].sort()).toEqual([])
  })

  it('a request body is parsed, not cast', () => {
    // docs/architecture/packages.md § Package boundaries: a mutation route parses its body with a Zod
    // schema. Without a check, route files drift back to `as { field?: string }`, which type-checks and
    // validates nothing.
    //
    // File-level, not call-level: a route file that parses one body and casts another is rare, and
    // matching a `safeParse` to the `c.req.json()` it belongs to means parsing rather than grepping.
    // The failure this catches is a file with no schema in it at all.
    const ALLOWED = new Map([
      // Hand-written validators over the same bodies, in `shared/` so the client runs them too. They
      // return per-field messages the settings form displays, which is more than a Zod issue list
      // gives, and the stored-preference reader parses through the same function. Rewriting them to
      // satisfy a grep would lose the messages and validate no better.
      ['plugins/agents/src/server/routes/usage.ts', 'validateAgentPricingPreferences and its two siblings in shared/'],
      // The body is the addressed tool's input. callAgentTool parses it with that tool's own schema, the
      // same path a run_script program's calls take.
      ['packages/node-core/src/server/routes/plugins/agentTools.ts', "callAgentTool parses it with the tool's schema"],
    ])
    const offenders: string[] = []
    for (const pkg of PACKAGES) {
      for (const file of walk(pkg.src)) {
        if (isTestCode(file)) continue
        const text = readFileSync(file, 'utf8')
        // A mention inside a `//` comment is not a body read. Import edges deliberately do not strip
        // comments (see IMPORT_RE) because a missed edge is the worse failure; here the opposite
        // holds, and idempotency.ts describes `c.req.json()` in prose without calling it.
        const reads = text
          .split('\n')
          .filter(
            (line) =>
              line.includes('c.req.json()') && !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'),
          )
        if (!reads.length || text.includes('safeParse')) continue
        if (ALLOWED.has(rel(file))) continue
        offenders.push(`${rel(file)}: ${reads.length} body read(s), no safeParse`)
      }
    }
    expect(offenders.sort()).toEqual([])
    // Anti-vacuity: the tree has mutation routes, and they do read bodies.
    const readers = PACKAGES.flatMap((pkg) => walk(pkg.src)).filter((file) =>
      readFileSync(file, 'utf8').includes('c.req.json()'),
    )
    expect(readers.length).toBeGreaterThan(20)
    // And every allowlist entry still names a file that still reads a body, so an exception cannot
    // outlive the code it excuses.
    for (const [path] of ALLOWED) expect(readers.map(rel)).toContain(path)
  })

  it('no plugin ships a stylesheet, and none mounts its own root', () => {
    // A plugin draws kit nodes, which carry no `class` and no `style`, and the appearance a reader chose
    // reaches a plugin because the host draws it. A plugin with a stylesheet is a plugin that has written
    // an element to hang it on, and primitiveAdoption.test.ts refuses that separately.
    //
    // The second half is the render path. A tree is mounted by the host, or by `mountTree` for a bundle
    // in a worker. A plugin calling Solid's `render` has made a root nothing knows about: outside every
    // focus group, reachable by no intent, wrapped in no contribution boundary, and impossible to move
    // to a worker later.
    // `walk` yields only JS and TS, so a stylesheet scan built on it would pass unconditionally. Its own
    // reader, over the plugin source trees only,
    // so a dependency's stylesheet under node_modules is not mistaken for a plugin's own.
    const filesIn = (dir: string, out: string[] = []): string[] => {
      if (!existsSync(dir)) return out
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) filesIn(path, out)
        else out.push(path)
      }
      return out
    }
    const pluginFiles = PACKAGES.filter((pkg) => pkg.kind === 'plugin').flatMap((pkg) => filesIn(pkg.src))
    const stylesheets = pluginFiles.filter((file) => file.endsWith('.css')).map(rel)
    // Both spellings. The named import is what anybody writes, and the namespace import is what
    // somebody writes once the named one is refused, so a rule that only knew the first would be a
    // rule with a documented way around it.
    //
    // Test files are exempt, and only test files: a `.test.tsx` in a plugin package renders one of
    // that plugin's regions under jsdom (plugins/vitest.shared.ts § hosts), which is the whole point
    // of that tier and never reaches a user.
    const mountsSolid = (source: string): boolean =>
      /\bimport\s*\{[^}]*\brender\b[^}]*\}\s*from\s*'solid-js\/web'/.test(source) ||
      /\bimport\s*\*\s*as\s+\w+\s*from\s*'solid-js\/web'/.test(source)
    const roots = pluginFiles
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) => mountsSolid(readFileSync(file, 'utf8')))
      .map(rel)
    // Anti-vacuity: a moved package root would empty both lists and make this pass on nothing.
    expect(pluginFiles.length).toBeGreaterThan(100)
    expect({ stylesheets, roots }).toEqual({ stylesheets: [], roots: [] })
  })
  it('a plugin src/ has only the eight folder names, and node/ holds only the entrypoint and the schema', () => {
    // docs/conventions.md § Folders. The point of a fixed set is that a reader can predict where a
    // file lives without opening the package, and every rule above that keys off the first path
    // segment — the client/node split, contract/, the testkit — reads that segment as if it were one
    // of these. A folder outside the set is not refused by any of them; it just falls through to
    // 'shared' and stops being governed.
    //
    // `node/` is the activation entrypoint and its Drizzle schema, nothing else. It is the one folder
    // an app imports by path rather than through a barrel, so a module parked there becomes public
    // without anyone deciding it should be.
    const NAMES = ['node', 'server', 'client', 'embed', 'tree', 'contract', 'shared', 'testkit']
    const NODE_FILES = /^(index|schema)(\.test)?\.tsx?$/
    const problems: string[] = []
    let scanned = 0
    for (const pkg of PACKAGES.filter((p) => p.kind === 'plugin')) {
      if (!existsSync(pkg.src)) continue
      scanned++
      for (const entry of readdirSync(pkg.src, { withFileTypes: true })) {
        if (!entry.isDirectory()) problems.push(`${rel(join(pkg.src, entry.name))} is a loose file under src/`)
        else if (!NAMES.includes(entry.name))
          problems.push(`${rel(join(pkg.src, entry.name))} is not one of ${NAMES.join(', ')}`)
      }
      const nodeDir = join(pkg.src, 'node')
      if (!existsSync(nodeDir)) continue
      for (const entry of readdirSync(nodeDir, { withFileTypes: true })) {
        if (entry.isDirectory() || !NODE_FILES.test(entry.name))
          problems.push(`${rel(join(nodeDir, entry.name))} is not index.ts, schema.ts, or a test of one`)
      }
    }
    // Anti-vacuity: a moved plugins/ root would leave nothing to scan and pass on an empty tree.
    expect(scanned).toBeGreaterThanOrEqual(15)
    expect(problems.sort()).toEqual([])
  })

  it('no test file sits under a contract/', () => {
    // A plugin's `./contract/*` subpath is a directory wildcard, because a contract is a directory —
    // so every file under it is importable from another package, tests included. Protocol's map is
    // checked for the same thing one entry at a time; this is the wildcard half of that rule.
    const files = PACKAGES.flatMap((pkg) => walk(join(pkg.src, 'contract')))
    // Anti-vacuity: the contract folders exist and hold files, so an empty offender list means something.
    expect(files.length).toBeGreaterThan(15)
    expect(
      files
        .filter((file) => /\.test\.tsx?$/.test(file))
        .map(rel)
        .sort(),
    ).toEqual([])
  })

  it('no folder is named main, service, or wiring', () => {
    // `main/`, `service/` and `wiring/` say nothing about where code runs, so a module's choice between
    // one of them and `server/` is arbitrary. They are retired (docs/conventions.md § Folders), and this
    // keeps them retired, including nested, so `server/main/` cannot bring the word back one level down.
    const RETIRED = ['main', 'service', 'wiring']
    const dirs = (dir: string, out: string[] = []): string[] => {
      if (!existsSync(dir)) return out
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        out.push(join(dir, entry.name))
        dirs(join(dir, entry.name), out)
      }
      return out
    }
    const all = PACKAGES.flatMap((pkg) => dirs(pkg.src))
    // Anti-vacuity: the walker has to be seeing the tree for an empty offender list to mean anything.
    expect(all.length).toBeGreaterThan(200)
    expect(
      all
        .filter((d) => RETIRED.includes(basename(d)))
        .map(rel)
        .sort(),
    ).toEqual([])
  })

  it('every workspace package declares a one-line description', () => {
    // docs/conventions.md § Packages. There is no README per package, because docs/ owns the prose, so
    // this line is the only answer `pnpm ls -r` can give to "what is this". A package added without one
    // is a package nobody can place without opening its source.
    const missing = PACKAGES.filter((pkg) => {
      const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as { description?: string }
      return !manifest.description?.trim()
    }).map((pkg) => pkg.name)
    expect(missing.sort()).toEqual([])
  })
})
