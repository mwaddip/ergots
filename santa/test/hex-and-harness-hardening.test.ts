import { describe, it, expect } from 'vitest'
import { hexToBytes } from '../src/hex'
import { budget } from '../src/harness/bounds'

describe('pre-release boundary hardening (@ergots/santa-runner)', () => {
  it('hexToBytes rejects non-hex characters that parseInt previously accepted', () => {
    expect(() => hexToBytes('0z')).toThrow(/bad hex/)
    expect(() => hexToBytes(' 5')).toThrow(/bad hex/)
    expect(() => hexToBytes('-1')).toThrow(/bad hex/)
    expect(Array.from(hexToBytes('0aFF'))).toEqual([0x0a, 0xff])
  })

  it('budget rejects overflowing memory_mb', () => {
    expect(() => budget({ limits: { memory_mb: Number.MAX_SAFE_INTEGER, wall_s: 10 } })).toThrow(/malformed/)
    expect(budget({ limits: { memory_mb: 512, wall_s: 10 } })).toEqual({ memoryMb: 512, wallS: 10 })
  })
})
