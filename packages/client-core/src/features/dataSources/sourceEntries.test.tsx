import { describe, expect, it } from 'vitest'
import { accountGroup, unboundInputs, type CatalogSource } from './sourceEntries'

// A .tsx file so it runs in the hosts project: `pluginLabel` comes through the feature's kit seam,
// which also exports Solid components.

describe('accountGroup', () => {
  it('names the plugin once, even when the account name already starts with it', () => {
    expect(accountGroup('github', { name: 'Work', label: 'GitHub' })).toBe('github · Work')
    expect(accountGroup('linear', { name: 'Linear · Runn', label: 'Linear' })).toBe('Linear · Runn')
    expect(accountGroup('rollbar', { label: 'Rollbar' })).toBe('Rollbar')
  })
})

describe('unboundInputs', () => {
  const source = (key: string, extra: Partial<CatalogSource> = {}): CatalogSource => {
    const [pluginId, sourceId] = key.split(':') as [string, string]
    return { pluginId, sourceId, name: key, singular: 'Row', plural: 'Rows', identityScope: 'row', ...extra }
  }
  const catalog = [source('agents:turns'), source('github:pulls', { providerId: 'github' })]
  const derived = source('costs:spend', {
    inputs: {
      turns: { source: 'agents:turns', label: 'Agent turns' },
      pulls: { source: 'github:pulls', label: 'Pull requests' },
      gone: { source: 'old:source', label: 'Gone', optional: true },
    },
  })

  it('needs nothing for an input whose source takes no account, even in a plan saved with no inputs', () => {
    // A stored plan from before its inputs were bound: only the account-taking input is missing.
    expect(unboundInputs(derived, { parameters: {} }, catalog)).toEqual(['pulls'])
    expect(unboundInputs(derived, { parameters: {}, inputs: { pulls: { parameters: {} } } }, catalog)).toEqual([
      'pulls',
    ])
    expect(
      unboundInputs(derived, { parameters: {}, inputs: { pulls: { connectionId: 'work', parameters: {} } } }, catalog),
    ).toEqual([])
    // A source this Node doesn't list can't be bound by default.
    expect(
      unboundInputs(
        source('x:y', { inputs: { a: { source: 'old:source', label: 'A' } } }),
        { parameters: {} },
        catalog,
      ),
    ).toEqual(['a'])
  })
})
