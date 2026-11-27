import { describe, expect, it } from 'vitest'
import { hostSaturated, parseSwapUsage } from './hostPressure'

describe('host pressure', () => {
  it('reads swap in use and its size from sysctl', () => {
    expect(parseSwapUsage('total = 11264.00M  used = 10159.12M  free = 1104.88M  (encrypted)')).toEqual({
      used: Math.round(10159.12 * 2 ** 20),
      total: 11264 * 2 ** 20,
    })
    expect(parseSwapUsage('nonsense')).toBeNull()
  })

  it('calls the machine saturated at two runnable threads per core or nine tenths of swap', () => {
    const swap = (used: number) => ({ used, total: 100 })
    expect(hostSaturated(23, 12, swap(10))).toBe(false)
    expect(hostSaturated(24, 12, swap(10))).toBe(true)
    expect(hostSaturated(4, 12, swap(90))).toBe(true)
    // No swap at all, as on a Linux Node with none configured, is not a full one.
    expect(hostSaturated(4, 12, { used: 0, total: 0 })).toBe(false)
    expect(hostSaturated(4, 12, null)).toBe(false)
  })
})
