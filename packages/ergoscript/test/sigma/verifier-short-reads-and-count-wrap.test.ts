/**
 * JVM sigma-state 6.0.7 parity for Fiat-Shamir conjecture child-count narrowing
 * (UnprovenTree.scala:279-280) and Cthreshold short coefficient reads
 * (SigSerializer.scala:156-163,247-253; CoreByteReader.scala:94-98;
 * GF2_192_Poly.scala:50-58).
 */
import { describe, expect, it } from 'vitest'
import { Gf2_192Element, Gf2_192Poly } from '../../src/crypto/gf2_192'
import type { SigmaBoolean } from '../../src/mir/types'
import { VerifyError } from '../../src/sigma/errors'
import {
  FS_CONJ_AND,
  FS_CONJ_OR,
  FsByteBuilder,
  fiatShamirHash,
  propBytes,
  writeFiatShamirInternalHeader,
} from '../../src/sigma/fiat-shamir'
import { ProofBytesReader } from '../../src/sigma/sig-serializer'
import { verifySignature } from '../../src/sigma/verifier'
import { hexToBytes } from '../_helpers'

const GEN_G = hexToBytes('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
const IDENTITY_PT = new Uint8Array(33)

describe('Fiat-Shamir conjecture child-count Short narrowing (UnprovenTree.scala:279-280)', () => {
  it.each([
    [FS_CONJ_AND, 32767, [0x00, 0x00, 0x7f, 0xff]],
    [FS_CONJ_AND, 32768, [0x00, 0x00, 0x80, 0x00]],
    [FS_CONJ_AND, 40000, [0x00, 0x00, 0x9c, 0x40]],
    [FS_CONJ_AND, 65535, [0x00, 0x00, 0xff, 0xff]],
    [FS_CONJ_OR, 40000, [0x00, 0x01, 0x9c, 0x40]],
  ] as const)('writes big-endian narrowed Short for type=%d childCount=%d', (conjType, count, expected) => {
    const builder = new FsByteBuilder(8)
    writeFiatShamirInternalHeader(builder, conjType, count)
    expect(Array.from(builder.toBytes())).toEqual(expected)
  })

  it('verifies Cand with 40000 empty Cand children using wrapped child count', () => {
    const emptyCand: SigmaBoolean = { tag: 'Cand', items: [] }
    const sb: SigmaBoolean = { tag: 'Cand', items: Array.from({ length: 40000 }, () => emptyCand) }
    const msg = hexToBytes('01020304')

    const builder = new FsByteBuilder(4 + 40000 * 4 + msg.length)
    builder.appendBytes(Uint8Array.from([0x00, 0x00, 0x9c, 0x40]))
    const childHeader = Uint8Array.from([0x00, 0x00, 0x00, 0x00])
    for (let i = 0; i < 40000; i++) builder.appendBytes(childHeader)
    builder.appendBytes(msg)
    const rootChallenge = fiatShamirHash(builder.toBytes())

    expect(verifySignature(sb, msg, rootChallenge)).toBe(true)

    const bad = rootChallenge.slice()
    bad[0] = (bad[0]! ^ 0x01) & 0xff
    expect(verifySignature(sb, msg, bad)).toBe(false)
  })
})

describe('Cthreshold short coefficient reads (SigSerializer.scala:156-163,247-253)', () => {
  it('ProofBytesReader.readBytesUpTo returns available bytes without throwing and consumes to EOF', () => {
    const buf = new Uint8Array([10, 20, 30, 40, 50])
    const reader = new ProofBytesReader(buf)

    const head = reader.readBytesUpTo(3)
    expect(Array.from(head)).toEqual([10, 20, 30])
    expect(reader.remaining()).toBe(2)

    head[0] = 99
    expect(buf[0]).toBe(10)

    const tail = reader.readBytesUpTo(10)
    expect(Array.from(tail)).toEqual([40, 50])
    expect(reader.remaining()).toBe(0)

    const eof = reader.readBytesUpTo(24)
    expect(eof.length).toBe(0)
    expect(reader.remaining()).toBe(0)
  })

  it('verifies Cthreshold(0, [Cand()]) with 0-byte and 12-byte truncated coefficient payloads', () => {
    const sb: SigmaBoolean = { tag: 'Cthreshold', k: 0, items: [{ tag: 'Cand', items: [] }] }
    const msg = hexToBytes('deadbeef')
    const fsInput = Uint8Array.from([
      0x00, 0x02, 0x00, 0x00, 0x01,
      0x00, 0x00, 0x00, 0x00,
      ...msg,
    ])
    const rootChallenge = fiatShamirHash(fsInput)

    // 24 bytes: root challenge only, 0 coefficient bytes remaining (SANTA sized-tree-spend #14).
    expect(verifySignature(sb, msg, rootChallenge)).toBe(true)

    // 36 bytes: root challenge + 12 partial coefficient bytes (SANTA sized-tree-spend #15).
    const halfCoeff = new Uint8Array(36)
    halfCoeff.set(rootChallenge, 0)
    halfCoeff.set(new Uint8Array(12).fill(0xab), 24)
    expect(verifySignature(sb, msg, halfCoeff)).toBe(true)

    // 48 bytes: root challenge + full 24-byte coefficient.
    const fullCoeff = new Uint8Array(48)
    fullCoeff.set(rootChallenge, 0)
    fullCoeff.set(new Uint8Array(24).fill(0xcd), 24)
    expect(verifySignature(sb, msg, fullCoeff)).toBe(true)

    // Mutated root challenge still rejects.
    const bad = halfCoeff.slice()
    bad[23] = (bad[23]! ^ 0x80) & 0xff
    expect(verifySignature(sb, msg, bad)).toBe(false)
  })

  it('consumes partial trailing coefficient bytes so subsequent leaf scalar reads see EOF', () => {
    // n=2, k=0 => nCoefs=2 (wants 48 bytes).
    // Supply 24-byte root + 24-byte coeff1 + 12 trailing bytes (36 bytes total < 48).
    // JVM readBytesChecked consumes all 36 bytes (cursor at EOF); GF2_192_Poly takes
    // floor(36/24) = 1 coefficient (degree 1), leaving 0 bytes for the leaf z (so z = 0).
    // Child 1 is ProveDlog(G) with z = 0 => commitment a = G^0 * G^(-c1) = -c1*G.
    // Child 2 is Cand().
    // To verify exact c1 = Q(1) = e0 XOR coeff1 and z = 0, pick any leaf commitment:
    // Use [ProveDlog(G), Cand()] with c1 = 0 => coeff1 = e0 so a = G^0 * G^0 = identity.
    // If the 12 trailing bytes leaked into z, then z != 0 and a = z*G != identity, failing verification.
    const leafG: SigmaBoolean = { tag: 'ProveDlog', h: GEN_G }
    const sb: SigmaBoolean = { tag: 'Cthreshold', k: 0, items: [leafG, { tag: 'Cand', items: [] }] }
    const msg = hexToBytes('11223344')

    const propG = propBytes(leafG)
    const fsBuilder = new FsByteBuilder(128)
    fsBuilder.appendBytes(Uint8Array.from([0x00, 0x02, 0x00, 0x00, 0x02]))
    fsBuilder.appendByte(0x01)
    fsBuilder.appendI16Be(propG.length)
    fsBuilder.appendBytes(propG)
    fsBuilder.appendI16Be(IDENTITY_PT.length)
    fsBuilder.appendBytes(IDENTITY_PT)
    fsBuilder.appendBytes(Uint8Array.from([0x00, 0x00, 0x00, 0x00]))
    fsBuilder.appendBytes(msg)
    const e0 = fiatShamirHash(fsBuilder.toBytes())

    // Choose coeff1 = e0 so degree-1 poly Q(x) = e0 + e0*x gives Q(1) = e0 XOR e0 = 0.
    const polyCheck = Gf2_192Poly.fromCoefficientsAndConstant(e0, Gf2_192Element.fromBytes(e0))
    expect(polyCheck.evaluate(1).isZero()).toBe(true)

    const proof = new Uint8Array(24 + 24 + 12)
    proof.set(e0, 0)
    proof.set(e0, 24)
    proof.set(new Uint8Array(12).fill(0x55), 48) // non-zero trailing fragment inside the 48-byte coeff read

    expect(verifySignature(sb, msg, proof)).toBe(true)
  })

  it('verifies Cthreshold(1, [ProveDlog(identity), ProveDlog(identity)]) with a 24-byte proof', () => {
    const idLeaf: SigmaBoolean = { tag: 'ProveDlog', h: IDENTITY_PT }
    const sb: SigmaBoolean = { tag: 'Cthreshold', k: 1, items: [idLeaf, idLeaf] }
    const msg = hexToBytes('5566')

    const propId = propBytes(idLeaf)
    const fsBuilder = new FsByteBuilder(256)
    fsBuilder.appendBytes(Uint8Array.from([0x00, 0x02, 0x01, 0x00, 0x02]))
    for (let i = 0; i < 2; i++) {
      fsBuilder.appendByte(0x01)
      fsBuilder.appendI16Be(propId.length)
      fsBuilder.appendBytes(propId)
      fsBuilder.appendI16Be(IDENTITY_PT.length)
      fsBuilder.appendBytes(IDENTITY_PT)
    }
    fsBuilder.appendBytes(msg)
    const e0 = fiatShamirHash(fsBuilder.toBytes())

    expect(verifySignature(sb, msg, e0)).toBe(true)
  })

  it('still rejects short Cor child challenge with truncated-signature', () => {
    const sb: SigmaBoolean = {
      tag: 'Cor',
      items: [{ tag: 'Cand', items: [] }, { tag: 'Cand', items: [] }],
    }
    const proof = new Uint8Array(36) // 24-byte root + 12-byte child challenge
    expect(() => verifySignature(sb, hexToBytes('01'), proof)).toThrow(VerifyError)
  })

  it('rejects Cthreshold wrapping a Cor when short coefficients starve the Cor child challenge', () => {
    const sb: SigmaBoolean = {
      tag: 'Cthreshold',
      k: 0,
      items: [{ tag: 'Cor', items: [{ tag: 'Cand', items: [] }, { tag: 'Cand', items: [] }] }],
    }
    const proof = new Uint8Array(24)
    expect(() => verifySignature(sb, hexToBytes('01'), proof)).toThrow(
      expect.objectContaining({ code: 'truncated-signature' }),
    )
  })

  it('rejects hand-built Cand and Cor exceeding JVM MaxArrayLength (100000 children)', () => {
    const emptyCand: SigmaBoolean = { tag: 'Cand', items: [] }
    const oversized = Array.from({ length: 100_001 }, () => emptyCand)
    const msg = hexToBytes('01020304')

    const builder = new FsByteBuilder(4 + 100_001 * 4 + msg.length)
    builder.appendBytes(Uint8Array.from([0x00, 0x00, 0x86, 0xa1]))
    const childHeader = Uint8Array.from([0x00, 0x00, 0x00, 0x00])
    for (let i = 0; i < 100_001; i++) builder.appendBytes(childHeader)
    builder.appendBytes(msg)
    const matchingRoot = fiatShamirHash(builder.toBytes())

    expect(verifySignature({ tag: 'Cand', items: oversized }, msg, matchingRoot)).toBe(false)
    expect(verifySignature({ tag: 'Cor', items: oversized }, msg, matchingRoot)).toBe(false)
  })

  it('ProofBytesReader.readBytesUpTo and readBytes reject negative or non-integer counts', () => {
    const r = new ProofBytesReader(new Uint8Array([1, 2, 3, 4]))
    for (const bad of [-1, -5, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => r.readBytesUpTo(bad)).toThrow(RangeError)
      expect(() => r.readBytes(bad)).toThrow(RangeError)
    }
    expect(r.remaining()).toBe(4)
  })
})
