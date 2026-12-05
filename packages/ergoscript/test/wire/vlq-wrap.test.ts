import { describe, it, expect } from 'vitest'
import { ByteReader } from '@ergots/scorex'

// Build a VLQ encoding for a number.
function vlq(n: bigint): number[] {
  const o: number[] = []
  let v = n
  do {
    let b = Number(v & 0x7fn)
    v = v >> 7n
    if (v > 0n) b |= 0x80
    o.push(b)
  } while (v > 0n)
  return o
}

function makeReader(vlqBytes: number[]): ByteReader {
  return new ByteReader(Uint8Array.from(vlqBytes))
}

describe('ByteReader.readUShortVLQ: VLQ→64-bit→32-bit truncation', () => {
  it('accepts 2^32 (wraps to 0) — reads past the full VLQ', () => {
    const r = makeReader(vlq(2n ** 32n))
    expect(r.readUShortVLQ('test', 'arity-out-of-range')).toBe(0)
    expect(r.position).toBeGreaterThan(1) // VLQ of 2^32 = 5 bytes
  })

  it('accepts 2^32 + 0xFFFF (wraps to 0xFFFF) — reads past the full VLQ', () => {
    const r = makeReader(vlq(2n ** 32n + 0xffffn))
    expect(r.readUShortVLQ('test', 'arity-out-of-range')).toBe(0xffff)
  })

  it('accepts 2^32 + 1 (wraps to 1)', () => {
    const r = makeReader(vlq(2n ** 32n + 1n))
    expect(r.readUShortVLQ('test', 'arity-out-of-range')).toBe(1)
  })

  it('accepts 0xFFFF (boundary — no wrap needed)', () => {
    const r = makeReader(vlq(0xffffn))
    expect(r.readUShortVLQ('test', 'arity-out-of-range')).toBe(0xffff)
  })

  it('accepts 0 (zero)', () => {
    const r = makeReader([0x00])
    expect(r.readUShortVLQ('test', 'arity-out-of-range')).toBe(0)
  })

  it('rejects 0x10000 (above u16, no wrap)', () => {
    const r = makeReader(vlq(0x10000n))
    try {
      r.readUShortVLQ('test', 'arity-out-of-range')
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('arity-out-of-range')
    }
  })

  it('rejects 2^32 + 0x10000 (wraps to 0x10000, above u16)', () => {
    const r = makeReader(vlq(2n ** 32n + 0x10000n))
    try {
      r.readUShortVLQ('test', 'arity-out-of-range')
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('arity-out-of-range')
    }
  })

  it('rejects 2^64 - 1 (max VLQ, wraps to 0xFFFFFFFF > 0xFFFF)', () => {
    const r = makeReader(vlq(2n ** 64n - 1n))
    try {
      r.readUShortVLQ('test', 'arity-out-of-range')
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('arity-out-of-range')
    }
  })
})
