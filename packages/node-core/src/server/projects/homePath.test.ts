import { describe, expect, it } from 'vitest'
import { expandHome } from './homePath'

describe('expandHome', () => {
  it("reads a leading ~ as the Node's home folder and leaves every other path as typed", () => {
    expect(expandHome('~', '/home/sam')).toBe('/home/sam')
    expect(expandHome('~/code/app', '/home/sam')).toBe('/home/sam/code/app')
    expect(expandHome('/srv/~/app', '/home/sam')).toBe('/srv/~/app')
    expect(expandHome('~sam/app', '/home/sam')).toBe('~sam/app')
  })
})
