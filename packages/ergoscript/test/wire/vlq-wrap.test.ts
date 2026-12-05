import { describe, it, expect } from 'vitest'
import { ByteReader, ReaderError } from '@ergots/scorex'
import { ExprParseError } from '../../src/wire/errors'
import { parseTree } from '../../src/wire/ergo-tree'
import { parseSValue, SValueParseError } from '../../src/wire/parse-svalue'
import { parseSigmaBoolean, SigmaBooleanParseError } from '../../src/wire/sigma-boolean'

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

describe('ByteReader.readUShortVLQ: VLQ -> 64-bit -> 32-bit truncation', () => {
  it('accepts 2^32 (wraps to 0) and consumes all 5 bytes', () => {
    const r = makeReader(vlq(2n ** 32n))
    expect(r.readUShortVLQ('test')).toBe(0)
    expect(r.position).toBe(5)
  })

  it('accepts 2^32 + 0xFFFF (wraps to 0xFFFF) and consumes all 5 bytes', () => {
    const r = makeReader(vlq(2n ** 32n + 0xffffn))
    expect(r.readUShortVLQ('test')).toBe(0xffff)
    expect(r.position).toBe(5)
  })

  it('accepts 2^32 + 1 (wraps to 1)', () => {
    const r = makeReader(vlq(2n ** 32n + 1n))
    expect(r.readUShortVLQ('test')).toBe(1)
    expect(r.position).toBe(5)
  })

  it('accepts 0xFFFF and 0', () => {
    expect(makeReader(vlq(0xffffn)).readUShortVLQ('test')).toBe(0xffff)
    expect(makeReader([0x00]).readUShortVLQ('test')).toBe(0)
  })

  it('rejects values above 0xFFFF after 32-bit truncation with ReaderError("value-out-of-range")', () => {
    for (const v of [0x10000n, 2n ** 32n + 0x10000n, 0x80000000n, 2n ** 64n - 1n]) {
      let err: unknown
      try {
        makeReader(vlq(v)).readUShortVLQ('test')
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(ReaderError)
      expect((err as ReaderError).code).toBe('value-out-of-range')
    }
  })
})

describe('ergoscript domain error classes preserved on > 0xFFFF getUShort reads', () => {
  it('ConcreteCollection (0x83) wraps 2^32 to 0 and throws ExprParseError on 0x10000', () => {
    // v0 tree, OP_COLL (0x83), count = 2^32 (wraps to 0), elemType = SInt (0x04)
    const tree = parseTree(Uint8Array.from([0x00, 0x83, ...vlq(2n ** 32n), 0x04]))
    expect('body' in tree && tree.body.tag === 'Collection' && tree.body.items.length).toBe(0)

    let err: unknown
    try {
      parseTree(Uint8Array.from([0x00, 0x83, ...vlq(0x10000n), 0x04]))
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ExprParseError)
    expect((err as ExprParseError).code).toBe('collection-size-out-of-range')
  })

  it('parseSValue throws SValueParseError on > 0xFFFF lengths', () => {
    const cases: [Parameters<typeof parseSValue>[0], number, string][] = [
      [{ tag: 'SBigInt' }, 0, 'bigint-too-large'],
      [{ tag: 'SUnsignedBigInt' }, 3, 'unsigned-bigint-too-large'],
      [{ tag: 'SColl', elem: { tag: 'SByte' } }, 0, 'coll-length-out-of-range'],
    ]
    for (const [tpe, ver, code] of cases) {
      let err: unknown
      try {
        parseSValue(tpe, ver, makeReader(vlq(0x10000n)), new Map())
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(SValueParseError)
      expect((err as SValueParseError).code).toBe(code)
    }
  })

  it('parseSigmaBoolean throws SigmaBooleanParseError on > 0xFFFF counts and k', () => {
    for (const [bytes, code] of [
      [[0x96, ...vlq(0x10000n)], 'arity-out-of-range'],
      [[0x98, ...vlq(0x10000n)], 'cthreshold-k-out-of-range'],
      [[0x98, 0x00, ...vlq(0x10000n)], 'arity-out-of-range'],
    ] as const) {
      let err: unknown
      try {
        parseSigmaBoolean(makeReader([...bytes]))
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(SigmaBooleanParseError)
      expect((err as SigmaBooleanParseError).code).toBe(code)
    }
  })
})
