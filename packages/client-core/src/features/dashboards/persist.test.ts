import { describe, expect, it } from 'vitest'
import type { PanelDefinition } from './model'
import {
  dashboards,
  dashboardsSlice,
  emptyDashboards,
  adoptUnscoped,
  adoptUnscopedHome,
  claimRegionDefaults,
  regionDefaultsDue,
  hydrateDashboards,
  homeTabIdOf,
  homeTabs,
  homeTabScope,
  layoutAt,
  panelsAt,
  parseDashboards as parsePersistedDashboards,
  parsePanelDefinition,
  placePanel,
  placePanelAt,
  placementScopeKey,
  removeHomeTab,
  removePanel,
  savePanel,
  setHomeTabs,
  setLayoutAt,
  unplacePanel,
} from './persist'

// The unscoped Home scope: what Home draws while no workspace is known.
const HOME_PLACEMENT = homeTabScope('')

const panel = (id: string, over: Partial<PanelDefinition> = {}): PanelDefinition => ({
  id,
  title: `Panel ${id}`,
  shaping: {},
  view: { kind: 'list' },
  publication: { dashboardId: id },
  ...over,
})

// Most cases below exercise one field inside the current persisted envelope. Version refusal has
// its own explicit case, so the fixture helper keeps those unrelated cases terse.
const parseDashboards = (value: unknown) =>
  parsePersistedDashboards(
    value && typeof value === 'object' && !Array.isArray(value) ? { version: 1, ...value } : value,
  )

describe('placement scope keys', () => {
  it('spells home as one segment and keeps a composite owner unambiguous', () => {
    expect(placementScopeKey(HOME_PLACEMENT)).toBe('home')
    expect(placementScopeKey({ surface: 'pane', ownerId: 'pr' })).toBe('pane/pr')
    // `pluginId:regionId` is the owner id placements.md names, and it survives the round trip.
    expect(placementScopeKey({ surface: 'plugin-region', ownerId: 'github:sidebar', workspaceId: 'w1' })).toBe(
      'plugin-region/github%3Asidebar/w1',
    )
    expect(placementScopeKey({ surface: 'pane', ownerId: 'a/b' })).not.toBe(
      placementScopeKey({ surface: 'pane', ownerId: 'a', workspaceId: 'b' }),
    )
  })
})

describe('codec', () => {
  it('round-trips a panel through the persisted form', () => {
    const state = {
      version: 1 as const,
      panels: {
        p1: panel('p1', {
          view: { kind: 'stat', aggregate: 'count' },
        }),
      },
      placements: { home: ['p1'] },
      layouts: { home: { p1: { x: 6, y: 2, w: 6, h: 4 } } },
    }
    expect(parseDashboards(JSON.stringify(dashboardsSlice.codec.serialize(state)))).toEqual(state)
  })

  it('never throws on malformed input and answers with an empty model', () => {
    expect(parseDashboards('{not-json')).toEqual(emptyDashboards())
    expect(parseDashboards(undefined)).toEqual(emptyDashboards())
    expect(parseDashboards('[]')).toEqual(emptyDashboards())
    expect(parseDashboards({ panels: 7, placements: 'nope' })).toEqual(emptyDashboards())
    expect(() => dashboardsSlice.codec.parse('x'.repeat(dashboardsSlice.maxBytes! + 1))).not.toThrow()
  })

  it('retains a typed publication marker and its source metadata', () => {
    const parsed = parseDashboards({
      panels: {
        published: panel('published', {
          publication: {
            dashboardId: 'published',
            sources: ['github:pulls'],
            fieldRoles: ['status'],
          },
        }),
      },
      placements: { home: ['published'] },
    })
    expect(parsed.panels.published).toMatchObject({
      publication: {
        dashboardId: 'published',
        sources: ['github:pulls'],
        fieldRoles: ['status'],
      },
    })
    expect(parsed.placements.home).toEqual(['published'])
  })

  it('files a panel under its map key, not the id the row claims', () => {
    const parsed = parseDashboards({ panels: { real: panel('impostor') }, placements: {} })
    expect(parsed.panels.real.id).toBe('real')
  })

  it('refuses an unversioned flat panel blob instead of reviving legacy collection authority', () => {
    const legacy = {
      panels: {
        p1: { ...panel('p1'), publication: undefined, queries: [{ pluginId: 'github', collectionId: 'pulls' }] },
      },
      placements: { home: ['p1'] },
    }
    expect(parsePersistedDashboards(legacy)).toEqual(emptyDashboards())
    expect(parsePanelDefinition(legacy.panels.p1)).toBeUndefined()
  })

  it('keeps a definition of a kind this build does not know, exactly as written', () => {
    const unknown = { id: 'c1', title: 'Checklist', view: { kind: 'later-kind' }, later: { nested: [1, 'two'] } }
    const blob = { version: 1, panels: { c1: unknown, p1: panel('p1') }, placements: { home: ['c1', 'p1'] } }
    const parsed = parsePersistedDashboards(JSON.stringify(blob))
    expect(parsed.panels.c1).toMatchObject(unknown)
    expect(parsed.placements.home).toEqual(['c1', 'p1'])
    hydrateDashboards(parsed)
    expect(panelsAt(HOME_PLACEMENT).map((entry) => entry.id)).toEqual(['c1', 'p1'])
    const saved = JSON.parse(JSON.stringify(dashboardsSlice.codec.serialize(dashboards())))
    expect(saved.panels.c1).toMatchObject(unknown)
    expect(parsePersistedDashboards(saved)).toEqual(parsed)
  })

  it('keeps a published panel whose view kind this build does not know', () => {
    // How a build from before a view kind existed reads a placement of it: the publication survives,
    // and the drawing comes from the published plan, which PanelBody draws inert.
    const placed = {
      id: 'h1',
      title: 'When agents work',
      view: { kind: 'later-kind', y: 'day' },
      publication: { dashboardId: 'd1' },
    }
    expect(parsePanelDefinition(placed)).toMatchObject({ id: 'h1', publication: { dashboardId: 'd1' } })
  })

  it('drops a malformed publication from a kept definition', () => {
    expect(parsePanelDefinition({ id: 'c1', view: { kind: 'later-kind' }, publication: 'x' })).not.toHaveProperty(
      'publication',
    )
  })
})

describe('the geometry codec', () => {
  it('a v2 blob with no layouts key parses', () => {
    const parsed = parseDashboards({ panels: { p1: panel('p1') }, placements: { home: ['p1'] } })
    expect(parsed.layouts).toEqual({})
  })

  it('drops a malformed rect rather than repairing it into place', () => {
    const parsed = parseDashboards({
      panels: {},
      placements: {},
      layouts: {
        home: {
          ok: { x: 0, y: 0, w: 6, h: 4 },
          partial: { x: 0, y: 0, w: 6 },
          junk: 'nope',
          nan: { x: 0, y: 0, w: NaN, h: 2 },
        },
      },
    })
    expect(parsed.layouts.home).toEqual({ ok: { x: 0, y: 0, w: 6, h: 4 } })
  })

  it('clamps a rect into the columns and floors it to whole cells', () => {
    const parsed = parseDashboards({
      panels: {},
      placements: {},
      layouts: { home: { a: { x: 10.6, y: -3, w: 99, h: 2.9 } } },
    })
    // Width loses first, then x follows it: a rect wider than the grid must not be pushed off the
    // left edge to make room for itself.
    expect(parsed.layouts.home.a).toEqual({ x: 0, y: 0, w: 12, h: 2 })
  })

  it('retains a rect for a panel that is not placed in that scope', () => {
    // Same class of thing as an unknown pane id. It costs bytes; dropping it would make a
    // partially-written blob destructive.
    const parsed = parseDashboards({
      panels: { p1: panel('p1') },
      placements: { home: ['p1'] },
      layouts: { home: { p1: { x: 0, y: 0, w: 6, h: 4 }, elsewhere: { x: 6, y: 0, w: 6, h: 4 } } },
    })
    expect(Object.keys(parsed.layouts.home)).toEqual(['p1', 'elsewhere'])
  })

  it('keeps geometry per (scope, panel), so one panel in two places has two rects', () => {
    const parsed = parseDashboards({
      panels: { p1: panel('p1') },
      placements: { home: ['p1'], 'pane/pr': ['p1'] },
      layouts: { home: { p1: { x: 0, y: 0, w: 12, h: 4 } }, 'pane/pr': { p1: { x: 0, y: 0, w: 4, h: 8 } } },
    })
    expect(parsed.layouts.home.p1.w).toBe(12)
    expect(parsed.layouts['pane/pr'].p1.w).toBe(4)
  })
})

describe('the arranged layout', () => {
  it('auto-places every panel of an old blob, in order', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a'), b: panel('b') },
      placements: { home: ['a', 'b'] },
      layouts: {},
    })
    const layout = layoutAt(HOME_PLACEMENT)
    expect(layout.rects.a).toEqual({ x: 0, y: 0, w: 4, h: 3 })
    expect(layout.rects.b).toEqual({ x: 4, y: 0, w: 4, h: 3 })
  })

  it('sizes a panel by its view kind, so a board arrives wider than a list', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a', { view: { kind: 'board' } }) },
      placements: { home: ['a'] },
      layouts: {},
    })
    expect(layoutAt(HOME_PLACEMENT).rects.a).toEqual({ x: 0, y: 0, w: 8, h: 4 })
  })

  it('auto-places only the panel that has no rect', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a'), b: panel('b') },
      placements: { home: ['a', 'b'] },
      layouts: { home: { a: { x: 0, y: 0, w: 8, h: 3 } } },
    })
    const layout = layoutAt(HOME_PLACEMENT)
    expect(layout.rects.a).toEqual({ x: 0, y: 0, w: 8, h: 3 })
    expect(layout.rects.b).toEqual({ x: 8, y: 0, w: 4, h: 3 })
  })

  it('ignores a retained rect whose panel is not placed here', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a') },
      placements: { home: ['a'] },
      layouts: { home: { a: { x: 0, y: 0, w: 4, h: 4 }, ghost: { x: 4, y: 0, w: 8, h: 4 } } },
    })
    expect(Object.keys(layoutAt(HOME_PLACEMENT).rects)).toEqual(['a'])
  })

  it('reading it never rewrites the stored blob', () => {
    const stored = { home: { a: { x: 3, y: 9, w: 4, h: 4 } } }
    hydrateDashboards({ version: 1, panels: { a: panel('a') }, placements: { home: ['a'] }, layouts: stored })
    // Gravity moved it for the render; nothing was written back. A client that only looks at a board
    // must not be the one that changes it for every other client paired with the node.
    expect(layoutAt(HOME_PLACEMENT).rects.a).toEqual({ x: 3, y: 0, w: 4, h: 4 })
    expect(dashboards().layouts).toEqual(stored)
  })
})

describe('committing a gesture', () => {
  it('writes the rects and rewrites the placement to reading order', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a'), b: panel('b') },
      placements: { home: ['a', 'b'] },
      layouts: {},
    })
    setLayoutAt(HOME_PLACEMENT, {
      order: ['a', 'b'],
      rects: { a: { x: 0, y: 4, w: 6, h: 4 }, b: { x: 0, y: 0, w: 6, h: 4 } },
    })
    // `b` is now the top row, so it is first, which is what an old client with no rects renders,
    // and what a screen reader reads.
    expect(dashboards().placements.home).toEqual(['b', 'a'])
    expect(dashboards().layouts.home.a).toEqual({ x: 0, y: 4, w: 6, h: 4 })
  })

  it('leaves the geometry of every other scope alone', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a') },
      placements: { home: ['a'], 'pane/pr': ['a'] },
      layouts: { 'pane/pr': { a: { x: 0, y: 0, w: 4, h: 8 } } },
    })
    setLayoutAt(HOME_PLACEMENT, { order: ['a'], rects: { a: { x: 6, y: 0, w: 6, h: 2 } } })
    expect(dashboards().layouts['pane/pr'].a).toEqual({ x: 0, y: 0, w: 4, h: 8 })
  })

  it('places a wizard commit at its preset size, first-fitted beside what is there', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a') },
      placements: { home: ['a'] },
      layouts: { home: { a: { x: 0, y: 0, w: 4, h: 4 } } },
    })
    savePanel(panel('b'))
    placePanelAt(HOME_PLACEMENT, 'b', { w: 6, h: 4 })
    // Beside `a` rather than under it: a preset is a starting width and the position is the ordinary
    // first fit, which is what makes a small panel land in the gap a wide one left.
    expect(dashboards().layouts.home.b).toEqual({ x: 4, y: 0, w: 6, h: 4 })
    expect(dashboards().placements.home).toEqual(['a', 'b'])
  })

  it('drops a preset below the view kind’s minimum onto the minimum, without a migration', () => {
    hydrateDashboards(emptyDashboards())
    savePanel(panel('board', { view: { kind: 'board' } }))
    // `normalize` is what enforces the per-kind minimums, so the commit path gets them for free.
    // Nothing persisted has to know a preset was ever involved.
    placePanelAt(HOME_PLACEMENT, 'board', { w: 1, h: 1 })
    expect(dashboards().layouts.home.board).toEqual({ x: 0, y: 0, w: 4, h: 3 })
  })

  it('deleting a panel takes its geometry with it', () => {
    hydrateDashboards({
      version: 1,
      panels: { a: panel('a') },
      placements: { home: ['a'] },
      layouts: { home: { a: { x: 0, y: 0, w: 6, h: 4 } } },
    })
    removePanel('a')
    expect(dashboards().layouts.home).toEqual({})
  })
})

describe('the slice descriptor', () => {
  it('declares the durability the persisted-state machinery needs', () => {
    expect(dashboardsSlice.id).toBe('core.dashboards')
    expect(dashboardsSlice.version).toBe(1)
    expect(dashboardsSlice.unknownIds).toBe('retain-inert')
    expect(dashboardsSlice.scope).toBe('app')
    expect(dashboardsSlice.maxBytes).toBeGreaterThan(0)
  })
})

describe('the store', () => {
  it('places, reorders and unplaces without touching the definitions', () => {
    hydrateDashboards(emptyDashboards())
    savePanel(panel('a'))
    savePanel(panel('b'))
    placePanel(HOME_PLACEMENT, 'a')
    placePanel(HOME_PLACEMENT, 'b')
    expect(panelsAt(HOME_PLACEMENT).map((entry) => entry.id)).toEqual(['a', 'b'])

    placePanel(HOME_PLACEMENT, 'b', 0)
    expect(panelsAt(HOME_PLACEMENT).map((entry) => entry.id)).toEqual(['b', 'a'])

    unplacePanel(HOME_PLACEMENT, 'b')
    expect(panelsAt(HOME_PLACEMENT).map((entry) => entry.id)).toEqual(['a'])
    // Taking a panel off a surface leaves the definition, that is the point of the split.
    expect(dashboards().panels.b).toBeDefined()
  })

  it('skips a placed id with no definition rather than rendering a hole', () => {
    hydrateDashboards({ ...emptyDashboards(), placements: { home: ['ghost'] } })
    expect(panelsAt(HOME_PLACEMENT)).toEqual([])
  })

  it('removing a panel takes every reference with it', () => {
    hydrateDashboards(emptyDashboards())
    savePanel(panel('a'))
    placePanel(HOME_PLACEMENT, 'a')
    placePanel({ surface: 'pane', ownerId: 'pr' }, 'a')
    removePanel('a')
    expect(dashboards().panels).toEqual({})
    expect(Object.values(dashboards().placements).flat()).toEqual([])
  })
})

describe('home tabs', () => {
  it('is a placement scope and nothing else — the default tab IS the bare home key', () => {
    expect(placementScopeKey(homeTabScope(''))).toBe('home')
    expect(placementScopeKey(homeTabScope('t1'))).toBe('home/t1')
    expect(homeTabIdOf('home')).toBe('')
    expect(homeTabIdOf('home/t1')).toBe('t1')
    // Not a tab: another surface, and another workspace's home, which this workspace never draws.
    expect(homeTabIdOf('pane/pr')).toBeUndefined()
    expect(homeTabIdOf('home/t1/w1')).toBeUndefined()
  })

  it("keys a board by workspace, and the unscoped board is nobody's", () => {
    expect(placementScopeKey(homeTabScope('', 'w1'))).toBe('home//w1')
    expect(placementScopeKey(homeTabScope('t1', 'w1'))).toBe('home/t1/w1')
    expect(homeTabIdOf('home//w1', 'w1')).toBe('')
    expect(homeTabIdOf('home/t1/w1', 'w1')).toBe('t1')
    // One workspace never reads another's, in either direction.
    expect(homeTabIdOf('home/t1/w2', 'w1')).toBeUndefined()
    expect(homeTabIdOf('home/t1', 'w1')).toBeUndefined()
  })

  it("lists only the workspace's own tabs, default tab and all", () => {
    const state = parseDashboards({
      placements: { 'home//w1': ['a'], 'home/t2/w1': ['b'], 'home//w2': ['c'] },
      tabs: [
        { id: '', name: 'Home', workspaceId: 'w1' },
        { id: '', name: 'Elsewhere', workspaceId: 'w2' },
      ],
    })
    // Every workspace's default tab is `''`, so identity is the pair and both survive the codec.
    expect(state.tabs).toHaveLength(2)
    expect(homeTabs(state, 'w1')).toEqual([
      { id: '', name: 'Home', workspaceId: 'w1' },
      { id: 't2', name: 'Untitled', workspaceId: 'w1' },
    ])
    expect(homeTabs(state, 'w2')).toEqual([{ id: '', name: 'Elsewhere', workspaceId: 'w2' }])
  })

  it('caps tabs per workspace, so one at the limit costs another nothing', () => {
    const fill = (workspaceId: string) =>
      Array.from({ length: 10 }, (_, index) => ({ id: `${workspaceId}-${index}`, name: `Fill ${index}`, workspaceId }))
    const state = parseDashboards({ tabs: [...fill('w1'), ...fill('w2')] })
    expect(state.tabs?.filter((tab) => tab.workspaceId === 'w1')).toHaveLength(8)
    expect(state.tabs?.filter((tab) => tab.workspaceId === 'w2')).toHaveLength(8)
  })

  it("writing one workspace's tabs leaves every other workspace's alone", () => {
    hydrateDashboards(parseDashboards({ tabs: [{ id: 't1', name: 'Theirs', workspaceId: 'w2' }] }))
    setHomeTabs(
      [
        { id: '', name: 'Home' },
        { id: 't1', name: 'Mine' },
      ],
      'w1',
    )
    expect(dashboards().tabs).toEqual([
      { id: 't1', name: 'Theirs', workspaceId: 'w2' },
      { id: '', name: 'Home', workspaceId: 'w1' },
      { id: 't1', name: 'Mine', workspaceId: 'w1' },
    ])

    removeHomeTab('t1', 'w1')
    expect(dashboards().tabs).toEqual([
      { id: 't1', name: 'Theirs', workspaceId: 'w2' },
      { id: '', name: 'Home', workspaceId: 'w1' },
    ])
  })

  it('parses tolerantly: keeps the empty id, drops duplicates, caps the count and the name', () => {
    const state = parseDashboards({
      tabs: [
        { id: '', name: '  Home  ' },
        { id: 'a', name: 'Reviews' },
        { id: 'a', name: 'A second Reviews' },
        { id: 'b', name: '' },
        { id: 7, name: 'Not a string id' },
        'nonsense',
        { id: 'long', name: 'x'.repeat(200) },
        ...Array.from({ length: 12 }, (_, index) => ({ id: `fill${index}`, name: `Fill ${index}` })),
      ],
    })
    expect(state.tabs?.map((tab) => tab.id)).toEqual(['', 'a', 'long', 'fill0', 'fill1', 'fill2', 'fill3', 'fill4'])
    expect(state.tabs?.[0].name).toBe('Home')
    expect(state.tabs?.[1].name).toBe('Reviews')
    expect(state.tabs?.[2].name).toHaveLength(60)
  })

  it("leaves the key off entirely when a blob names no tabs, so today's Home is untouched", () => {
    expect(parseDashboards({ panels: {}, placements: { home: ['a'] } }).tabs).toBeUndefined()
    expect(homeTabs(parseDashboards({ placements: { home: ['a'], 'home/t1': ['b'] } }))).toEqual([])
  })

  it("recovers a home scope that has panels but no name, so an old client's write loses only the name", () => {
    // Exactly what an old client leaves behind: it serialises what it parsed, so `tabs` is gone and
    // every placement survives.
    const state = parseDashboards({
      placements: { home: ['a'], 'home/t1': ['b'], 'home/t2': ['c'], 'pane/pr': ['d'] },
      tabs: [{ id: 't1', name: 'Reviews' }],
    })
    expect(homeTabs(state)).toEqual([
      { id: 't1', name: 'Reviews' },
      { id: '', name: 'Untitled' },
      { id: 't2', name: 'Untitled' },
    ])
  })

  it('always offers the default tab, even with nothing placed on it', () => {
    const state = parseDashboards({ placements: { 'home/t1': ['b'] }, tabs: [{ id: 't1', name: 'Reviews' }] })
    expect(homeTabs(state).map((tab) => tab.id)).toContain('')
  })

  it('round-trips through the slice codec unchanged', () => {
    const state = parseDashboards({
      tabs: [
        { id: '', name: 'Home' },
        { id: 't1', name: 'Reviews' },
      ],
    })
    expect(parseDashboards(JSON.stringify(dashboardsSlice.codec.serialize(state))).tabs).toEqual(state.tabs)
  })

  it('deleting a tab unplaces it and never touches a definition', () => {
    hydrateDashboards(emptyDashboards())
    savePanel(panel('a'))
    placePanel(HOME_PLACEMENT, 'a')
    placePanel(homeTabScope('t1'), 'a')
    setLayoutAt(homeTabScope('t1'), { order: ['a'], rects: { a: { x: 0, y: 0, w: 4, h: 4 } } })
    setHomeTabs([
      { id: '', name: 'Home' },
      { id: 't1', name: 'Reviews' },
    ])

    removeHomeTab('t1')
    expect(dashboards().tabs).toEqual([{ id: '', name: 'Home' }])
    expect(dashboards().placements['home/t1']).toBeUndefined()
    expect(dashboards().layouts['home/t1']).toBeUndefined()
    // The definition, and its place on every other surface, survive.
    expect(dashboards().panels.a).toBeDefined()
    expect(panelsAt(HOME_PLACEMENT).map((entry) => entry.id)).toEqual(['a'])
  })

  it('refuses to delete the default tab, which is the bare scope and has no delete', () => {
    hydrateDashboards(emptyDashboards())
    savePanel(panel('a'))
    placePanel(HOME_PLACEMENT, 'a')
    setHomeTabs([
      { id: '', name: 'Home' },
      { id: 't1', name: 'Reviews' },
    ])
    removeHomeTab('')
    expect(dashboards().tabs).toHaveLength(2)
    expect(panelsAt(HOME_PLACEMENT).map((entry) => entry.id)).toEqual(['a'])
  })

  it('survives a panel deletion — names are not collateral damage of removing a panel', () => {
    hydrateDashboards(emptyDashboards())
    savePanel(panel('a'))
    setHomeTabs([
      { id: '', name: 'Home' },
      { id: 't1', name: 'Reviews' },
    ])
    removePanel('a')
    expect(dashboards().tabs).toHaveLength(2)
  })

  it('updates a published definition without changing any existing placement or layout', () => {
    hydrateDashboards(emptyDashboards())
    const published = { ...panel('a'), publication: { dashboardId: 'a' } }
    savePanel(published)
    placePanel(HOME_PLACEMENT, 'a')
    placePanel(homeTabScope('reviews'), 'a')
    setLayoutAt(HOME_PLACEMENT, { order: ['a'], rects: { a: { x: 0, y: 0, w: 4, h: 4 } } })
    setLayoutAt(homeTabScope('reviews'), { order: ['a'], rects: { a: { x: 4, y: 1, w: 6, h: 5 } } })

    savePanel({ ...published, title: 'Published revision 2', view: { kind: 'board' } })

    expect(dashboards().panels.a).toMatchObject({ title: 'Published revision 2', view: { kind: 'board' } })
    expect(dashboards().placements).toEqual({ home: ['a'], 'home/reviews': ['a'] })
    expect(dashboards().layouts).toEqual({
      home: { a: { x: 0, y: 0, w: 4, h: 4 } },
      'home/reviews': { a: { x: 4, y: 1, w: 6, h: 5 } },
    })
  })
})

describe('adopting the unscoped board', () => {
  const unscoped = () =>
    parseDashboards({
      panels: { a: panel('a'), b: panel('b') },
      placements: { home: ['a'], 'home/t1': ['b'], 'plugin-region/github%3Asidebar': ['a'] },
      layouts: { home: { a: { x: 0, y: 0, w: 4, h: 4 } } },
      tabs: [
        { id: '', name: 'Home' },
        { id: 't1', name: 'Reviews' },
      ],
    })

  it('re-keys the unscoped home scopes into the workspace that opens them next', () => {
    const state = adoptUnscopedHome(unscoped(), 'w1')
    expect(Object.keys(state.placements).sort()).toEqual(['home//w1', 'home/t1/w1', 'plugin-region/github%3Asidebar'])
    expect(state.layouts['home//w1']).toEqual({ a: { x: 0, y: 0, w: 4, h: 4 } })
    expect(state.tabs).toEqual([
      { id: '', name: 'Home', workspaceId: 'w1' },
      { id: 't1', name: 'Reviews', workspaceId: 'w1' },
    ])
    // The panels the boards point at are untouched: this moves keys, never definitions.
    expect(Object.keys(state.panels).sort()).toEqual(['a', 'b'])
    expect(homeTabs(state, 'w1').map((tab) => tab.name)).toEqual(['Home', 'Reviews'])
  })

  it('is a no-op the second time, and returns the same state so nothing is written', () => {
    const once = adoptUnscopedHome(unscoped(), 'w1')
    expect(adoptUnscopedHome(once, 'w2')).toBe(once)
    const empty = emptyDashboards()
    expect(adoptUnscopedHome(empty, 'w1')).toBe(empty)
  })

  it('never overwrites a board the workspace already composed', () => {
    const state = adoptUnscopedHome(
      parseDashboards({
        panels: { a: panel('a'), b: panel('b') },
        placements: { home: ['a'], 'home//w1': ['b'] },
      }),
      'w1',
    )
    expect(state.placements['home//w1']).toEqual(['b'])
    expect(state.placements.home).toEqual(['a'])
  })

  it('moves an unscoped region board to the first workspace that draws it, and the next starts empty', () => {
    const sidebar = (workspaceId: string) => ({
      surface: 'plugin-region' as const,
      ownerId: 'github:sidebar',
      workspaceId,
    })
    const first = adoptUnscoped(unscoped(), sidebar('w1'))
    expect(first.placements['plugin-region/github%3Asidebar/w1']).toEqual(['a'])
    expect(first.placements['plugin-region/github%3Asidebar']).toBeUndefined()
    // Home's unscoped boards aren't this region's to move.
    expect(first.placements.home).toEqual(['a'])
    expect(adoptUnscoped(first, sidebar('w2'))).toBe(first)
  })
})

describe('region defaults', () => {
  const region = (workspaceId?: string) => ({ surface: 'plugin-region' as const, ownerId: 'costs:costs', workspaceId })
  const state = (placements: Record<string, string[]>, layouts: Record<string, Record<string, never>> = {}) => ({
    ...emptyDashboards(),
    placements,
    layouts,
  })

  it("are due only on a workspace's first draw, with nothing stored and nothing to adopt", () => {
    expect(regionDefaultsDue(state({}), region('w1'))).toBe(true)
    // An emptied board is still the person's.
    expect(regionDefaultsDue(state({ 'plugin-region/costs%3Acosts/w1': [] }), region('w1'))).toBe(false)
    expect(regionDefaultsDue(state({}, { 'plugin-region/costs%3Acosts/w1': {} }), region('w1'))).toBe(false)
    // A board composed with no workspace known is adopted instead.
    expect(regionDefaultsDue(state({ 'plugin-region/costs%3Acosts': ['a'] }), region('w1'))).toBe(false)
    expect(regionDefaultsDue(state({}), region())).toBe(false)
    // Another workspace's board says nothing about this one.
    expect(regionDefaultsDue(state({ 'plugin-region/costs%3Acosts/w2': ['a'] }), region('w1'))).toBe(true)
  })

  it('are claimed once, by marking the board stored before anything is published', () => {
    hydrateDashboards(emptyDashboards())
    expect(claimRegionDefaults(region('w1'))).toBe(true)
    expect(dashboards().placements['plugin-region/costs%3Acosts/w1']).toEqual([])
    expect(claimRegionDefaults(region('w1'))).toBe(false)
  })
})
