import { describe, expect, it } from 'vitest'
import {
  ByteReader,
  ByteWriter,
  PowZeroTargetError,
  deriveHeaderId,
  encodeVlqU,
  encodeVlqZigZag,
} from '@ergots/scorex'
import { blake2b256 } from '../src/crypto/blake2b256.ts'
import {
  parseProof,
  serializeProof,
  verifyParsedProof,
  compareProofs,
  ProofParseError,
  ProofVerificationError,
} from '../src/index.ts'
import { checkInterlinksProof } from '../src/verifier.ts'
import { parsePoPowHeader, serializePoPowHeader } from '../src/popow-header.ts'
import {
  MerkleTree,
  NodeSide,
  hashExtensionLeaf,
  packInterlinks,
  parseBatchMerkleProof,
  verifyBatchMerkleProof,
} from '../src/merkle.ts'
import type { BatchMerkleProof, ExtensionKV, LevelNode } from '../src/merkle.ts'
import {
  EnvelopeParseError,
  parseGetNipopowProof,
  parseNipopowProofEnvelope,
} from '../src/envelope.ts'
import { maxLevelOf, ORDER } from '../src/level.ts'
import { prove, proveWithReader, ProofBuildError, updateInterlinks, makePopowHeader } from '../src/prover.ts'
import type { PoPowHeader, PopowHeaderReader } from '../src/prover.ts'
import {
  buildSyntheticProof,
  headerWithHit,
  makeId,
  makePoPowHeader,
  makeSyntheticHeader,
} from './helpers.ts'

describe('SCX-01 in verifier: zero-decoded nBits surfaces as ProofVerificationError(pow-failed)', () => {
  it('converts PowZeroTargetError into ProofVerificationError with code pow-failed', () => {
    const proof = buildSyntheticProof({
      prefixHeights: [],
      suffixHeadHeight: 10,
      m: 1,
      k: 1,
    })
    proof.suffixHead.header.version = 2
    proof.suffixHead.header.nBits = 0x01000000 // decodes to 0

    let caught: unknown
    try {
      verifyParsedProof(proof, { checkPoW: true })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ProofVerificationError)
    expect((caught as ProofVerificationError).code).toBe('pow-failed')
    expect((caught as Error).cause).toBeInstanceOf(PowZeroTargetError)
  })
})

describe('NIP-01: iterative validateMultiproof handles deep proofs without stack overflow', () => {
  it('verifies a 20,000-level single-leaf BatchMerkleProof iteratively in linear time', () => {
    const DEPTH = 20_000
    const leaf: ExtensionKV = { key: new Uint8Array([0x01, 0x00]), value: new Uint8Array(33) }
    const leafHash = hashExtensionLeaf(leaf)
    const siblingHash = new Uint8Array(32).fill(0x5a)

    // Precompute the exact root iteratively
    let cur = leafHash
    const proofs: LevelNode[] = new Array(DEPTH)
    for (let i = 0; i < DEPTH; i++) {
      proofs[i] = { hash: siblingHash, side: NodeSide.Right }
      const buf = new Uint8Array(1 + 32 + 32)
      buf[0] = 0x01
      buf.set(cur, 1)
      buf.set(siblingHash, 33)
      cur = blake2b256(buf)
    }

    const proof: BatchMerkleProof = {
      indices: [{ index: 0, hash: leafHash }],
      proofs,
    }
    expect(verifyBatchMerkleProof(proof, [leaf], cur)).toBe(true)

    const wrongRoot = cur.slice()
    wrongRoot[0] = wrongRoot[0]! ^ 0xff
    expect(verifyBatchMerkleProof(proof, [leaf], wrongRoot)).toBe(false)
  })
})

describe('NIP-02: PoPowParams signed i32 bounds (m <= i32.max, k <= i32.max, m + k <= i32.max)', () => {
  const I32_MAX = 0x7fffffff

  it('parseProof rejects m > i32.max, k > i32.max, and m + k > i32.max', () => {
    const validProof = buildSyntheticProof({
      prefixHeights: [],
      suffixHeadHeight: 1,
      m: 1,
      k: 1,
    })
    validProof.suffixHead.interlinks = [makeId(1)]
    validProof.suffixHead.interlinksProof = { indices: [], proofs: [] }

    const cases: Array<[number, number, string]> = [
      [I32_MAX + 1, 1, 'invalid-m'],
      [1, I32_MAX + 1, 'invalid-k'],
      [I32_MAX, 1, 'invalid-mk'],
      [0x40000000, 0x40000000, 'invalid-mk'],
    ]
    for (const [m, k, expectedCode] of cases) {
      const bytes = serializeProof({ ...validProof, m, k })
      let caught: unknown
      try {
        parseProof(bytes)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ProofParseError)
      expect((caught as ProofParseError).code).toBe(expectedCode)
    }
  })

  it('verifyParsedProof rejects non-integer, > i32.max, and m + k > i32.max', () => {
    const base = buildSyntheticProof({ prefixHeights: [], suffixHeadHeight: 1, m: 1, k: 1 })
    const cases: Array<[number, number, string]> = [
      [1.5, 1, 'invalid-m'],
      [NaN, 1, 'invalid-m'],
      [I32_MAX + 1, 1, 'invalid-m'],
      [1, 1.5, 'invalid-k'],
      [1, I32_MAX + 1, 'invalid-k'],
      [I32_MAX, 1, 'invalid-mk'],
    ]
    for (const [m, k, expectedCode] of cases) {
      let caught: unknown
      try {
        verifyParsedProof({ ...base, m, k }, { checkPoW: false })
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ProofVerificationError)
      expect((caught as ProofVerificationError).code).toBe(expectedCode)
    }
  })

  it('prove and proveWithReader reject m/k > i32.max and m + k > i32.max', async () => {
    const dummyReader: PopowHeaderReader = {
      headersHeight: async () => 10,
      popowHeaderById: async () => null,
      popowHeaderAtHeight: async () => null,
      lastHeaders: async () => [],
      bestHeadersAfter: async () => [],
    }
    const cases: Array<[number, number, string]> = [
      [I32_MAX + 1, 1, 'invalid-m'],
      [1, I32_MAX + 1, 'invalid-k'],
      [I32_MAX, 1, 'invalid-mk'],
    ]
    for (const [m, k, expectedCode] of cases) {
      let syncErr: unknown
      try {
        prove([], { m, k })
      } catch (e) {
        syncErr = e
      }
      expect(syncErr).toBeInstanceOf(ProofBuildError)
      expect((syncErr as ProofBuildError).code).toBe(expectedCode)

      let asyncErr: unknown
      try {
        await proveWithReader(dummyReader, { m, k })
      } catch (e) {
        asyncErr = e
      }
      expect(asyncErr).toBeInstanceOf(ProofBuildError)
      expect((asyncErr as ProofBuildError).code).toBe(expectedCode)
    }
  })
})

describe('NIP-03: maxLevelOf JVM Double.toInt saturation + PowZeroTargetError + compareProofs safety', () => {
  it('maxLevelOf throws PowZeroTargetError on zero-decoded nBits BEFORE powHit', () => {
    const h = makeSyntheticHeader(makeId(2), makeId(1), 2)
    h.nBits = 0x01000000
    // Empty parentId proves powHit/serializeHeaderWithoutPow is never called
    h.parentId = new Uint8Array(0)
    expect(() => maxLevelOf(h)).toThrow(PowZeroTargetError)
  })

  it('maxLevelOf matches JVM Double.toInt on hit=0, decoded<0, and decoded>ORDER', () => {
    // realHit === 0, requiredTarget > 0 -> +Infinity -> Int.MaxValue (0x7fffffff)
    const zeroHit = headerWithHit(5, 0n)
    expect(maxLevelOf(zeroHit)).toBe(0x7fffffff)

    // decoded < 0 (sign bit 0x800000 set in compact bits) -> requiredTarget < 0 -> Math.log(<0) = NaN -> 0
    const negDiff = headerWithHit(5, ORDER / 4096n)
    negDiff.nBits = 0x04800001
    expect(maxLevelOf(negDiff)).toBe(0)

    // decoded > ORDER -> requiredTarget = 0, realHit > 0 -> -Infinity -> Int.MinValue (-0x80000000)
    const hugeDiff = headerWithHit(5, 100n)
    hugeDiff.nBits = 0x217fffff
    expect(maxLevelOf(hugeDiff)).toBe(-0x80000000)

    // requiredTarget = 0 AND realHit = 0 -> (-Infinity) - (-Infinity) = NaN -> 0
    const bothZero = headerWithHit(5, 0n)
    bothZero.nBits = 0x217fffff
    expect(maxLevelOf(bothZero)).toBe(0)
  })

  it('compareProofs returns false on PowZeroTargetError and does not hang on Int.MaxValue level', () => {
    // Build a wire-consistent chain whose header.ids equal deriveHeaderId(serializeHeader(h)),
    // so serializeProof -> parseProof preserves valid connections & LCA.
    const REQUIRED = ORDER / 4096n
    const levels = [0, 0, 1, 0, 0, 0]
    const chain: PoPowHeader[] = []
    let interlinks: Uint8Array[] = []
    for (let i = 0; i < levels.length; i++) {
      const height = i + 1
      const hit = (REQUIRED * 2n) / (3n * (1n << BigInt(levels[i]!)))
      const h = headerWithHit(height, hit)
      if (chain.length > 0) {
        const prev = chain[chain.length - 1]!
        h.parentId = prev.header.id
        interlinks = updateInterlinks(prev.header, interlinks)
      }
      h.id = deriveHeaderId(h)
      chain.push(makePopowHeader(h, interlinks.length === 0 ? [h.id] : interlinks))
    }

    const proofA = prove(chain, { m: 1, k: 1 })
    const proofB = prove(chain.slice(0, 4), { m: 1, k: 1 })
    // Sanity: valid proofA beats shorter valid proofB
    expect(compareProofs(serializeProof(proofA), serializeProof(proofB))).toBe(true)

    // Corrupt tip header in proofA to nBits = 0x01000000 (decoded 0) -> JVM catches Throwable -> false
    const badNBits = {
      ...proofA,
      suffixHead: {
        ...proofA.suffixHead,
        header: { ...proofA.suffixHead.header, nBits: 0x01000000 },
      },
    }
    expect(compareProofs(serializeProof(badNBits), serializeProof(proofB))).toBe(false)

    // Set diverging tip header in proofA to powDistance = 0n (level = 0x7fffffff) with m = 1:
    // must complete immediately without hanging or BigInt overflow, and beat proofB.
    const maxLvlProof = {
      ...proofA,
      suffixHead: {
        ...proofA.suffixHead,
        header: {
          ...proofA.suffixHead.header,
          autolykosSolution: { ...proofA.suffixHead.header.autolykosSolution, powDistance: 0n },
        },
      },
    }
    expect(compareProofs(serializeProof(maxLvlProof), serializeProof(proofB))).toBe(true)
    expect(compareProofs(serializeProof(proofB), serializeProof(maxLvlProof))).toBe(false)
  })
})

describe('NIP-04: PoPowHeader MAX_INTERLINKS = 256', () => {
  it('accepts 256 interlinks and rejects 257 as oversized', () => {
    const base = makePoPowHeader(makeId(2), makeId(1), 2)
    base.interlinks = Array.from({ length: 256 }, (_, i) => makeId(i + 1))
    const bytes256 = serializePoPowHeader(base)
    const parsed = parsePoPowHeader(new ByteReader(bytes256))
    expect(parsed.interlinks).toHaveLength(256)

    const tooMany = {
      ...base,
      interlinks: Array.from({ length: 257 }, (_, i) => makeId(i + 1)),
    }
    const bytes257 = serializePoPowHeader(tooMany)
    let caught: unknown
    try {
      parsePoPowHeader(new ByteReader(bytes257))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ProofParseError)
    expect((caught as ProofParseError).code).toBe('oversized')
  })
})

describe('NIP-05 & NIP-06: envelope truncation wrapping, defensive copy, and u16 padLen cap', () => {
  it('NIP-05: parseGetNipopowProof wraps truncated headerId as EnvelopeParseError(truncated) and defensively copies', () => {
    // Truncated headerId: m=1, k=1, headerIdPresent=1, only 10 bytes of headerId
    const w = new ByteWriter()
    w.writeBytes(encodeVlqZigZag(1n))
    w.writeBytes(encodeVlqZigZag(1n))
    w.writeU8(1)
    w.writeBytes(new Uint8Array(10))
    let caught: unknown
    try {
      parseGetNipopowProof(w.toBytes())
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EnvelopeParseError)
    expect((caught as EnvelopeParseError).code).toBe('truncated')

    // Valid headerId must not alias input Uint8Array or Node Buffer
    const wOk = new ByteWriter()
    wOk.writeBytes(encodeVlqZigZag(1n))
    wOk.writeBytes(encodeVlqZigZag(1n))
    wOk.writeU8(1)
    wOk.writeBytes(new Uint8Array(32).fill(0xab))
    wOk.writeU8(0)
    const body = wOk.toBytes()
    const parsed = parseGetNipopowProof(body)
    body.fill(0x00)
    expect(parsed.headerId).toEqual(new Uint8Array(32).fill(0xab))

    const wBuf = new ByteWriter()
    wBuf.writeBytes(encodeVlqZigZag(1n))
    wBuf.writeBytes(encodeVlqZigZag(1n))
    wBuf.writeU8(1)
    wBuf.writeBytes(new Uint8Array(32).fill(0xcd))
    wBuf.writeU8(0)
    const nodeBuf = Buffer.from(wBuf.toBytes())
    const parsedBuf = parseGetNipopowProof(nodeBuf)
    nodeBuf.fill(0x00)
    expect(parsedBuf.headerId).toEqual(new Uint8Array(32).fill(0xcd))
  })

  it('NIP-06: code 90 and code 91 envelopes reject future_pad_length > 65535 as oversized', () => {
    // Code 90 with padLen = 65536
    const w90 = new ByteWriter()
    w90.writeBytes(encodeVlqZigZag(1n))
    w90.writeBytes(encodeVlqZigZag(1n))
    w90.writeU8(0)
    w90.writeBytes(encodeVlqU(65536n))
    let err90: unknown
    try {
      parseGetNipopowProof(w90.toBytes())
    } catch (e) {
      err90 = e
    }
    expect(err90).toBeInstanceOf(EnvelopeParseError)
    expect((err90 as EnvelopeParseError).code).toBe('oversized')

    // Code 91 with padLen = 65536 AND 65536 actual padding bytes present
    const w91 = new ByteWriter()
    w91.writeBytes(encodeVlqU(2n))
    w91.writeBytes(new Uint8Array([0x01, 0x02]))
    w91.writeBytes(encodeVlqU(65536n))
    w91.writeBytes(new Uint8Array(65536))
    let err91: unknown
    try {
      parseNipopowProofEnvelope(w91.toBytes())
    } catch (e) {
      err91 = e
    }
    expect(err91).toBeInstanceOf(EnvelopeParseError)
    expect((err91 as EnvelopeParseError).code).toBe('oversized')
  })
})

describe('NIP-07, NIP-08, NIP-09: BatchMerkleProof bounds/ordering & packInterlinks JVM parity', () => {
  it('NIP-07: parseBatchMerkleProof rejects leaf index > 0x7fffffff as invalid-index', () => {
    // indices_len=1, proofs_len=0, index=0x80000000, hash=32 zero bytes
    const bytes = new Uint8Array(8 + 36)
    bytes[3] = 1 // indices_len = 1
    bytes[8] = 0x80 // index = 0x80000000 (> i32 max)
    let caught: unknown
    try {
      parseBatchMerkleProof(new ByteReader(bytes))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ProofParseError)
    expect((caught as ProofParseError).code).toBe('invalid-index')
  })

  it('NIP-08: packInterlinks matches JVM count/drop semantics and guards count > 255', () => {
    const a = makeId(1)
    const b = makeId(2)
    // Non-contiguous [A, B, A]: JVM counts total occurrences of headLink (2), emits (pos=0, qty=2, A),
    // drops 2 -> remaining starts at pos=2 (A), counts 2, emits (pos=2, qty=2, A), drops 2 -> done.
    const packed = packInterlinks([a, b, a])
    expect(packed).toHaveLength(2)
    expect(packed[0]!.key).toEqual(new Uint8Array([0x01, 0]))
    expect(packed[0]!.value[0]).toBe(2)
    expect(packed[0]!.value.slice(1)).toEqual(a)
    expect(packed[1]!.key).toEqual(new Uint8Array([0x01, 2]))
    expect(packed[1]!.value[0]).toBe(2)
    expect(packed[1]!.value.slice(1)).toEqual(a)

    // 256 identical IDs overflows 1-byte count -> throws in packInterlinks, returns false in checkInterlinksProof
    const repeated256 = Array.from({ length: 256 }, () => a)
    expect(() => packInterlinks(repeated256)).toThrow(/duplicate count 256 > 255/)

    const ph = makePoPowHeader(makeId(2), makeId(1), 2)
    ph.interlinks = repeated256
    expect(checkInterlinksProof(ph)).toBe(false)
  })

  it('NIP-09: verifyBatchMerkleProof rejects negative/non-integer indices and unsorted indices', () => {
    const kvs: ExtensionKV[] = [
      { key: new Uint8Array([0x01, 0x00]), value: new Uint8Array(33).fill(1) },
      { key: new Uint8Array([0x01, 0x01]), value: new Uint8Array(33).fill(2) },
      { key: new Uint8Array([0x01, 0x02]), value: new Uint8Array(33).fill(3) },
      { key: new Uint8Array([0x01, 0x03]), value: new Uint8Array(33).fill(4) },
    ]
    const tree = new MerkleTree(kvs.map(hashExtensionLeaf))
    const root = tree.rootHash()

    // Negative / NaN / float index returns false (never throws TypeError)
    for (const badIdx of [-1, -100, NaN, 1.5]) {
      expect(
        verifyBatchMerkleProof(
          { indices: [{ index: badIdx, hash: hashExtensionLeaf(kvs[0]!) }], proofs: [] },
          kvs,
          root,
        ),
      ).toBe(false)
    }

    // Valid sorted proof for [0, 2] passes, but swapping indices to [2, 0] must fail (JVM parity)
    const validProof = tree.proofByIndices([0, 2])!
    expect(verifyBatchMerkleProof(validProof, kvs, root)).toBe(true)

    const unsortedProof: BatchMerkleProof = {
      indices: [validProof.indices[1]!, validProof.indices[0]!],
      proofs: validProof.proofs,
    }
    expect(verifyBatchMerkleProof(unsortedProof, kvs, root)).toBe(false)
  })
})
