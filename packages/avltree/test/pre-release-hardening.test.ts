import { describe, it, expect } from 'vitest'
import { deserializeNode, negInfKey, posInfKey } from '../src/index'
import { parseProofPackedTree } from '../src/proof-decode'

describe('pre-release boundary hardening (@ergots/avltree)', () => {
  it('parseProofPackedTree rejects NaN and non-positive keyLength without hanging', () => {
    const digest = new Uint8Array(33)
    const proof = new Uint8Array([0x01, 0x00])
    expect(parseProofPackedTree(proof, { keyLength: Number.NaN, valueLengthOpt: null }, digest))
      .toEqual({ ok: false, reason: 'proof-malformed' })
    expect(parseProofPackedTree(proof, { keyLength: 0, valueLengthOpt: null }, digest))
      .toEqual({ ok: false, reason: 'proof-malformed' })
    expect(parseProofPackedTree(proof, { keyLength: 1.5, valueLengthOpt: null }, digest))
      .toEqual({ ok: false, reason: 'proof-malformed' })
  })

  it('deserializeNode and sentinel helpers reject invalid keyLength', () => {
    const dummy = new Uint8Array([0x00, 0, 0, 0, 0])
    expect(() => deserializeNode(dummy, { keyLength: 0, valueLengthOpt: null })).toThrow(RangeError)
    expect(() => deserializeNode(dummy, { keyLength: Number.NaN, valueLengthOpt: null })).toThrow(RangeError)
    expect(() => negInfKey(0)).toThrow(RangeError)
    expect(() => negInfKey(Number.NaN)).toThrow(RangeError)
    expect(() => posInfKey(-1)).toThrow(RangeError)
    expect(() => posInfKey(1.5)).toThrow(RangeError)
  })
})
