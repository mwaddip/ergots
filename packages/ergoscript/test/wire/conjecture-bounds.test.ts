import { describe, it, expect } from 'vitest'
import { ByteReader, ByteWriter } from '@ergots/scorex'
import {
  parseSigmaBoolean,
  serializeSigmaBoolean,
  SigmaBooleanParseError,
  SigmaBooleanSerializeError,
} from '../../src/wire/sigma-boolean'

function parseSB(hex: string) {
  const bytes = new Uint8Array(hex.match(/.{1,2}/g)!.map(b => parseInt(b, 16)))
  return parseSigmaBoolean(new ByteReader(bytes))
}

// Compressed secp256k1 generator point G.
const SECP256K1_G_HEX = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'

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

  it('CTHRESHOLD k=0, n=1 with a ProveDlog child parses successfully', () => {
    const sb = parseSB('980001cd' + SECP256K1_G_HEX)
    expect(sb.tag).toBe('Cthreshold')
    if (sb.tag !== 'Cthreshold') throw new Error('unreachable')
    expect(sb.k).toBe(0)
    expect(sb.items.length).toBe(1)
  })

  it('CTHRESHOLD k=1, n=0 rejects at k > count check with SigmaBooleanParseError', () => {
    let err: unknown
    try {
      parseSB('980100')
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(SigmaBooleanParseError)
    expect((err as SigmaBooleanParseError).code).toBe('cthreshold-k-out-of-range')
  })
})

describe('serialize-side: JVM conjecture bounds (0 <= k <= items.length <= 255)', () => {
  it('Cand and Cor with empty items serialize to exact bytes', () => {
    const wAnd = new ByteWriter()
    serializeSigmaBoolean({ tag: 'Cand', items: [] }, wAnd)
    expect(Array.from(wAnd.toBytes())).toEqual([0x96, 0x00])

    const wOr = new ByteWriter()
    serializeSigmaBoolean({ tag: 'Cor', items: [] }, wOr)
    expect(Array.from(wOr.toBytes())).toEqual([0x97, 0x00])
  })

  it('Cthreshold with k=0, n=0 serializes to [0x98, 0x00, 0x00]', () => {
    const w = new ByteWriter()
    serializeSigmaBoolean({ tag: 'Cthreshold', k: 0, items: [] }, w)
    expect(Array.from(w.toBytes())).toEqual([0x98, 0x00, 0x00])
  })

  it('Cthreshold with k=0, n=1 serializes to exact bytes', () => {
    const w = new ByteWriter()
    serializeSigmaBoolean({ tag: 'Cthreshold', k: 0, items: [{ tag: 'TrivialProp', value: true }] }, w)
    expect(Array.from(w.toBytes())).toEqual([0x98, 0x00, 0x01, 0xd3])
  })

  it('Cthreshold with k > items.length throws SigmaBooleanSerializeError without mutating writer', () => {
    for (const sb of [
      { tag: 'Cthreshold' as const, k: 5, items: [] },
      { tag: 'Cthreshold' as const, k: 2, items: [{ tag: 'TrivialProp' as const, value: true }] },
    ]) {
      const w = new ByteWriter()
      let err: unknown
      try {
        serializeSigmaBoolean(sb, w)
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(SigmaBooleanSerializeError)
      expect((err as SigmaBooleanSerializeError).code).toBe('cthreshold-k-out-of-range')
      expect(w.length).toBe(0)
    }
  })

  it('Cthreshold with negative or non-integer k throws SigmaBooleanSerializeError without mutating writer', () => {
    for (const badK of [-1, 1.5, Number.NaN]) {
      const w = new ByteWriter()
      let err: unknown
      try {
        serializeSigmaBoolean(
          { tag: 'Cthreshold', k: badK, items: [{ tag: 'TrivialProp', value: true }, { tag: 'TrivialProp', value: true }] },
          w,
        )
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(SigmaBooleanSerializeError)
      expect((err as SigmaBooleanSerializeError).code).toBe('cthreshold-k-out-of-range')
      expect(w.length).toBe(0)
    }
  })
})
