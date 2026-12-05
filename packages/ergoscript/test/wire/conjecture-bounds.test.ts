import { describe, it, expect } from 'vitest'
import { ByteReader, ByteWriter } from '@ergots/scorex'
import { parseSigmaBoolean, serializeSigmaBoolean } from '../../src/wire/sigma-boolean'

function parseSB(hex: string) {
  const bytes = new Uint8Array(hex.match(/.{1,2}/g)!.map(b => parseInt(b, 16)))
  return parseSigmaBoolean(new ByteReader(bytes))
}

describe('empty CAND/COR: accepted at parse', () => {
  it('AND with count 0 parses as Cand with empty items', () => {
    const sb = parseSB('9600') // OP_AND + count=0
    expect(sb).toEqual({ tag: 'Cand', items: [] })
  })

  it('OR with count 0 parses as Cor with empty items', () => {
    const sb = parseSB('9700') // OP_OR + count=0
    expect(sb).toEqual({ tag: 'Cor', items: [] })
  })
})

describe('CTHRESHOLD k=0: accepted at parse', () => {
  it('CTHRESHOLD k=0, n=0 parses as Cthreshold with empty items', () => {
    const sb = parseSB('980000') // OP_ATLEAST + k=0 + n=0
    expect(sb).toEqual({ tag: 'Cthreshold', k: 0, items: [] })
  })

  it('CTHRESHOLD k=0, n=1 with a child parses successfully', () => {
    // OP_ATLEAST + k=0 + n=1 + child(ProveDlog with a valid point)
    // A valid 33-byte compressed point: 0x02 + 32 bytes that form a valid curve point
    // Using the generator point G compressed: 026e290e17cf53a72b11878ed31bd2382d0d4951dfb0b163186f00bb73f7102273
    const validPointHex = '026e290e17cf53a72b11878ed31bd2382d0d4951dfb0b163186f00bb73f7102273'
    const sb = parseSB('980001cd' + validPointHex)
    expect(sb.tag).toBe('Cthreshold')
    expect((sb as any).k).toBe(0)
    expect((sb as any).items.length).toBe(1)
  })

  it('CTHRESHOLD k=1, n=0 rejects at k > count check', () => {
    // k=1 > n=0 → rejected
    try {
      parseSB('980100')
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('cthreshold-k-out-of-range')
    }
  })
})

describe('serialize-side: conjecture bounds unchanged', () => {
  it('Cand with empty items throws arity-out-of-range on serialize', () => {
    try {
      serializeSigmaBoolean({ tag: 'Cand', items: [] }, new ByteWriter())
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('arity-out-of-range')
    }
  })

  it('Cthreshold with empty items throws arity-out-of-range on serialize', () => {
    try {
      serializeSigmaBoolean({ tag: 'Cthreshold', k: 0, items: [] }, new ByteWriter())
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('arity-out-of-range')
    }
  })

  it('Cthreshold k=0 throws cthreshold-k-out-of-range on serialize', () => {
    try {
      serializeSigmaBoolean({ tag: 'Cthreshold', k: 0, items: [{ tag: 'TrivialProp', value: true }] }, new ByteWriter())
      expect.fail('should have thrown')
    } catch (e: any) {
      expect(e.code).toBe('cthreshold-k-out-of-range')
    }
  })
})
