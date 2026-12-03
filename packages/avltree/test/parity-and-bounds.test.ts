import { describe, expect, it } from 'vitest'
import {
  AvlVerifyError,
  BatchAVLProver,
  BatchAVLVerifier,
  verifyAvlBatch,
  verifyAvlBatchPartial,
} from '../src/index.js'
import { label, newInternal, newLeaf } from '../src/node.js'
import { parseProofPackedTree } from '../src/proof-decode.js'
import { doubleLeftRotate, doubleRightRotate } from '../src/rotation.js'
import type { Balance } from '../src/node.js'
import type { AvlTreeConfig } from '../src/types.js'
import type { Operation } from '../src/operation.js'

const KEY_LEN = 4

function k(b: number): Uint8Array {
  const out = new Uint8Array(KEY_LEN)
  out[KEY_LEN - 1] = b
  return out
}

function u64BE(v: bigint): Uint8Array {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigInt64(0, v, false)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function encodeLeaf(
  key: Uint8Array | null,
  nextLeafKey: Uint8Array,
  value: Uint8Array,
  fixedLen: boolean,
): Uint8Array {
  // When key is null, omit key bytes (proof leaf-chaining optimization: previousLeaf.nextLeafKey).
  const keyPart = key === null ? new Uint8Array(0) : key
  if (fixedLen) {
    return concatBytes(new Uint8Array([0x02]), keyPart, nextLeafKey, value)
  }
  const len = new Uint8Array(4)
  new DataView(len.buffer).setUint32(0, value.length, false)
  return concatBytes(new Uint8Array([0x02]), keyPart, nextLeafKey, len, value)
}

function makeDigest(rootHash: Uint8Array, heightByte: number): Uint8Array {
  const d = new Uint8Array(33)
  d.set(rootHash, 0)
  d[32] = heightByte & 0xff
  return d
}

const insertOp = (key: Uint8Array, value: Uint8Array): Operation => ({ tag: 'Insert', key, value })
const removeOp = (key: Uint8Array): Operation => ({ tag: 'Remove', key })
const updateLongByOp = (key: Uint8Array, delta: bigint): Operation => ({
  tag: 'UpdateLongBy',
  key,
  delta,
})

describe('AVL-01: tree height range enforcement & deferred digest encoding', () => {
  const negInf = new Uint8Array(KEY_LEN).fill(0x00)
  const posInf = new Uint8Array(KEY_LEN).fill(0xff)
  const key1 = k(0x10)
  const key2 = k(0x20)
  const emptyVal = new Uint8Array(0)

  it('rejects height dropping below 0 instead of clamping to 0', () => {
    // 2-leaf internal tree whose root hash is paired with initial height byte 0.
    // Removing key1 collapses the root internal node to a single leaf, decrementing height 0 -> -1.
    const leftLeaf = newLeaf(negInf, emptyVal, key1)
    const rightLeaf = newLeaf(key1, emptyVal, posInf)
    const root = newInternal(leftLeaf, rightLeaf, 0, key1)
    const initialDigest = makeDigest(label(root), 0)

    // Packed post-order proof: leftLeaf, rightLeaf (chained key), INTERNAL(balance=0), END(0x04),
    // followed by direction bit for Remove(key1): bit 0 = 0 means go RIGHT.
    const proof = concatBytes(
      encodeLeaf(negInf, key1, emptyVal, false),
      encodeLeaf(null, posInf, emptyVal, false),
      new Uint8Array([0x00, 0x04, 0x00]),
    )
    const config: AvlTreeConfig = { keyLength: KEY_LEN, valueLengthOpt: null }

    expect(() => verifyAvlBatch(initialDigest, proof, config, [removeOp(key1)])).toThrow(RangeError)

    const v = new BatchAVLVerifier(initialDigest, proof, config)
    const r = v.performOneOperation(removeOp(key1))
    expect(r.success).toBe(true)
    expect(() => v.digest()).toThrow(RangeError)
  })

  it('allows transient height < 0 during a batch when a later op recovers height >= 0', () => {
    const leftLeaf = newLeaf(negInf, emptyVal, key1)
    const rightLeaf = newLeaf(key1, emptyVal, posInf)
    const root = newInternal(leftLeaf, rightLeaf, 0, key1)
    const initialDigest = makeDigest(label(root), 0)

    // Op 1: Remove(key1) takes direction bit 0 (right), collapses root -> single leaf (height -1).
    // Op 2: Insert(key2, emptyVal) hits the single leaf directly (no directions needed),
    //       splits back into an internal node (height 0).
    const proof = concatBytes(
      encodeLeaf(negInf, key1, emptyVal, false),
      encodeLeaf(null, posInf, emptyVal, false),
      new Uint8Array([0x00, 0x04, 0x00]),
    )
    const config: AvlTreeConfig = { keyLength: KEY_LEN, valueLengthOpt: null }
    const ops: Operation[] = [removeOp(key1), insertOp(key2, emptyVal)]

    const res = verifyAvlBatch(initialDigest, proof, config, ops)
    expect(res).not.toBeNull()
    expect(res!.newDigest[32]).toBe(0)

    const partial = verifyAvlBatchPartial(initialDigest, proof, config, ops)
    expect(partial).not.toBeNull()
    expect(partial!.opsCompleted).toBe(2)
    expect(partial!.newDigest[32]).toBe(0)
  })

  it('rejects height overflowing 255 -> 256, and allows transient 256 -> 255 recovery', () => {
    // Single-leaf tree with initial height byte 255.
    const leaf = newLeaf(negInf, emptyVal, posInf)
    const initialDigest = makeDigest(label(leaf), 255)
    const proofOne = concatBytes(encodeLeaf(negInf, posInf, emptyVal, false), new Uint8Array([0x04]))
    const config: AvlTreeConfig = { keyLength: KEY_LEN, valueLengthOpt: null }

    // Insert(key1) splits single leaf -> height 256 -> digest() throws RangeError.
    expect(() => verifyAvlBatch(initialDigest, proofOne, config, [insertOp(key1, emptyVal)])).toThrow(
      RangeError,
    )

    // Op 1: Insert(key1) -> height 256; Op 2: Remove(key1) takes direction bit 0 (right) -> height 255.
    const proofTwo = concatBytes(
      encodeLeaf(negInf, posInf, emptyVal, false),
      new Uint8Array([0x04, 0x00]),
    )
    const res = verifyAvlBatch(initialDigest, proofTwo, config, [
      insertOp(key1, emptyVal),
      removeOp(key1),
    ])
    expect(res).not.toBeNull()
    expect(res!.newDigest[32]).toBe(255)
  })
})

describe('AVL-02: signed i8 proof balance bytes and strict double-rotation checks', () => {
  const negInf = new Uint8Array(KEY_LEN).fill(0x00)
  const posInf = new Uint8Array(KEY_LEN).fill(0xff)
  const key1 = k(0x10)
  const emptyVal = new Uint8Array(0)

  it('parseProofPackedTree accepts arbitrary signed i8 balance bytes outside {2, 3, 4}', () => {
    for (const rawByte of [0x05, 0x7f, 0x80, 0xfe]) {
      const signedBal = ((rawByte << 24) >> 24) as Balance
      const left = newLeaf(negInf, emptyVal, key1)
      const right = newLeaf(key1, emptyVal, posInf)
      const root = newInternal(left, right, signedBal, key1)
      const initialDigest = makeDigest(label(root), 1)
      const proof = concatBytes(
        encodeLeaf(negInf, key1, emptyVal, false),
        encodeLeaf(null, posInf, emptyVal, false),
        new Uint8Array([rawByte, 0x04]),
      )
      const parsed = parseProofPackedTree(
        proof,
        { keyLength: KEY_LEN, valueLengthOpt: null },
        initialDigest,
      )
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.root.kind).toBe('internal')
        if (parsed.root.kind === 'internal') {
          expect(parsed.root.balance).toBe(signedBal)
        }
      }
    }
  })

  it('doubleLeftRotate / doubleRightRotate throw RangeError on promoted child balance outside {-1, 0, 1}', () => {
    const l = newLeaf(negInf, emptyVal, posInf)
    const badPromoted = newInternal(l, l, 5 as Balance, key1)
    const rightChild = newInternal(badPromoted, l, -1, key1)
    const parentL = newInternal(l, rightChild, 1, key1)
    expect(() => doubleLeftRotate(parentL)).toThrow(RangeError)

    const leftChild = newInternal(l, badPromoted, 1, key1)
    const parentR = newInternal(leftChild, l, -1, key1)
    expect(() => doubleRightRotate(parentR)).toThrow(RangeError)
  })
})

describe('AVL-03 & AVL-04: UpdateLongBy fixed valueLengthOpt enforcement and >8-byte oldValue parity', () => {
  it('AVL-03: rejects UpdateLongBy insert and update when fixed valueLengthOpt !== 8', () => {
    for (const valueLengthOpt of [0, 4, 16]) {
      const config: AvlTreeConfig = { keyLength: KEY_LEN, valueLengthOpt }
      const prover = new BatchAVLProver(KEY_LEN, valueLengthOpt)
      const startDigest = prover.digest()

      // Absent key + positive delta would insert an 8-byte value, violating fixed valueLengthOpt !== 8
      const insProver = prover.performOneOperation(updateLongByOp(k(1), 10n))
      expect(insProver.success).toBe(false)

      // Insert a valid fixed-length value, then attempt UpdateLongBy on the existing key
      const seedVal = new Uint8Array(valueLengthOpt)
      const seedRes = prover.performOneOperation(insertOp(k(2), seedVal))
      expect(seedRes.success).toBe(true)
      prover.generateProof()
      const digestAfterSeed = prover.digest()

      // Prover rejects UpdateLongBy on existing key when valueLengthOpt !== 8
      const updProver = prover.performOneOperation(updateLongByOp(k(2), 5n))
      expect(updProver.success).toBe(false)

      // Verifier rejects UpdateLongBy on absent key (proof exposing empty-tree root)
      const proverEmpty = new BatchAVLProver(KEY_LEN, valueLengthOpt)
      proverEmpty.performOneOperation(insertOp(k(1), new Uint8Array(valueLengthOpt)))
      const proofEmpty = proverEmpty.generateProof()
      expect(verifyAvlBatch(startDigest, proofEmpty, config, [updateLongByOp(k(1), 10n)])).toBeNull()

      // Verifier rejects UpdateLongBy on existing key when valueLengthOpt !== 8
      const prover2 = new BatchAVLProver(KEY_LEN, valueLengthOpt)
      prover2.performOneOperation(insertOp(k(2), seedVal))
      prover2.generateProof()
      prover2.performOneOperation(removeOp(k(2)))
      const proofTouchingK2 = prover2.generateProof()
      expect(
        verifyAvlBatch(digestAfterSeed, proofTouchingK2, config, [updateLongByOp(k(2), 5n)]),
      ).toBeNull()
    }
  })

  it('AVL-04: UpdateLongBy reads first 8 BE bytes when oldValue.length > 8 (variable valueLengthOpt)', () => {
    const config: AvlTreeConfig = { keyLength: KEY_LEN, valueLengthOpt: null }
    const prover = new BatchAVLProver(KEY_LEN, null)
    const val12 = concatBytes(u64BE(100n), new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
    expect(prover.performOneOperation(insertOp(k(1), val12)).success).toBe(true)
    prover.generateProof()
    const digestBefore = prover.digest()

    const upd = prover.performOneOperation(updateLongByOp(k(1), 23n))
    expect(upd.success).toBe(true)
    const proof = prover.generateProof()
    const digestAfter = prover.digest()

    const verified = verifyAvlBatch(digestBefore, proof, config, [updateLongByOp(k(1), 23n)])
    expect(verified).not.toBeNull()
    expect(verified!.newDigest).toEqual(digestAfter)
  })
})

describe('AVL-05: validateConfig & BatchAVLProver constructor integer/range checks', () => {
  const dummyDigest = new Uint8Array(33)
  const dummyProof = new Uint8Array([0x04])

  it('rejects non-integer, NaN, Infinity, negative, zero, and > i32 max keyLength', () => {
    for (const badKeyLen of [NaN, Infinity, -Infinity, 1.5, 0, -1, 0x80000000]) {
      const cfg: AvlTreeConfig = { keyLength: badKeyLen, valueLengthOpt: null }
      expect(() => new BatchAVLProver(badKeyLen, null)).toThrow(AvlVerifyError)
      expect(() => new BatchAVLVerifier(dummyDigest, dummyProof, cfg)).toThrow(AvlVerifyError)
      expect(() => verifyAvlBatch(dummyDigest, dummyProof, cfg, [])).toThrow(AvlVerifyError)
      expect(() => verifyAvlBatchPartial(dummyDigest, dummyProof, cfg, [])).toThrow(AvlVerifyError)
    }
  })

  it('rejects non-integer, NaN, Infinity, negative, and > i32 max valueLengthOpt', () => {
    for (const badValLen of [NaN, Infinity, -Infinity, 2.5, -1, 0x80000000]) {
      const cfg: AvlTreeConfig = { keyLength: 4, valueLengthOpt: badValLen }
      expect(() => new BatchAVLProver(4, badValLen)).toThrow(AvlVerifyError)
      expect(() => new BatchAVLVerifier(dummyDigest, dummyProof, cfg)).toThrow(AvlVerifyError)
      expect(() => verifyAvlBatch(dummyDigest, dummyProof, cfg, [])).toThrow(AvlVerifyError)
      expect(() => verifyAvlBatchPartial(dummyDigest, dummyProof, cfg, [])).toThrow(AvlVerifyError)
    }
  })
})
