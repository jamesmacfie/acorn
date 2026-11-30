import { describe, expect, it } from 'vitest'
import type { AgentConfigOption } from '../contract/wire.ts'
import {
  defaultAgentSessionDefaults,
  effectiveAgentDefaults,
  optionsWithDefaults,
  parseAgentSessionDefaults,
  rememberAgentDefaults,
  validateAgentSessionDefaults,
} from './sessionDefaults'

const option = (id: string, current: string | null, values: string[]): AgentConfigOption => ({
  id,
  label: id,
  category: 'other',
  currentValue: current,
  values: values.map((value) => ({ value, label: value })),
})

describe('optionsWithDefaults', () => {
  it('applies a stored value the provider still advertises', () => {
    const options = [option('model', 'gpt-5.1', ['gpt-5.1', 'gpt-5.1-max'])]
    expect(optionsWithDefaults(options, { model: 'gpt-5.1-max' })[0]?.currentValue).toBe('gpt-5.1-max')
  })

  it('drops a value the provider no longer offers, so a retired model cannot wedge every start', () => {
    const options = [option('model', 'gpt-5.1', ['gpt-5.1'])]
    expect(optionsWithDefaults(options, { model: 'gpt-4' })).toBe(options)
  })

  it('returns the same array when nothing applies', () => {
    const options = [option('model', 'gpt-5.1', ['gpt-5.1'])]
    expect(optionsWithDefaults(options, { model: 'gpt-5.1' })).toBe(options)
    expect(optionsWithDefaults(options, {})).toBe(options)
    expect(optionsWithDefaults(options, { reasoning: 'high' })).toBe(options)
  })
})

describe('stored defaults', () => {
  it('reads the last values while following, and the pinned ones otherwise', () => {
    const record = {
      ...defaultAgentSessionDefaults(),
      continueAfterUsageLimit: true,
      stopIdleAfterMinutes: 30,
      keepArchivedHistoryDays: 0,
      followLastSession: true,
      pinned: { codex: { model: 'pinned' } },
      last: { codex: { model: 'last' } },
      inline: { providerId: null, pinned: {} },
    }
    expect(effectiveAgentDefaults(record, 'codex')).toEqual({ model: 'last' })
    expect(effectiveAgentDefaults({ ...record, followLastSession: false }, 'codex')).toEqual({ model: 'pinned' })
    expect(effectiveAgentDefaults(record, 'claude-code')).toEqual({})
  })

  it('merges a remembered change into the provider it came from', () => {
    const record = rememberAgentDefaults(
      { ...defaultAgentSessionDefaults(), last: { codex: { model: 'a', reasoning: 'low' } } },
      'codex',
      { reasoning: 'high' },
    )
    expect(record.last).toEqual({ codex: { model: 'a', reasoning: 'high' } })
  })

  it('falls back to the built-in record when the stored row is unusable', () => {
    expect(parseAgentSessionDefaults(null)).toEqual(defaultAgentSessionDefaults())
    expect(parseAgentSessionDefaults('{')).toEqual(defaultAgentSessionDefaults())
    expect(parseAgentSessionDefaults('{"pinned":{"codex":{"model":7}}}')).toEqual(defaultAgentSessionDefaults())
  })

  it('fills the fields a write left out', () => {
    expect(parseAgentSessionDefaults('{"followLastSession":false}')).toEqual({
      ...defaultAgentSessionDefaults(),
      followLastSession: false,
    })
  })

  it('refuses a value that is not a string, and an over-long id', () => {
    expect(validateAgentSessionDefaults({ pinned: { codex: { model: 7 } } }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ pinned: { codex: { ['x'.repeat(201)]: 'a' } } }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ followLastSession: 'yes' }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ continueAfterUsageLimit: 'yes' }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ stopIdleAfterMinutes: 45 }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ stopIdleAfterMinutes: 0 })).toEqual({
      ok: true,
      value: { stopIdleAfterMinutes: 0 },
    })
    expect(validateAgentSessionDefaults({ stopIdleAboveGigabytes: 3 }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ stopIdleAboveGigabytes: 0 })).toEqual({
      ok: true,
      value: { stopIdleAboveGigabytes: 0 },
    })
    expect(validateAgentSessionDefaults({ warnRepeatedToolCallsAfter: 4 }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ warnRepeatedToolCallsAfter: 0 })).toEqual({
      ok: true,
      value: { warnRepeatedToolCallsAfter: 0 },
    })
    expect(validateAgentSessionDefaults({ keepArchivedHistoryDays: 7 }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ keepArchivedHistoryDays: 365 })).toEqual({
      ok: true,
      value: { keepArchivedHistoryDays: 365 },
    })
    expect(validateAgentSessionDefaults([]).ok).toBe(false)
  })

  it("keeps each project's New row, and refuses a map that isn't ids to ids", () => {
    expect(validateAgentSessionDefaults({ projectChoices: { p1: 'codex' } })).toEqual({
      ok: true,
      value: { projectChoices: { p1: 'codex' } },
    })
    expect(validateAgentSessionDefaults({ projectChoices: { p1: '' } }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ projectChoices: { p1: 7 } }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ projectChoices: ['codex'] }).ok).toBe(false)
  })

  it('keeps hidden harnesses as a list of ids without repeats, and refuses anything else', () => {
    expect(validateAgentSessionDefaults({ hiddenProviders: ['codex', 'codex'] })).toEqual({
      ok: true,
      value: { hiddenProviders: ['codex'] },
    })
    expect(validateAgentSessionDefaults({ hiddenProviders: 'codex' }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ hiddenProviders: [''] }).ok).toBe(false)
    expect(validateAgentSessionDefaults({ hiddenProviders: Array.from({ length: 21 }, (_, i) => `p${i}`) }).ok).toBe(
      false,
    )
    expect(parseAgentSessionDefaults('{"followLastSession":false}').hiddenProviders).toEqual([])
  })

  it('drops an empty choice rather than storing it as a value', () => {
    const result = validateAgentSessionDefaults({ pinned: { codex: { model: '' } } })
    expect(result.ok && result.value.pinned).toEqual({})
  })

  it('upgrades an earlier saved row with parent inheritance without losing its ordinary defaults', () => {
    const saved = parseAgentSessionDefaults(
      JSON.stringify({
        followLastSession: false,
        pinned: { codex: { reasoning: 'high' } },
      }),
    )
    expect(saved.spawned).toEqual({ mode: 'inherit', profileId: null, pinned: {} })
    expect(saved.pinned).toEqual({ codex: { reasoning: 'high' } })
  })

  it('accepts independent spawn defaults and refuses malformed or unbounded choices', () => {
    const spawned = {
      mode: 'explicit',
      profileId: 'claude-code',
      pinned: { claude: { model: 'opus', effort: 'high' } },
    }
    expect(validateAgentSessionDefaults({ spawned })).toEqual({ ok: true, value: { spawned } })
    for (const invalid of [
      [],
      { ...spawned, mode: 'last' },
      { ...spawned, profileId: 1 },
      { ...spawned, pinned: { claude: { model: 1 } } },
      { ...spawned, pinned: { claude: { model: 'x'.repeat(501) } } },
    ])
      expect(validateAgentSessionDefaults({ spawned: invalid }).ok).toBe(false)
  })
})
