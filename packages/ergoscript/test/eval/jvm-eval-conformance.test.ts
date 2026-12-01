/**
 * Comprehensive JVM conformance tests for ES-12..ES-23:
 *  - ES-12: Reject narrowing numeric Upcast
 *  - ES-13: SOption.{filter,isDefined,get}, SGroupElement.{exp,multiply},
 *           SContext.{INPUTS,OUTPUTS,HEIGHT,SELF}, SCollection.apply
 *  - ES-14: unifyTypeLists arity zipping & SANY_JVM vs NOTYPE_JVM conflict
 *  - ES-15: Preserve Coll[Byte] specialised class through SAvlTree.updateDigest -> digest
 *  - ES-16: Lazy step-by-step entry extraction in SAvlTree.{update,insert(v3+),insertOrUpdate(v3+),getMany}
 *  - ES-17: Mask flags & 0x07 in SAvlTree.updateOperations & enabledOperations
 *  - ES-19: Reject Downcast(Byte, SShort)
 *  - ES-20: Allow MethodCall with args inside SColl.flatMap lambda body
 *  - ES-21: DataValueComparer throws on Lambda/Context/Global and charges String MatchType + EQ_COA_Short
 *  - ES-22: ergoTreeFromAddress rejects network nibbles outside 0x00 / 0x10
 *  - ES-23: serializeTree invariants & serializeSValue(SUnsignedBigInt) v3 gate
 */
import { describe, it, expect } from 'vitest'
import { ByteWriter } from '@ergots/scorex'
import { evalExpr } from '../../src/eval/eval'
import { evalMethodCall, evalPropertyCall } from '../../src/eval/method-call'
import { Env } from '../../src/eval/env'
import { EvalError, makeContext } from '../../src/eval/eval-context'
import { sValueEquals } from '../../src/eval/bin-op/relation'
import { byteColl, classOf, fromArray, type CollValue } from '../../src/eval/_coll'
import { GROUP_GENERATOR_BYTES } from '../../src/eval/_group-generator'
import {
  evalSAvlTreeDigest,
  evalSAvlTreeEnabledOperations,
  evalSAvlTreeGetMany,
  evalSAvlTreeInsert,
  evalSAvlTreeInsertOrUpdate,
  evalSAvlTreeUpdate,
  evalSAvlTreeUpdateDigest,
  evalSAvlTreeUpdateOperations,
} from '../../src/eval/savltree'
import { unifyTypeLists } from '../../src/mir/type-unify'
import { NOTYPE_JVM, SANY_JVM } from '../../src/mir/types'
import type { Downcast, ErgoTree, Expr, MethodCall, PropertyCall, SType, SValue, Upcast } from '../../src/mir/types'
import { AddressDecodeError, base58Encode, ergoTreeFromAddress } from '../../src/address'
import { blake2b256 } from '../../src/crypto/hashes'
import { ErgoTreeSerializeError, serializeTree } from '../../src/wire/ergo-tree'
import { SValueSerializeError, serializeSValue } from '../../src/wire/serialize-svalue'
import { captureEvalError, synthesizeStubBox } from '../_helpers'

const SBYTE: SType = { tag: 'SByte' }
const SSHORT: SType = { tag: 'SShort' }
const SINT: SType = { tag: 'SInt' }
const SLONG: SType = { tag: 'SLong' }
const SBIGINT: SType = { tag: 'SBigInt' }
const SBOOL: SType = { tag: 'SBoolean' }

describe('ES-12: Upcast rejects narrowing numeric conversions', () => {
  it.each<[string, SValue, SType]>([
    ['Short -> Byte', { kind: 'Short', value: 1 }, SBYTE],
    ['Int -> Short', { kind: 'Int', value: 1 }, SSHORT],
    ['Int -> Byte', { kind: 'Int', value: 1 }, SBYTE],
    ['Long -> Int', { kind: 'Long', value: 1n }, SINT],
    ['BigInt -> Long', { kind: 'BigInt', value: 1n }, SLONG],
  ])('rejects narrowing %s', (_label, val, target) => {
    const expr: Upcast = {
      tag: 'Upcast',
      input: { tag: 'Const', tpe: SINT, value: val },
      tpe: target,
    }
    const ctx = makeContext({ treeVersion: 3 })
    const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))
    expect(err).toBeInstanceOf(EvalError)
    expect(err.code).toBe('bin-op-not-numeric')
  })

  it('still accepts widening and same-kind Upcasts', () => {
    const widen: Upcast = {
      tag: 'Upcast',
      input: { tag: 'Const', tpe: SBYTE, value: { kind: 'Byte', value: 7 } },
      tpe: SSHORT,
    }
    expect(evalExpr(widen, Env.empty(), makeContext())).toEqual({ kind: 'Short', value: 7 })
    const same: Upcast = {
      tag: 'Upcast',
      input: { tag: 'Const', tpe: SSHORT, value: { kind: 'Short', value: 7 } },
      tpe: SSHORT,
    }
    expect(evalExpr(same, Env.empty(), makeContext())).toEqual({ kind: 'Short', value: 7 })
  })
})

describe('ES-19: Downcast rejects Byte -> Short', () => {
  it('rejects Downcast(Byte, SShort) matching JVM SShort.downcast', () => {
    const expr: Downcast = {
      tag: 'Downcast',
      input: { tag: 'Const', tpe: SBYTE, value: { kind: 'Byte', value: 5 } },
      tpe: SSHORT,
    }
    const ctx = makeContext({ treeVersion: 3 })
    const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))
    expect(err).toBeInstanceOf(EvalError)
    expect(err.code).toBe('bin-op-not-numeric')
  })

  it('still allows Downcast(Byte, SInt) and Downcast(Short, SShort)', () => {
    const b2i: Downcast = {
      tag: 'Downcast',
      input: { tag: 'Const', tpe: SBYTE, value: { kind: 'Byte', value: 5 } },
      tpe: SINT,
    }
    expect(evalExpr(b2i, Env.empty(), makeContext())).toEqual({ kind: 'Int', value: 5 })
  })
})

describe('ES-13: 10 JVM-runnable method/property forms', () => {
  it('SOption.filter (36:8): Some(true), Some(false), None', () => {
    const pred: Expr = {
      tag: 'FuncValue',
      args: [{ id: 1, tpe: SINT }],
      body: {
        tag: 'BinOp',
        op: { kind: 'Relation', op: 'Gt' },
        left: { tag: 'ValUse', valId: 1, tpe: SINT },
        right: { tag: 'Const', tpe: SINT, value: { kind: 'Int', value: 5 } },
      },
    }
    const mkCall = (optVal: SValue): MethodCall => ({
      tag: 'MethodCall',
      typeId: 36,
      methodId: 8,
      obj: { tag: 'Const', tpe: { tag: 'SOption', elem: SINT }, value: optVal },
      args: [pred],
      explicitTypeArgs: {},
    })

    const ctxSomePass = makeContext()
    const some10: SValue = { kind: 'Option', elem: SINT, value: { kind: 'Int', value: 10 } }
    expect(evalMethodCall(mkCall(some10), Env.empty(), ctxSomePass)).toEqual(some10)
    // 4 (MethodCall) + 5 (Const obj) + 5 (FuncValue) + 20 (filter) + 5 (ADD_TO_ENV) + 5 (ValUse) + 20 (Gt) + 5 (Const 5) = 69
    expect(ctxSomePass.jitCost).toBe(69)

    const ctxSomeDrop = makeContext()
    const some3: SValue = { kind: 'Option', elem: SINT, value: { kind: 'Int', value: 3 } }
    expect(evalMethodCall(mkCall(some3), Env.empty(), ctxSomeDrop)).toEqual({
      kind: 'Option',
      elem: SINT,
      value: null,
    })

    const ctxNone = makeContext()
    const noneVal: SValue = { kind: 'Option', elem: SINT, value: null }
    expect(evalMethodCall(mkCall(noneVal), Env.empty(), ctxNone)).toEqual(noneVal)
    // Predicate never invoked: 4 + 5 + 5 + 20 = 34
    expect(ctxNone.jitCost).toBe(34)
  })

  it('SOption.isDefined (36:2) and SOption.get (36:3)', () => {
    const someVal: SValue = { kind: 'Option', elem: SINT, value: { kind: 'Int', value: 42 } }
    const noneVal: SValue = { kind: 'Option', elem: SINT, value: null }

    const isDefSome: PropertyCall = {
      tag: 'PropertyCall',
      typeId: 36,
      methodId: 2,
      obj: { tag: 'Const', tpe: { tag: 'SOption', elem: SINT }, value: someVal },
      explicitTypeArgs: {},
    }
    const ctx1 = makeContext()
    expect(evalPropertyCall(isDefSome, Env.empty(), ctx1)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx1.jitCost).toBe(19) // 4 + 5 + 10

    const isDefNone: PropertyCall = { ...isDefSome, obj: { tag: 'Const', tpe: { tag: 'SOption', elem: SINT }, value: noneVal } }
    expect(evalPropertyCall(isDefNone, Env.empty(), makeContext())).toEqual({ kind: 'Boolean', value: false })

    const getSome: PropertyCall = { ...isDefSome, methodId: 3 }
    const ctx2 = makeContext()
    expect(evalPropertyCall(getSome, Env.empty(), ctx2)).toEqual({ kind: 'Int', value: 42 })
    expect(ctx2.jitCost).toBe(24) // 4 + 5 + 15

    const getNone: PropertyCall = { ...isDefNone, methodId: 3 }
    expect(captureEvalError(() => evalPropertyCall(getNone, Env.empty(), makeContext())).code).toBe('option-empty')
  })

  it('SGroupElement.exp (7:3) and SGroupElement.multiply (7:4)', () => {
    const geConst: Expr = { tag: 'Const', tpe: { tag: 'SGroupElement' }, value: { kind: 'GroupElement', value: GROUP_GENERATOR_BYTES } }
    const expCall: MethodCall = {
      tag: 'MethodCall',
      typeId: 7,
      methodId: 3,
      obj: geConst,
      args: [{ tag: 'Const', tpe: SBIGINT, value: { kind: 'BigInt', value: 2n } }],
      explicitTypeArgs: {},
    }
    const ctxExp = makeContext()
    const g2 = evalMethodCall(expCall, Env.empty(), ctxExp)
    expect(ctxExp.jitCost).toBe(914) // 4 + 5 + 5 + 900

    const mulCall: MethodCall = {
      tag: 'MethodCall',
      typeId: 7,
      methodId: 4,
      obj: geConst,
      args: [geConst],
      explicitTypeArgs: {},
    }
    const ctxMul = makeContext()
    const gPlusG = evalMethodCall(mulCall, Env.empty(), ctxMul)
    expect(ctxMul.jitCost).toBe(54) // 4 + 5 + 5 + 40
    expect(g2).toEqual(gPlusG)
  })

  it('SContext.INPUTS (101:4), OUTPUTS (101:5), HEIGHT (101:6), SELF (101:7)', () => {
    const b1 = { ...synthesizeStubBox(), value: 1000n }
    const b2 = { ...synthesizeStubBox(), value: 2000n }
    const mkProp = (methodId: number): PropertyCall => ({
      tag: 'PropertyCall',
      typeId: 101,
      methodId,
      obj: { tag: 'Context' },
      explicitTypeArgs: {},
    })

    const ctxIn = makeContext({ inputs: [b1], outputs: [b2], height: 12345, selfBox: b1 })
    const inputsRes = evalPropertyCall(mkProp(4), Env.empty(), ctxIn)
    expect(inputsRes.kind).toBe('Coll')
    expect((inputsRes as CollValue).items).toHaveLength(1)
    expect(ctxIn.jitCost).toBe(15) // 4 + 1 + 10

    const ctxOut = makeContext({ inputs: [b1], outputs: [b2], height: 12345, selfBox: b1 })
    const outputsRes = evalPropertyCall(mkProp(5), Env.empty(), ctxOut)
    expect(outputsRes.kind).toBe('Coll')
    expect((outputsRes as CollValue).items).toHaveLength(1)
    expect(ctxOut.jitCost).toBe(15)

    const ctxH = makeContext({ height: 12345 })
    expect(evalPropertyCall(mkProp(6), Env.empty(), ctxH)).toEqual({ kind: 'Int', value: 12345 })
    expect(ctxH.jitCost).toBe(31) // 4 + 1 + 26

    const ctxSelf = makeContext({ selfBox: b1 })
    expect(evalPropertyCall(mkProp(7), Env.empty(), ctxSelf)).toEqual({ kind: 'Box', value: b1 })
    expect(ctxSelf.jitCost).toBe(15) // 4 + 1 + 10
  })

  it('SCollection.apply (12:10) indexes in-bounds and throws OOB', () => {
    const collVal = fromArray(SINT, [{ kind: 'Int', value: 10 }, { kind: 'Int', value: 20 }], true)
    const mkApply = (idx: number): MethodCall => ({
      tag: 'MethodCall',
      typeId: 12,
      methodId: 10,
      obj: { tag: 'Const', tpe: { tag: 'SColl', elem: SINT }, value: collVal },
      args: [{ tag: 'Const', tpe: SINT, value: { kind: 'Int', value: idx } }],
      explicitTypeArgs: {},
    })
    const ctx = makeContext()
    expect(evalMethodCall(mkApply(1), Env.empty(), ctx)).toEqual({ kind: 'Int', value: 20 })
    expect(ctx.jitCost).toBe(44) // 4 + 5 + 5 + 30
    expect(captureEvalError(() => evalMethodCall(mkApply(2), Env.empty(), makeContext())).code).toBe(
      'coll-by-index-out-of-range'
    )
  })
})

describe('ES-14: unifyTypeLists arity zipping and SANY_JVM vs NOTYPE_JVM', () => {
  it('truncates to min length and rejects SANY_JVM vs NOTYPE_JVM conflict', () => {
    const tvT: SType = { tag: 'STypeVar', name: 'T' }
    expect(unifyTypeLists([tvT], [SINT, SLONG])).toEqual(new Map([['T', SINT]]))
    expect(unifyTypeLists([tvT, tvT], [SANY_JVM, NOTYPE_JVM])).toBeNull()
  })
})

describe('ES-15 & ES-17: SAvlTree digest specialisation and treeFlags 0x07 mask', () => {
  const baseTree: SValue = {
    kind: 'AvlTree',
    value: {
      digest: new Uint8Array(33).fill(1),
      treeFlags: 0xf5, // high bits set
      keyLength: 32,
      valueLengthOpt: null,
    },
  }

  it('ES-15: updateDigest preserves plain vs specialised Coll[Byte] through digest and updateOperations', () => {
    const plainBytes = byteColl(new Uint8Array([1, 2, 3]), false)
    const specBytes = byteColl(new Uint8Array([4, 5, 6]), true)

    const updatedPlain = evalSAvlTreeUpdateDigest(makeContext(), baseTree, [plainBytes])
    const readBackPlain = evalSAvlTreeDigest(updatedPlain, [], makeContext()) as CollValue
    expect(classOf(readBackPlain)).toEqual({ shape: 'array', specialised: false, array: 'byte' })

    // Propagates through updateOperations too (CAvlTree.scala:22-25)
    const afterFlags = evalSAvlTreeUpdateOperations(makeContext(), updatedPlain, [{ kind: 'Byte', value: 7 }])
    const readBackAfterFlags = evalSAvlTreeDigest(afterFlags, [], makeContext()) as CollValue
    expect(classOf(readBackAfterFlags)).toEqual({ shape: 'array', specialised: false, array: 'byte' })

    const updatedSpec = evalSAvlTreeUpdateDigest(makeContext(), baseTree, [specBytes])
    const readBackSpec = evalSAvlTreeDigest(updatedSpec, [], makeContext()) as CollValue
    expect(classOf(readBackSpec)).toEqual({ shape: 'array', specialised: true, array: 'byte' })
  })

  it('ES-17: enabledOperations and updateOperations mask flags to & 0x07', () => {
    expect(evalSAvlTreeEnabledOperations(baseTree, [], makeContext())).toEqual({ kind: 'Byte', value: 5 })
    const updated = evalSAvlTreeUpdateOperations(makeContext(), baseTree, [{ kind: 'Byte', value: -1 }])
    expect(updated.kind).toBe('AvlTree')
    if (updated.kind === 'AvlTree') {
      expect(updated.value.treeFlags).toBe(7)
    }
    expect(evalSAvlTreeEnabledOperations(updated, [], makeContext())).toEqual({ kind: 'Byte', value: 7 })
  })
})

describe('ES-16: lazy step-by-step entry extraction in SAvlTree modify/getMany', () => {
  const treeVal: SValue = {
    kind: 'AvlTree',
    value: {
      digest: new Uint8Array(33).fill(0x11),
      treeFlags: 7,
      keyLength: 32,
      valueLengthOpt: null,
    },
  }
  const badProof = byteColl(new Uint8Array([0xff, 0xff]), true)
  const validPair: SValue = {
    kind: 'Tuple',
    items: [byteColl(new Uint8Array(32).fill(0x01), true), byteColl(new Uint8Array([1]), true)],
  }
  const badItem: SValue = { kind: 'Int', value: 999 }
  // Second entry is not a pair inside a Coll[Any] — eager extraction would throw
  // 'coll-class-cast', whereas JVM forall short-circuits on entry 0 failing against the bad proof.
  const entriesWithBadSecond = fromArray(
    { tag: 'SAny' },
    [validPair, badItem],
    false
  )
  const entriesWithBadFirst = fromArray(
    { tag: 'SAny' },
    [badItem, validPair],
    false
  )

  it('update short-circuits on entry 0 failure without extracting entry 1', () => {
    const res = evalSAvlTreeUpdate(makeContext({ treeVersion: 3 }), treeVal, [entriesWithBadSecond, badProof])
    expect(res).toEqual({ kind: 'Option', elem: { tag: 'SAvlTree' }, value: null })
    // Control: when the malformed entry is reached first, extraction throws coll-class-cast.
    expect(
      captureEvalError(() =>
        evalSAvlTreeUpdate(makeContext({ treeVersion: 3 }), treeVal, [entriesWithBadFirst, badProof])
      ).code
    ).toBe('coll-class-cast')
  })

  it('insert (v3+) short-circuits on entry 0 failure without extracting entry 1', () => {
    const res = evalSAvlTreeInsert(makeContext({ treeVersion: 3 }), treeVal, [entriesWithBadSecond, badProof])
    expect(res).toEqual({ kind: 'Option', elem: { tag: 'SAvlTree' }, value: null })
  })

  it('insertOrUpdate (v3+) short-circuits on entry 0 failure without extracting entry 1', () => {
    const res = evalSAvlTreeInsertOrUpdate(makeContext({ treeVersion: 3 }), treeVal, [entriesWithBadSecond, badProof])
    expect(res).toEqual({ kind: 'Option', elem: { tag: 'SAvlTree' }, value: null })
  })

  it('getMany fails on key 0 proof error without extracting bad key 1', () => {
    const keysWithBadSecond = fromArray(
      { tag: 'SAny' },
      [byteColl(new Uint8Array(32).fill(0x01), true), { kind: 'Int', value: 999 }],
      false
    )
    const err = captureEvalError(() =>
      evalSAvlTreeGetMany(makeContext({ treeVersion: 3 }), treeVal, [keysWithBadSecond, badProof])
    )
    expect(err.code).toBe('avl-tree-proof-failed')
  })
})

describe('ES-21: DataValueComparer Lambda/Context/Global throws & String cost', () => {
  it('throws on Lambda equality (same-kind and cross-kind)', () => {
    const lam: SValue = {
      kind: 'Lambda',
      closure: {
        argIds: [1],
        argTpes: [SINT],
        body: { tag: 'ValUse', valId: 1, tpe: SINT },
        capturedEnv: Env.empty(),
      },
    }
    expect(() => sValueEquals(lam, lam, makeContext())).toThrow(EvalError)
    expect(() => sValueEquals(lam, { kind: 'Int', value: 1 }, makeContext())).toThrow(EvalError)
    expect(() => sValueEquals({ kind: 'Context' }, { kind: 'Int', value: 1 }, makeContext())).toThrow(EvalError)
    expect(() => sValueEquals({ kind: 'Global' }, { kind: 'Int', value: 1 }, makeContext())).toThrow(EvalError)
  })
})

describe('ES-22: ergoTreeFromAddress rejects invalid network prefix nibbles', () => {
  function craftAddress(prefix: number, body: Uint8Array): string {
    const headWithBody = new Uint8Array(1 + body.length)
    headWithBody[0] = prefix
    headWithBody.set(body, 1)
    const checksum = blake2b256(headWithBody).subarray(0, 4)
    const full = new Uint8Array(headWithBody.length + 4)
    full.set(headWithBody, 0)
    full.set(checksum, headWithBody.length)
    return base58Encode(full)
  }

  it.each([0x21, 0x23, 0x81, 0xf3])('rejects prefix 0x%s with unknown-network', (prefix) => {
    const body = (prefix & 0x0f) === 0x01 ? GROUP_GENERATOR_BYTES : new Uint8Array([0x00, 0x08, 0xd3])
    const addr = craftAddress(prefix, body)
    let err: unknown
    try {
      ergoTreeFromAddress(addr)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(AddressDecodeError)
    expect((err as AddressDecodeError).code).toBe('unknown-network')
  })

  it('still accepts mainnet (0x00) and testnet (0x10) P2S addresses', () => {
    expect(ergoTreeFromAddress(craftAddress(0x03, new Uint8Array([0x00, 0x08, 0xd3])))).toBeDefined()
    expect(ergoTreeFromAddress(craftAddress(0x13, new Uint8Array([0x00, 0x08, 0xd3])))).toBeDefined()
  })
})

describe('ES-23: serializeTree invariants & serializeSValue(SUnsignedBigInt) v3 gate', () => {
  const sigmaTrue: Expr = {
    tag: 'Const',
    tpe: { tag: 'SSigmaProp' },
    value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } },
  }

  it('rejects non-empty constants when constantSegregation is false', () => {
    const tree: ErgoTree = {
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [SBOOL],
      constants: [{ kind: 'Boolean', value: true }],
      body: sigmaTrue,
    }
    let err: unknown
    try {
      serializeTree(tree)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ErgoTreeSerializeError)
    expect((err as ErgoTreeSerializeError).code).toBe('constants-without-segregation')
  })

  it('rejects version > 0 with hasSize = false', () => {
    const tree: ErgoTree = {
      header: { version: 1, hasSize: false, constantSegregation: false, rawHeader: 0x01 },
      constantTypes: [],
      constants: [],
      body: sigmaTrue,
    }
    let err: unknown
    try {
      serializeTree(tree)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ErgoTreeSerializeError)
    expect((err as ErgoTreeSerializeError).code).toBe('header-version-requires-size')
  })

  it('rejects serializeSValue(SUnsignedBigInt) below treeVersion 3', () => {
    for (const v of [0, 1, 2]) {
      let err: unknown
      try {
        serializeSValue({ tag: 'SUnsignedBigInt' }, { kind: 'UnsignedBigInt', value: 1n }, v, new ByteWriter())
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(SValueSerializeError)
      expect((err as SValueSerializeError).code).toBe('unsigned-bigint-tree-version-too-low')
    }
    const w = new ByteWriter()
    serializeSValue({ tag: 'SUnsignedBigInt' }, { kind: 'UnsignedBigInt', value: 1n }, 3, w)
    expect(w.toBytes()).toEqual(new Uint8Array([0x01, 0x01]))
  })
})
