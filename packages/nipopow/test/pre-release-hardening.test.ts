import { describe, it, expect } from 'vitest'
import {
  nextRecalculationHeight,
  previousHeightsRequiredForRecalculation,
  verifyParsedProof,
  type NipopowProof,
  type PoPowHeader,
} from '../src/index'
import { MerkleTree } from '../src/merkle'
import { serializeGetNipopowProof, EnvelopeParseError } from '../src/envelope'
import { proveWithReader, ProofBuildError, type PopowHeaderReader } from '../src/prover'

describe('pre-release boundary hardening (@ergots/nipopow)', () => {
  it('MerkleTree.proofByIndices returns null on NaN or non-integer indices', () => {
    const tree = new MerkleTree([new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)])
    expect(tree.proofByIndices([Number.NaN])).toBeNull()
    expect(tree.proofByIndices([0.5])).toBeNull()
    expect(tree.proofByIndices([0, Number.POSITIVE_INFINITY])).toBeNull()
  })

  it('serializeGetNipopowProof rejects non-integer m or k', () => {
    expect(() => serializeGetNipopowProof({ m: 1.5, k: 2, headerId: null, futurePad: new Uint8Array(0) }))
      .toThrow(EnvelopeParseError)
    expect(() => serializeGetNipopowProof({ m: 2, k: Number.NaN, headerId: null, futurePad: new Uint8Array(0) }))
      .toThrow(EnvelopeParseError)
  })

  it('difficulty height selectors reject invalid epochLength or useLastEpochs', () => {
    expect(() => nextRecalculationHeight(10, 0)).toThrow(RangeError)
    expect(() => nextRecalculationHeight(10, Number.NaN)).toThrow(RangeError)
    expect(() => previousHeightsRequiredForRecalculation(10, 0, 8)).toThrow(RangeError)
    expect(() => previousHeightsRequiredForRecalculation(10, 128, 1)).toThrow(RangeError)
    expect(() => previousHeightsRequiredForRecalculation(10, 128, Number.NaN)).toThrow(RangeError)
  })

  it('verifyParsedProof rejects NaN or negative v2ActivationHeight before inspecting proof', () => {
    const dummyProof = {
      m: 0,
      k: 0,
      prefix: [],
      suffixHead: {} as NipopowProof['suffixHead'],
      suffixTail: [],
      continuous: false,
    } as unknown as NipopowProof
    expect(() => verifyParsedProof(dummyProof, { v2ActivationHeight: Number.NaN })).toThrow(RangeError)
    expect(() => verifyParsedProof(dummyProof, { v2ActivationHeight: -1 })).toThrow(RangeError)
  })

  it('proveWithReader rejects cyclic or NaN-height readers with ProofBuildError cyclic-reader', async () => {
    const id1 = new Uint8Array(32).fill(1)
    const id2 = new Uint8Array(32).fill(2)
    const makePopow = (id: Uint8Array, height: number, links: Uint8Array[]): PoPowHeader => ({
      header: { id, height } as PoPowHeader['header'],
      interlinks: links,
      interlinksProof: { indices: [], proofs: [] },
    })
    const cyclicNode = makePopow(id2, 5, [id1, id2]) // level 0 self-loop
    const reader: PopowHeaderReader = {
      headersHeight: async () => 5,
      lastHeaders: async () => [cyclicNode.header],
      bestHeadersAfter: async () => [],
      popowHeaderById: async () => cyclicNode,
      popowHeaderAtHeight: async () => makePopow(id1, 1, []),
    }
    await expect(proveWithReader(reader, { m: 1, k: 1 })).rejects.toMatchObject({
      name: 'ProofBuildError',
      code: 'cyclic-reader',
    })

    const nanNode = makePopow(id2, Number.NaN, [id1, id2])
    const nanReader: PopowHeaderReader = {
      ...reader,
      lastHeaders: async () => [nanNode.header],
      popowHeaderById: async () => nanNode,
    }
    await expect(proveWithReader(nanReader, { m: 1, k: 1 })).rejects.toBeInstanceOf(ProofBuildError)
  })
})
