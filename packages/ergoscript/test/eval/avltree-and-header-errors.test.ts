import { describe, expect, it } from 'vitest'
import { blake2b } from '@noble/hashes/blake2.js'
import { makeContext, EvalError } from '../../src/eval/eval-context'
import { evalSAvlTreeInsert, evalSAvlTreeRemove } from '../../src/eval/savltree'
import { evalSHeaderCheckPow } from '../../src/eval/sheader'
import { byteColl, fromArray } from '../../src/eval/_coll'
import type { Header } from '@ergots/scorex'
import type { SValue } from '../../src/mir/types'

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

function leafLabel(key: Uint8Array, value: Uint8Array, nextLeafKey: Uint8Array): Uint8Array {
  return blake2b(concatBytes(new Uint8Array([0x00]), key, value, nextLeafKey), { dkLen: 32 })
}

function internalLabel(balance: number, left: Uint8Array, right: Uint8Array): Uint8Array {
  return blake2b(concatBytes(new Uint8Array([0x01, balance & 0xff]), left, right), { dkLen: 32 })
}

describe('AVL-01 in ergoscript: out-of-range tree height aborts script with EvalError', () => {
  const KEY_LEN = 4
  const negInf = new Uint8Array(KEY_LEN).fill(0x00)
  const posInf = new Uint8Array(KEY_LEN).fill(0xff)
  const key1 = new Uint8Array([0, 0, 0, 0x10])

  it('SAvlTree.remove throws EvalError when final height drops below 0', () => {
    const leftHash = leafLabel(negInf, new Uint8Array(0), key1)
    const rightHash = leafLabel(key1, new Uint8Array(0), posInf)
    const rootHash = internalLabel(0, leftHash, rightHash)
    const digest = concatBytes(rootHash, new Uint8Array([0])) // height byte = 0

    // Proof: leftLeaf, rightLeaf (chained key), INTERNAL(0), END(4), direction bit 0 (right)
    const proof = concatBytes(
      new Uint8Array([0x02]),
      negInf,
      key1,
      new Uint8Array(4),
      new Uint8Array([0x02]),
      posInf,
      new Uint8Array(4),
      new Uint8Array([0x00, 0x04, 0x00]),
    )

    const treeVal: SValue = {
      kind: 'AvlTree',
      value: { digest, treeFlags: 0x07, keyLength: KEY_LEN, valueLengthOpt: null },
    }
    const keysArg = fromArray({ tag: 'SColl', elem: { tag: 'SByte' } }, [byteColl(key1, true)], false)
    const proofArg = byteColl(proof, true)

    const ctx = makeContext({ treeVersion: 3 })
    let caught: unknown
    try {
      evalSAvlTreeRemove(ctx, treeVal, [keysArg, proofArg])
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EvalError)
    expect((caught as EvalError).code).toBe('avl-tree-proof-failed')
  })

  it('SAvlTree.insert throws EvalError when final height overflows 255 -> 256', () => {
    const rootHash = leafLabel(negInf, new Uint8Array(0), posInf)
    const digest = concatBytes(rootHash, new Uint8Array([255])) // height byte = 255

    const proof = concatBytes(
      new Uint8Array([0x02]),
      negInf,
      posInf,
      new Uint8Array(4),
      new Uint8Array([0x04]),
    )

    const treeVal: SValue = {
      kind: 'AvlTree',
      value: { digest, treeFlags: 0x07, keyLength: KEY_LEN, valueLengthOpt: null },
    }
    const pairType = {
      tag: 'STuple' as const,
      items: [
        { tag: 'SColl' as const, elem: { tag: 'SByte' as const } },
        { tag: 'SColl' as const, elem: { tag: 'SByte' as const } },
      ],
    }
    const entriesArg = fromArray(
      pairType,
      [{ kind: 'Tuple', items: [byteColl(key1, true), byteColl(new Uint8Array(0), true)] }],
      false,
    )
    const proofArg = byteColl(proof, true)

    const ctx = makeContext({ treeVersion: 3 })
    let caught: unknown
    try {
      evalSAvlTreeInsert(ctx, treeVal, [entriesArg, proofArg])
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EvalError)
    expect((caught as EvalError).code).toBe('avl-tree-proof-failed')
  })

  it('SAvlTree.insert returns None (no abort) when op 0 overflows 255 -> 256 and op 1 fails (v3+)', () => {
    const rootHash = leafLabel(negInf, new Uint8Array(0), posInf)
    const digest = concatBytes(rootHash, new Uint8Array([255])) // height byte = 255

    const proof = concatBytes(
      new Uint8Array([0x02]),
      negInf,
      posInf,
      new Uint8Array(4),
      new Uint8Array([0x04]),
    )

    const treeVal: SValue = {
      kind: 'AvlTree',
      value: { digest, treeFlags: 0x07, keyLength: KEY_LEN, valueLengthOpt: null },
    }
    const pairType = {
      tag: 'STuple' as const,
      items: [
        { tag: 'SColl' as const, elem: { tag: 'SByte' as const } },
        { tag: 'SColl' as const, elem: { tag: 'SByte' as const } },
      ],
    }
    // Op 0 inserts key1 (height 255 -> 256); Op 1 tries to insert duplicate key1 (fails -> verifier poisoned)
    const entriesArg = fromArray(
      pairType,
      [
        { kind: 'Tuple', items: [byteColl(key1, true), byteColl(new Uint8Array(0), true)] },
        { kind: 'Tuple', items: [byteColl(key1, true), byteColl(new Uint8Array(0), true)] },
      ],
      false,
    )
    const proofArg = byteColl(proof, true)

    const ctx = makeContext({ treeVersion: 3 })
    const res = evalSAvlTreeInsert(ctx, treeVal, [entriesArg, proofArg])
    expect(res).toEqual({ kind: 'Option', elem: { tag: 'SAvlTree' }, value: null })
  })
})

describe('SCX-01 in ergoscript: SHeader.checkPow aborts with EvalError on zero-decoded nBits', () => {
  it('throws EvalError(arith-overflow) when header.nBits decodes to 0', () => {
    const header: Header = {
      version: 2,
      id: new Uint8Array(32),
      parentId: new Uint8Array(32),
      adProofsRoot: new Uint8Array(32),
      transactionRoot: new Uint8Array(32),
      stateRoot: new Uint8Array(33),
      timestamp: 0n,
      nBits: 0x01000000,
      height: 500_000,
      extensionRoot: new Uint8Array(32),
      autolykosSolution: {
        minerPk: new Uint8Array(33),
        powOnetimePk: null,
        nonce: new Uint8Array(8),
        powDistance: null,
      },
      votes: new Uint8Array(3),
      unparsedBytes: new Uint8Array(0),
    }

    const ctx = makeContext({ treeVersion: 3 })
    let caught: unknown
    try {
      evalSHeaderCheckPow({ kind: 'Header', value: header }, [], ctx)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EvalError)
    expect((caught as EvalError).code).toBe('arith-overflow')
  })
})
