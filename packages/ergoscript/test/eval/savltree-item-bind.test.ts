import { describe, expect, it } from 'vitest'
import { ByteWriter } from '@ergots/scorex'
import { evalExpr } from '../../src/eval/eval'
import { makeContext } from '../../src/eval/eval-context'
import { evaluateWith } from '../../src/eval/evaluate'
import { Env } from '../../src/eval/env'
import { collOverArray, fromArray, tupleColl, zip } from '../../src/eval/_coll'
import type { Expr, SValue } from '../../src/mir/types'
import { parseTree } from '../../src/wire/ergo-tree'
import { recordRelationUpcast } from '../../src/mir/expr-tpe'
import { serializeSValue } from '../../src/wire/serialize-svalue'
import { captureEvalError, hexToBytes } from '../_helpers'
import {
  Append, Block, ByIndex, Coll, Ctx, EQ, GT, If, MC, PC, Plus, SelectField,
  T, Upcast, ValDef, ValUse, bool, bytes, collInt, int, sp, treeBytes,
} from '../_helpers/mir-build'

describe('SAvlTree item binding', () => {
  it('refuses a non-collection argument before checking mutation permissions', () => {
    // SANTA 889e518 eval/v5/authored/AvlTree.method_call_charge_order.json
    // flag-off-insert-boolean-arg-errored#0: SANTA records only errored (no cost-limit dimension)
    // at tree v0, activated 2. Cost limit 19 is JVM-derived (values.scala:1365-1392 and
    // CErgoTreeEvaluator.scala:78-254: receiver 5 + call 4 + args 10 = 19, before the flag charge).
    const tree = parseTree(hexToBytes(
      '00dc640c6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020001000201010e0102',
    ))
    const ctx = makeContext({ activatedScriptVersion: 2, jitCostLimit: 19 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('method-call-type-mismatch')
  })

  it('binds each getMany key before charging that lookup', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.item_bind_edges_v6.json
    // getMany-tree-k1-k2-Int-0-v0-a3#0: SANTA records only errored (no cost-limit dimension)
    // at tree v0, activated 3. Cost limit 289 is JVM-derived (CErgoTreeEvaluator.scala:78-115:
    // bind key before LookupAvlTree).
    const tree = parseTree(hexToBytes(
      '00dc640b6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0207010002540e0e0404010101020a000e420385ab460a6564d1e5ded17716cd5866650d7fbb9cada7fecabd5fe21e2f80e43a02010200000008000000000000000a02ff00000008000000000000001400010402',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3, jitCostLimit: 289 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('coll-class-cast')
  })

  it('binds both update pair fields before charging that update', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.item_bind_edges_v6.json
    // update-tree-e1-e2-valueInt-v0-a3#14: SANTA records only errored (no cost-limit dimension)
    // at tree v0, activated 3. Cost limit 504 is JVM-derived (CErgoTreeEvaluator.scala:170-210:
    // bind entry fields before UpdateAvlTree).
    const tree = parseTree(hexToBytes(
      '00dc640d6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0207010002483c0e0e3c0e0e4c0e010108000000000000000b010208000000000000001501010a0e420385ab460a6564d1e5ded17716cd5866650d7fbb9cada7fecabd5fe21e2f80e43a02010200000008000000000000000a02ff00000008000000000000001400010402',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3, jitCostLimit: 504 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('coll-class-cast')
  })

  it('checks a remove item even after an earlier operation fails', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.item_bind_edges_v6.json
    // remove-tree-P_R-k1-k3-Int-v0-a3#95: errored at tree v0, activated 3
    // (key 1 fails against proof P_R, and remove still reads and casts the third Int key).
    const tree = parseTree(hexToBytes(
      '00dc640e6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0207010002480e0e04010101030a0e3a02000100000000020200000008000000000000000a03fc29fc93353c639f7cf275ea69851dfa41d720ed53bcc9c10bda17166966d5ed00010402',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('coll-class-cast')
  })

  it('reports the runtime index class in Coll.updateMany', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.item_bind_edges_v6.json
    // census-updateMany-idx-Long-first-v3-a3#422: errored at tree v3, activated 3.
    const tree = parseTree(hexToBytes('0b15dc0c15100302040602480504040a000210030e1012'))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('method-call-type-mismatch')
  })

  it('rejects a non-Coll receiver in Coll.updateMany', () => {
    // JVM methods.scala:1062-1068 (sigma-state v6.0.7): receiver binds before PerItemCost(20, 2, 10).
    const badObj: Expr = {
      tag: 'MethodCall', typeId: 12, methodId: 21, explicitTypeArgs: {},
      obj: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
      args: [
        { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: fromArray({ tag: 'SInt' }, [], true) },
        { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: fromArray({ tag: 'SInt' }, [], true) },
      ],
    }
    const ctxObj = makeContext({ jitCostLimit: 19 })
    expect(captureEvalError(() => evalExpr(badObj, Env.empty(), ctxObj)).code).toBe('method-call-type-mismatch')
    expect(ctxObj.jitCost).toBe(19)
  })

  it('binds Coll.updateMany arguments before charging PerItemCost', () => {
    // JVM methods.scala:1062-1068 (sigma-state v6.0.7): both Coll arguments bind before PerItemCost(20, 2, 10).
    const badArg: Expr = {
      tag: 'MethodCall', typeId: 12, methodId: 21, explicitTypeArgs: {},
      obj: {
        tag: 'Const',
        tpe: { tag: 'SColl', elem: { tag: 'SInt' } },
        value: fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 1 }], true),
      },
      args: [
        { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
        { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: fromArray({ tag: 'SInt' }, [], true) },
      ],
    }
    // 5 (obj) + 4 (call) + 5 (arg0) + 5 (arg1) = 19; no PerItemCost(20, ...) charged.
    const ctxArg = makeContext({ jitCostLimit: 19 })
    expect(captureEvalError(() => evalExpr(badArg, Env.empty(), ctxArg)).code).toBe('method-call-type-mismatch')
    expect(ctxArg.jitCost).toBe(19)
  })

  it('charges the receiver before the method-call overhead', () => {
    // values.scala:1361-1364 and values.scala:982-995 (charge at :989) at sigma-state v6.0.7.
    const expr: Expr = {
      tag: 'MethodCall', typeId: 100, methodId: 8, explicitTypeArgs: {},
      obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAvlTree' } },
      args: [{ tag: 'Const', tpe: { tag: 'SByte' }, value: { kind: 'Byte', value: 0 } }],
    }
    const ctx = makeContext({})
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('val-use-unbound')
    expect(ctx.jitCost).toBe(5)
  })

  it('refuses a surplus argument on an SAvlTree accessor after FixedCost', () => {
    // JVM values.scala:1365-1380, SMethod.scala:119-126, JavaImpl.scala:135-138 (sigma-state v6.0.7):
    // SAvlTree.digest (100:1) charges FixedCost(15) before reflective argument binding.
    const expr: Expr = {
      tag: 'MethodCall', typeId: 100, methodId: 1, explicitTypeArgs: {},
      obj: {
        tag: 'Const',
        tpe: { tag: 'SAvlTree' },
        value: {
          kind: 'AvlTree',
          value: { digest: new Uint8Array(33), treeFlags: 7, keyLength: 1, valueLengthOpt: null },
        },
      },
      args: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }],
    }
    // 5 (obj) + 4 (call) + 5 (arg) + 15 (digest FixedCost) = 29.
    const ctx = makeContext({})
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('method-call-type-mismatch')
    expect(ctx.jitCost).toBe(29)
  })

  it('casts a stored digest to bytes before checking keyLength in contains', () => {
    // JVM CAvlTreeVerifier.scala:57-59 (sigma-state v6.0.7):
    // contains reads the stored digest bytes before rejecting keyLength = 0.
    const badTree: SValue = {
      kind: 'AvlTree',
      value: { digest: new Uint8Array(33), treeFlags: 7, keyLength: 0, valueLengthOpt: null },
    }
    const intDigest = fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }], true)
    const updatedTree: Expr = {
      tag: 'MethodCall', typeId: 100, methodId: 15, explicitTypeArgs: {},
      obj: { tag: 'Const', tpe: { tag: 'SAvlTree' }, value: badTree },
      args: [{ tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: intDigest }],
    }
    const containsCall: Expr = {
      tag: 'MethodCall', typeId: 100, methodId: 9, explicitTypeArgs: {},
      obj: updatedTree,
      args: [
        { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: fromArray({ tag: 'SByte' }, [{ kind: 'Byte', value: 1 }], true) },
        { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: fromArray({ tag: 'SByte' }, [{ kind: 'Byte', value: 2 }], true) },
      ],
    }
    // 54 (updateDigest) + 4 (call) + 10 (args) + 130 (createVerifier on 1-byte proof) = 198.
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evalExpr(containsCall, Env.empty(), ctx)).code).toBe('coll-class-cast')
    expect(ctx.jitCost).toBe(198)
  })

  it('reads AvlTree digest before checking keyLength during SAvlTree serialization', () => {
    // digest.toArray (AvlTreeData.scala:75) runs before the keyLength write (:77); serializeFlags (:74) cannot fail.
    const badTree: SValue = {
      kind: 'AvlTree',
      value: { digest: new Uint8Array(33), treeFlags: 7, keyLength: -1, valueLengthOpt: null },
    }
    const intDigest = fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 1 }], true)
    const updatedExpr: Expr = {
      tag: 'MethodCall', typeId: 100, methodId: 15, explicitTypeArgs: {},
      obj: { tag: 'Const', tpe: { tag: 'SAvlTree' }, value: badTree },
      args: [{ tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: intDigest }],
    }
    const updatedVal = evalExpr(updatedExpr, Env.empty(), makeContext({ activatedScriptVersion: 3 }))
    expect(
      captureEvalError(() => serializeSValue({ tag: 'SAvlTree' }, updatedVal, 3, new ByteWriter())).code,
    ).toBe('coll-class-cast')
  })

  it('projects the runtime collection stored by updateDigest', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.digest_any_collection_v6.json
    // g1-digest-ints#22: Coll[Int](1, 2), cost 73 at tree v3, activated 3.
    const tree = parseTree(hexToBytes(
      '0b30db6401dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toMatchObject({
      kind: 'Coll', elem: { tag: 'SInt' }, items: [{ kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }],
    })
    expect(ctx.jitCost).toBe(73)
  })

  it('preserves the stored digest collection across updateOperations', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.digest_any_collection_v6.json
    // g3-updateOperations.digest.size-ints#30: Int(2), cost 141 at tree v3, activated 3.
    const tree = parseTree(hexToBytes(
      '0b37b1db6401dc6408dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204010200',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 2 })
    expect(ctx.jitCost).toBe(141)
  })

  // SANTA 889e518 eval/v6/authored/AvlTree.digest_any_collection_v6.json
  // g8-byIndex-ints#87: Int(1), cost 108 at tree v3, activated 3.
  it('evaluates root ByIndex on a projected non-byte digest (SANTA g8-byIndex-ints#87)', () => {
    const tree = parseTree(hexToBytes(
      '0b34b2db6401dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204040000',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 1 })
    expect(ctx.jitCost).toBe(108)
  })

  // SANTA 889e518 eval/v6/authored/AvlTree.digest_any_collection_v6.json
  // g8-as-digest-again.size-ints#89: Int(2), cost 155 at tree v3, activated 3.
  it('passes a projected non-byte digest into updateDigest again (SANTA g8-as-digest-again.size-ints#89)', () => {
    const tree = parseTree(hexToBytes(
      '0b5db1db6401dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0200010001db6401dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 2 })
    expect(ctx.jitCost).toBe(155)
  })

  it('charges only the match when the projected digest and its comparison have different item types', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.digest_any_collection_v6.json
    // g8-eq-b2-ints#88: false, cost 79 at tree v3, activated 3.
    const tree = parseTree(hexToBytes(
      '0b3593db6401dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0207010001100202040e020102',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: false })
    expect(ctx.jitCost).toBe(79)
  })

  it('compares identical stored Int digest collections as equal at tree v0', () => {
    // SANTA 889e518 eval/v5/authored/AvlTree.digest_any_collection.json
    // g6-eq-ints-ints-v0#22: true, cost 114 at tree v0, activated 2.
    const eqSameV0 = parseTree(hexToBytes(
      '0093dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204',
    ))
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(eqSameV0, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(114)
  })

  it('compares stored Int vs Long digest collections as unequal at tree v0', () => {
    // SANTA 889e518 eval/v5/authored/AvlTree.digest_any_collection.json
    // g6-eq-ints-longs-v0#24: false, cost 114 at tree v0, activated 2.
    const eqDiffTypeV0 = parseTree(hexToBytes(
      '0093dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000110020204dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd020701000111020204',
    ))
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(eqDiffTypeV0, ctx)).toEqual({ kind: 'Boolean', value: false })
    expect(ctx.jitCost).toBe(114)
  })

  it('compares stored pair digest collections as equal at tree v0', () => {
    // SANTA 889e518 eval/v5/authored/AvlTree.digest_any_collection.json
    // g6b-eq-pairs-pairsnode-v0#51: true, cost 154 at tree v0, activated 2.
    const eqPairsV0 = parseTree(hexToBytes(
      '0093dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd02070100010c58010204dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0207010001830158860204020404',
    ))
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(eqPairsV0, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(154)
  })

  it('compares stored pair digest collections as equal at tree v3', () => {
    // SANTA 889e518 eval/v6/authored/AvlTree.digest_any_collection_v6.json
    // g6b-eq-pairs-pairsnode-v3#103: true, cost 154 at tree v3, activated 3.
    const eqPairsV3 = parseTree(hexToBytes(
      '0b6193dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd02070100010c58010204dc640f6415cc1ba1054bf74431a2ccfc57e6051b9d0e7561f70586e5512c0ae3f3bac4fd0207010001830158860204020404',
    ))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(eqPairsV3, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(154)
  })

  function buildPairVsArrayDigestEq(): Expr {
    const pairTpe = { tag: 'STuple' as const, items: [{ tag: 'SInt' as const }, { tag: 'SInt' as const }] }
    const item: SValue = { kind: 'Tuple', items: [{ kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }] }
    const pairsShape = zip(
      fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 1 }], true),
      fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 2 }], true),
    )
    const arrayShape = collOverArray(pairTpe, [item])
    const baseTree: SValue = {
      kind: 'AvlTree',
      value: { digest: new Uint8Array(33), treeFlags: 7, keyLength: 1, valueLengthOpt: null },
    }
    return {
      tag: 'BinOp',
      op: { kind: 'Relation', op: 'Eq' },
      left: {
        tag: 'MethodCall', typeId: 100, methodId: 15, explicitTypeArgs: {},
        obj: { tag: 'Const', tpe: { tag: 'SAvlTree' }, value: baseTree },
        args: [{ tag: 'Const', tpe: { tag: 'SColl', elem: pairTpe }, value: pairsShape }],
      },
      right: {
        tag: 'MethodCall', typeId: 100, methodId: 15, explicitTypeArgs: {},
        obj: { tag: 'Const', tpe: { tag: 'SAvlTree' }, value: baseTree },
        args: [{ tag: 'Const', tpe: { tag: 'SColl', elem: pairTpe }, value: arrayShape }],
      },
    }
  }

  it('rejects PairOfCols vs CollOverArray stored digest equality below tree v3', () => {
    // CollsOverArrays.scala:148, 282 (sigma-state v6.0.7): PairOfCols != CollOverArray below v3.
    // Cost: 2 * (5 + 4 + 5 + 40) + 6 (EQ_AVL_TREE_COST) = 114.
    const ctx = makeContext({ treeVersion: 0 })
    expect(evalExpr(buildPairVsArrayDigestEq(), Env.empty(), ctx)).toEqual({ kind: 'Boolean', value: false })
    expect(ctx.jitCost).toBe(114)
  })

  it('accepts PairOfCols vs CollOverArray stored digest equality at tree v3', () => {
    // CollsOverArrays.scala:148, 282 (sigma-state v6.0.7): PairOfCols == CollOverArray from v3.
    // Cost: 2 * (5 + 4 + 5 + 40) + 6 (EQ_AVL_TREE_COST) = 114.
    const ctx = makeContext({ treeVersion: 3 })
    expect(evalExpr(buildPairVsArrayDigestEq(), Env.empty(), ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(114)
  })
})

describe('Catalogued SAvlTree return types and own-SAny collection equality', () => {
  const emptyAvlConst: Expr = {
    tag: 'Const',
    tpe: T.Coll({ tag: 'SAvlTree' }),
    value: { kind: 'Coll', elem: { tag: 'SAvlTree' }, items: [] },
  }

  const zeroAvlConst: Expr = {
    tag: 'Const',
    tpe: { tag: 'SAvlTree' },
    value: {
      kind: 'AvlTree',
      value: {
        digest: new Uint8Array(33),
        treeFlags: 0x07,
        keyLength: 32,
        valueLengthOpt: null,
      },
    },
  }

  function mapAvlKeyLength(varId: number): Expr {
    return {
      tag: 'Map',
      input: emptyAvlConst,
      mapper: {
        tag: 'FuncValue',
        args: [{ id: varId, tpe: { tag: 'SAvlTree' } }],
        body: PC(100, 3, ValUse(varId, { tag: 'SAvlTree' })),
      },
    }
  }

  // SAvlTree.keyLength (100:3) is catalogued as SInt (methods.scala:1414-1415):
  // 5 (const) + 5 (func) + 21 (map n=0) + 5 (const) + 1 (match) + 17 (EQ_COA_Int n=0) = 54.
  it('keeps top-level empty mapped keyLength collection equal to Coll[Int]() at tree v0', () => {
    const tree = parseTree(treeBytes(EQ(mapAvlKeyLength(1), collInt([])), 0x00), { activatedVersion: 2 })
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(54)
  })

  it('keeps top-level empty mapped keyLength collection equal to Coll[Int]() at tree v3', () => {
    const tree = parseTree(treeBytes(EQ(mapAvlKeyLength(1), collInt([])), 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(54)
  })

  it('charges identical cost regardless of operand order for mapped keyLength vs Coll[Int]()', () => {
    const tree = parseTree(treeBytes(EQ(collInt([]), mapAvlKeyLength(1)), 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(54)
  })

  // Catalogued SAvlTree.keyLength (100:3 -> SInt, methods.scala:1414-1415):
  // rejects EQ(Coll[Int], Coll[Long]) at parse (SameType2) and distinguishes
  // Coll[Int]() vs Coll[Long]() inside updateDigest (source-derived from
  // methods.scala:1414-1415 & DataValueComparer.scala:318-326).
  it.each([
    { label: 'tree v0 / activated 2', hdr: 0x00, act: 2 },
    { label: 'tree v3 / activated 3', hdr: 0x0b, act: 3 },
  ])('distinguishes updateDigest(Coll[AvlTree]().map(_.keyLength)) from updateDigest(Coll[Long]()) ($label)', ({ hdr, act }) => {
    const emptyLongs: Expr = { tag: 'Const', tpe: T.Coll(T.Long), value: { kind: 'Coll', elem: T.Long, items: [] } }
    const expr = EQ(MC(100, 15, zeroAvlConst, [mapAvlKeyLength(1)]), MC(100, 15, zeroAvlConst, [emptyLongs]))
    const tree = parseTree(treeBytes(expr, hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: false })
    expect(ctx.jitCost).toBe(140)
  })

  it.each([
    { label: 'tree v0 / activated 2', hdr: 0x00, act: 2 },
    { label: 'tree v3 / activated 3', hdr: 0x0b, act: 3 },
  ])('rejects direct Coll[AvlTree]().map(_.keyLength) == Coll[Long]() at parse ($label)', ({ hdr, act }) => {
    const emptyLongs: Expr = { tag: 'Const', tpe: T.Coll(T.Long), value: { kind: 'Coll', elem: T.Long, items: [] } }
    const expr = EQ(mapAvlKeyLength(1), emptyLongs)
    expect(() => parseTree(treeBytes(expr, hdr), { activatedVersion: act })).toThrow()
  })

  // Nested empty mapped collection (DataValueComparer.scala:201-237,318-326,
  // transformers.scala:38-46): Coll[Int](1).map(_ => Coll[AvlTree]().map(_.keyLength))
  // compares inner Coll[Int]() via EQ_COA_Int (17), total 103.
  const nestedMapExpr = (): Expr => {
    const outerMap: Expr = {
      tag: 'Map',
      input: collInt([1]),
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: T.Int }],
        body: mapAvlKeyLength(2),
      },
    }
    const rhs: Expr = {
      tag: 'Const',
      tpe: T.Coll(T.Coll(T.Int)),
      value: { kind: 'Coll', elem: T.Coll(T.Int), items: [{ kind: 'Coll', elem: T.Int, items: [] }] },
    }
    return EQ(outerMap, rhs)
  }

  it('keeps nested empty mapped collection equal to Coll[Coll[Int]](Coll[Int]()) at tree v0', () => {
    const tree = parseTree(treeBytes(nestedMapExpr(), 0x00), { activatedVersion: 2 })
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(103)
  })

  it('keeps nested empty mapped collection equal to Coll[Coll[Int]](Coll[Int]()) at tree v3', () => {
    const tree = parseTree(treeBytes(nestedMapExpr(), 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(103)
  })

  // Pair-sided empty mapped collection (DataValueComparer.scala:318-326,
  // transformers.scala:38-46): Coll[AvlTree]().map(_.keyLength).zip(Coll[Int]())
  // has elem STuple(SInt, SInt); 31 + 4 + 5 + 11 + 5 + 1 + 10 = 67.
  const pairSidedMapExpr = (): Expr => {
    const zipped = MC(12, 29, mapAvlKeyLength(1), [collInt([])])
    const rhs: Expr = {
      tag: 'Const',
      tpe: T.Coll(T.Tuple(T.Int, T.Int)),
      value: { kind: 'Coll', elem: T.Tuple(T.Int, T.Int), items: [] },
    }
    return EQ(zipped, rhs)
  }

  it('keeps pair-sided empty mapped collection equal to Coll[(Int, Int)]() at tree v0', () => {
    const tree = parseTree(treeBytes(pairSidedMapExpr(), 0x00), { activatedVersion: 2 })
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(67)
  })

  it('keeps pair-sided empty mapped collection equal to Coll[(Int, Int)]() at tree v3', () => {
    const tree = parseTree(treeBytes(pairSidedMapExpr(), 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(67)
  })

  // Empty Map with uncatalogued mapper type (Coll.zip 12:29 -> own SAny) keeps own SAny
  // (`transformers.scala:38-46`, `DataValueComparer.scala:318-326`).
  const uncataloguedLongToIntMapper = (): Expr => {
    const innerFunc: Expr = {
      tag: 'FuncValue',
      args: [{ id: 2, tpe: T.Long }],
      body: int(1),
    }
    const outerMap: Expr = {
      tag: 'Map',
      input: collInt([1]),
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: T.Int }],
        body: innerFunc,
      },
    }
    return SelectField(ByIndex(MC(12, 29, collInt([1]), [outerMap]), int(0)), 2)
  }

  const mapEmptyLongsWithUncataloguedMapper = (): Expr => ({
    tag: 'Map',
    input: { tag: 'Const', tpe: T.Coll(T.Long), value: { kind: 'Coll', elem: T.Long, items: [] } },
    mapper: uncataloguedLongToIntMapper(),
  })

  // Source-derived from transformers.scala:38-46 & DataValueComparer.scala:318-326.
  it.each([
    { label: 'fwd v0/a2', hdr: 0x00, act: 2, reversed: false },
    { label: 'rev v0/a2', hdr: 0x00, act: 2, reversed: true },
    { label: 'fwd v0/a3', hdr: 0x00, act: 3, reversed: false },
    { label: 'rev v0/a3', hdr: 0x00, act: 3, reversed: true },
    { label: 'fwd v3/a3', hdr: 0x0b, act: 3, reversed: false },
    { label: 'rev v3/a3', hdr: 0x0b, act: 3, reversed: true },
  ])('keeps Coll[Long]().map(f) == Coll[Int]() true ($label)', ({ hdr, act, reversed }) => {
    const expr = reversed
      ? EQ(collInt([]), mapEmptyLongsWithUncataloguedMapper())
      : EQ(mapEmptyLongsWithUncataloguedMapper(), collInt([]))
    const tree = parseTree(treeBytes(expr, hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(155)
  })

  it.each([
    { label: 'v0/a2', hdr: 0x00, act: 2 },
    { label: 'v3/a3', hdr: 0x0b, act: 3 },
  ])('keeps Coll[Coll[Byte]]().map(f) == Coll[Int]() true ($label)', ({ hdr, act }) => {
    const mapped: Expr = {
      tag: 'Map',
      input: { tag: 'Const', tpe: T.Coll(T.Coll(T.Byte)), value: { kind: 'Coll', elem: T.Coll(T.Byte), items: [] } },
      mapper: uncataloguedLongToIntMapper(),
    }
    const tree = parseTree(treeBytes(EQ(mapped, collInt([])), hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(155)
  })

  it.each([
    { label: 'v0/a2', hdr: 0x00, act: 2 },
    { label: 'v3/a3', hdr: 0x0b, act: 3 },
  ])('keeps Coll(1).map(_ => Coll[Long]().map(f)) == Coll(Coll[Int]()) true ($label)', ({ hdr, act }) => {
    const outer: Expr = {
      tag: 'Map',
      input: collInt([1]),
      mapper: { tag: 'FuncValue', args: [{ id: 3, tpe: T.Int }], body: mapEmptyLongsWithUncataloguedMapper() },
    }
    const rhs: Expr = {
      tag: 'Const',
      tpe: T.Coll(T.Coll(T.Int)),
      value: { kind: 'Coll', elem: T.Coll(T.Int), items: [{ kind: 'Coll', elem: T.Int, items: [] }] },
    }
    const tree = parseTree(treeBytes(EQ(outer, rhs), hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(204)
  })

  it.each([
    { label: 'v0/a2', hdr: 0x00, act: 2 },
    { label: 'v3/a3', hdr: 0x0b, act: 3 },
  ])('keeps tree.updateDigest(Coll[Long]().map(f)) == tree.updateDigest(Coll[Int]()) true ($label)', ({ hdr, act }) => {
    const expr = EQ(
      MC(100, 15, zeroAvlConst, [mapEmptyLongsWithUncataloguedMapper()]),
      MC(100, 15, zeroAvlConst, [collInt([])]),
    )
    const tree = parseTree(treeBytes(expr, hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(241)
  })

  it('keeps Coll(Coll[Long]().map(f)).startsWith(Coll(Coll[Int]())) true at cost 192 at tree v3', () => {
    const expr = MC(
      12, 31,
      Coll(T.Coll(T.Int), [mapEmptyLongsWithUncataloguedMapper()]),
      [Coll(T.Coll(T.Int), [collInt([])])],
    )
    const tree = parseTree(treeBytes(expr, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(192)
  })

  // Mapped PreHeader collection (DataValueComparer.scala:201-237,318-326):
  // svalue-type.ts yields own SAny for PreHeader items; concrete right side
  // SPreHeader selects bulk EQ_COA_PreHeader (18), total 115.
  const mappedPreHeaderExpr = (): Expr => {
    const mapPre: Expr = {
      tag: 'Map',
      input: collInt([1]),
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: T.Int }],
        body: PC(101, 3, Ctx),
      },
    }
    return EQ(mapPre, Coll({ tag: 'SPreHeader' }, [PC(101, 3, Ctx)]))
  }

  const stubPreHeader = {
    version: 4,
    parentId: new Uint8Array(32),
    timestamp: 3n,
    nBits: 0,
    height: 1,
    minerPk: new Uint8Array(33),
    votes: new Uint8Array(3),
  }

  it('keeps mapped PreHeader collection equal to Coll[PreHeader](CONTEXT.preHeader) at tree v0', () => {
    const tree = parseTree(treeBytes(mappedPreHeaderExpr(), 0x00), { activatedVersion: 2 })
    const ctx = makeContext({ activatedScriptVersion: 2, preHeader: stubPreHeader })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(115)
  })

  it('keeps mapped PreHeader collection equal to Coll[PreHeader](CONTEXT.preHeader) at tree v3', () => {
    const tree = parseTree(treeBytes(mappedPreHeaderExpr(), 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3, preHeader: stubPreHeader })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(115)
  })

  // Nested PairOfCols vs CollOverArray inside AvlTree stored digests
  // (CollsOverArrays.scala:142-154,162-176,276-288, VersionContext.scala:29):
  // tree.updateDigest(zip(zip(A, B), C)) == tree.updateDigest(zip(zip(A, B).map(p => p), C))
  // compares inner PairOfCols against inner CollOverArray[Tuple2]: false below v3, true at v3.
  const nestedPairDigestEqExpr = (): Expr => {
    const pairIntInt = T.Tuple(T.Int, T.Int)
    const avlConst: Expr = {
      tag: 'Const',
      tpe: { tag: 'SAvlTree' },
      value: {
        kind: 'AvlTree',
        value: {
          digest: new Uint8Array(33),
          treeFlags: 0x07,
          keyLength: 32,
          valueLengthOpt: null,
        },
      },
    }
    const innerPairs = MC(12, 29, collInt([1]), [collInt([2])])
    const innerMapped: Expr = {
      tag: 'Map',
      input: innerPairs,
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: pairIntInt }],
        body: ValUse(1, pairIntInt),
      },
    }
    const lhsDigest = MC(12, 29, innerPairs, [collInt([3])])
    const rhsDigest = MC(12, 29, innerMapped, [collInt([3])])
    return EQ(MC(100, 15, avlConst, [lhsDigest]), MC(100, 15, avlConst, [rhsDigest]))
  }

  it('rejects nested PairOfCols vs CollOverArray stored digests below tree v3', () => {
    const tree = parseTree(treeBytes(nestedPairDigestEqExpr(), 0x00), { activatedVersion: 2 })
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: false })
  })

  it('accepts nested PairOfCols vs CollOverArray stored digests at tree v3', () => {
    const tree = parseTree(treeBytes(nestedPairDigestEqExpr(), 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
  })

  // Uncosted Coll.equals inside startsWith / endsWith (methods.scala:1155-1159,
  // CollsOverArrays.scala:44,46,143,145,277,279): a non-byte stored digest
  // returned via .digest carries runtime elem SInt and must not match Coll[Byte]().
  const mismatchedDigestAndEmptyBytes = () => {
    const avlConst: Expr = {
      tag: 'Const',
      tpe: { tag: 'SAvlTree' },
      value: {
        kind: 'AvlTree',
        value: {
          digest: new Uint8Array(33),
          treeFlags: 0x07,
          keyLength: 32,
          valueLengthOpt: null,
        },
      },
    }
    const intDigest = PC(100, 1, MC(100, 15, avlConst, [collInt([])]))
    const emptyBytes: Expr = {
      tag: 'Const',
      tpe: T.Coll(T.Byte),
      value: { kind: 'Coll', elem: T.Byte, items: [] },
    }
    return { intDigest, emptyBytes }
  }

  it('returns false for startsWith when a stored-digest Coll[Int]() meets Coll[Byte]() at tree v3', () => {
    const { intDigest, emptyBytes } = mismatchedDigestAndEmptyBytes()
    const expr = MC(12, 31, Coll(T.Coll(T.Byte), [intDigest]), [Coll(T.Coll(T.Byte), [emptyBytes])])
    const tree = parseTree(treeBytes(expr, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: false })
  })

  it('returns false for endsWith when a stored-digest Coll[Int]() meets Coll[Byte]() at tree v3', () => {
    const { intDigest, emptyBytes } = mismatchedDigestAndEmptyBytes()
    const expr = MC(12, 32, Coll(T.Coll(T.Byte), [intDigest]), [Coll(T.Coll(T.Byte), [emptyBytes])])
    const tree = parseTree(treeBytes(expr, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: false })
  })

  it('returns false for startsWith when a tuple holds a stored-digest Coll[Int]() against Coll[Byte]() at tree v3', () => {
    const { intDigest, emptyBytes } = mismatchedDigestAndEmptyBytes()
    const pairTpe = T.Tuple(T.Coll(T.Byte), T.Int)
    const lhsTuple: Expr = { tag: 'Tuple', items: [intDigest, int(1)] }
    const rhsTuple: Expr = { tag: 'Tuple', items: [emptyBytes, int(1)] }
    const expr = MC(12, 31, Coll(pairTpe, [lhsTuple]), [Coll(pairTpe, [rhsTuple])])
    const tree = parseTree(treeBytes(expr, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: false })
  })
})

describe('Projected non-byte digest type guards and Scala boxed equality', () => {
  const zeroAvlConst: Expr = {
    tag: 'Const',
    tpe: { tag: 'SAvlTree' },
    value: {
      kind: 'AvlTree',
      value: {
        digest: new Uint8Array(33),
        treeFlags: 0x07,
        keyLength: 32,
        valueLengthOpt: null,
      },
    },
  }

  const byteConst = (n: number): Expr => ({
    tag: 'Const',
    tpe: T.Byte,
    value: { kind: 'Byte', value: n },
  })

  const intDigest = (n: number): Expr => PC(100, 1, MC(100, 15, zeroAvlConst, [collInt([n])]))
  const longDigest = (n: bigint): Expr => {
    const collLong: Expr = {
      tag: 'Const',
      tpe: T.Coll(T.Long),
      value: { kind: 'Coll', elem: T.Long, items: [{ kind: 'Long', value: n }] },
    }
    return PC(100, 1, MC(100, 15, zeroAvlConst, [collLong]))
  }
  const digestElem = (n: number): Expr => ByIndex(intDigest(n), int(0))
  const longDigestElem = (n: bigint): Expr => ByIndex(longDigest(n), int(0))

  // SAvlTree.digest (100:1) is catalogued as Coll[Byte] (methods.scala:1391), so d(0) has
  // static type SByte while holding runtime Int(n). checkType sites (EQ, If, ValDef) and
  // arithmetic / ordering static-type unboxing reject the erased Int value.
  // Source-derived from sigma-state 6.0.7 (trees.scala:722-736,1206-1230,1360-1364; values.scala:1027).
  const erasedDigestErrorCases: ReadonlyArray<{ label: string; expr: Expr; code: string; hdr: number; act: number }> = [
    ['d(0) == 1.toByte', EQ(digestElem(1), byteConst(1)), 'checked-value-class'],
    ['sigmaProp(d(0) == 1.toByte)', sp(EQ(digestElem(1), byteConst(1))), 'checked-value-class'],
    ['(d(0) + 1.toByte) == 2.toByte', EQ(Plus(digestElem(1), byteConst(1)), byteConst(2)), 'bin-op-kind-mismatch'],
    ['d(0) > 1.toByte', GT(digestElem(5), byteConst(1)), 'bin-op-kind-mismatch'],
    ['if (true) d(0) else 1.toByte', If(bool(true), digestElem(1), byteConst(1)), 'checked-value-class'],
    ['val x = d(0); x == 1.toByte', Block([ValDef(1, digestElem(1))], EQ(ValUse(1, T.Byte), byteConst(1))), 'checked-value-class'],
  ].flatMap(([label, expr, code]) => [
    { label: `${label} (v0/a2)`, expr: expr as Expr, code: code as string, hdr: 0x00, act: 2 },
    { label: `${label} (v3/a3)`, expr: expr as Expr, code: code as string, hdr: 0x0b, act: 3 },
  ])

  it.each(erasedDigestErrorCases)('rejects erased Int digest element: $label', ({ expr, code, hdr, act }) => {
    const tree = parseTree(treeBytes(expr, hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe(code)
  })

  // Controls (source-derived from sigma-state 6.0.7; root d(0) also pinned by SANTA g8-byIndex-ints#87).
  it.each([
    { label: 'v0/a2', hdr: 0x00, act: 2 },
    { label: 'v3/a3', hdr: 0x0b, act: 3 },
  ])('keeps root d(0) returning Int(1) at cost 108 ($label)', ({ hdr, act }) => {
    const tree = parseTree(treeBytes(digestElem(1), hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 1 })
    expect(ctx.jitCost).toBe(108)
  })

  it.each([
    { label: 'v0/a2', hdr: 0x00, act: 2 },
    { label: 'v3/a3', hdr: 0x0b, act: 3 },
  ])('keeps explicit d(0).toInt == 1 returning true at cost 126 ($label)', ({ hdr, act }) => {
    const tree = parseTree(treeBytes(EQ(Upcast(digestElem(1), T.Int), int(1)), hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    expect(ctx.jitCost).toBe(126)
  })

  it.each([
    { label: 'v0/a2', hdr: 0x00, act: 2 },
    { label: 'v3/a3', hdr: 0x0b, act: 3 },
  ])('rejects d.append(Coll[Byte](1)) with coll-array-store ($label)', ({ hdr, act }) => {
    const tree = parseTree(treeBytes(Append(intDigest(1), bytes([1])), hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('coll-array-store')
  })

  // Pre-v3 implicit Upcast follows static SNumericType operands (SigmaBuilder.scala:674-712,757-763;
  // trees.scala:402-407; SType.scala:465-470), so Op(d(0), 1) matches Op(Upcast(d(0), SInt), 1).
  it('rejects pre-v3 d(0) > 1 when d(0) holds runtime Long(5) (SInt.upcast rejects Long)', () => {
    const tree = parseTree(treeBytes(GT(longDigestElem(5n), int(1)), 0x00), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('bin-op-not-numeric')
  })

  it('rejects pre-v3 (d(0) + 1).toLong == 6L when d(0) holds runtime Long(5)', () => {
    const sixL: Expr = { tag: 'Const', tpe: T.Long, value: { kind: 'Long', value: 6n } }
    const tree = parseTree(treeBytes(EQ(Upcast(Plus(longDigestElem(5n), int(1)), T.Long), sixL), 0x00), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('bin-op-not-numeric')
  })

  it('accepts pre-v3 d(0) == 5 when d(0) holds runtime Int(5) and matches explicit Upcast cost 126', () => {
    const implicitTree = parseTree(treeBytes(EQ(digestElem(5), int(5)), 0x00), { activatedVersion: 3 })
    const explicitTree = parseTree(treeBytes(EQ(Upcast(digestElem(5), T.Int), int(5)), 0x00), { activatedVersion: 3 })
    const ctxImp = makeContext({ activatedScriptVersion: 3 })
    const ctxExp = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(implicitTree, ctxImp)).toEqual({ kind: 'Boolean', value: true })
    expect(evaluateWith(explicitTree, ctxExp)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxImp.jitCost).toBe(126)
    expect(ctxImp.jitCost).toBe(ctxExp.jitCost)
  })

  it('charges pre-v3 implicit Upcast in d(0) + 1 == 6 to match explicit Upcast cost 146', () => {
    const implicitTree = parseTree(treeBytes(EQ(Plus(digestElem(5), int(1)), int(6)), 0x00), { activatedVersion: 3 })
    const explicitTree = parseTree(treeBytes(EQ(Plus(Upcast(digestElem(5), T.Int), int(1)), int(6)), 0x00), { activatedVersion: 3 })
    const ctxImp = makeContext({ activatedScriptVersion: 3 })
    const ctxExp = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(implicitTree, ctxImp)).toEqual({ kind: 'Boolean', value: true })
    expect(evaluateWith(explicitTree, ctxExp)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxImp.jitCost).toBe(146)
    expect(ctxImp.jitCost).toBe(ctxExp.jitCost)
  })

  it('charges pre-v3 implicit Upcast in d(0) > 1 to match explicit Upcast cost 143', () => {
    const implicitTree = parseTree(treeBytes(GT(digestElem(5), int(1)), 0x00), { activatedVersion: 3 })
    const explicitTree = parseTree(treeBytes(GT(Upcast(digestElem(5), T.Int), int(1)), 0x00), { activatedVersion: 3 })
    const ctxImp = makeContext({ activatedScriptVersion: 3 })
    const ctxExp = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(implicitTree, ctxImp)).toEqual({ kind: 'Boolean', value: true })
    expect(evaluateWith(explicitTree, ctxExp)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxImp.jitCost).toBe(143)
    expect(ctxImp.jitCost).toBe(ctxExp.jitCost)
  })

  it('rejects pre-v3 1 + (2L, 3L, 4L)(0) when right static type is JVM SAny and runtime value is Long', () => {
    const tripleLong: Expr = {
      tag: 'Const',
      tpe: T.Tuple(T.Long, T.Long, T.Long),
      value: tupleColl([{ kind: 'Long', value: 2n }, { kind: 'Long', value: 3n }, { kind: 'Long', value: 4n }]),
    }
    const threeL: Expr = { tag: 'Const', tpe: T.Long, value: { kind: 'Long', value: 3n } }
    const expr = EQ(Upcast(Plus(int(1), ByIndex(tripleLong, int(0))), T.Long), threeL)
    const tree = parseTree(treeBytes(expr, 0x00), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('bin-op-kind-mismatch')
  })

  // Plain-receiver startsWith / endsWith compare boxed items via Scala == (CollsOverArrays.scala:44,46),
  // equating Int(1) == Byte(1), while specialised Coll[Byte] casts the argument array to Byte[].
  it('accepts startsWith on projected non-byte digest against Coll[Byte](1) at tree v3', () => {
    const swTree = parseTree(treeBytes(MC(12, 31, intDigest(1), [bytes([1])]), 0x0b), { activatedVersion: 3 })
    const ctxSw = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(swTree, ctxSw)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxSw.jitCost).toBe(93)
  })

  it('accepts endsWith on projected non-byte digest against Coll[Byte](1) at tree v3', () => {
    const ewTree = parseTree(treeBytes(MC(12, 32, intDigest(1), [bytes([1])]), 0x0b), { activatedVersion: 3 })
    const ctxEw = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(ewTree, ctxEw)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxEw.jitCost).toBe(93)
  })

  it('rejects specialised Coll[Byte](1).startsWith(projected non-byte digest) with coll-class-cast', () => {
    const revTree = parseTree(treeBytes(MC(12, 31, bytes([1]), [intDigest(1)]), 0x0b), { activatedVersion: 3 })
    const ctxRev = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(revTree, ctxRev)).code).toBe('coll-class-cast')
  })

  // Stored digests compare top-level array slots via Objects.deepEquals (class-strict), while
  // Tuple2 and Some elements inside those slots compare components with Scala == (cross-width numeric).
  function storedTupleDigestEq(
    lhsTpe: typeof T.Int | ReturnType<typeof T.Tuple>,
    lhsItems: SValue[],
    rhsTpe: typeof T.Int | ReturnType<typeof T.Tuple>,
    rhsItems: SValue[],
  ): Expr {
    const lhsConst: Expr = { tag: 'Const', tpe: lhsTpe, value: tupleColl(lhsItems) }
    const rhsConst: Expr = { tag: 'Const', tpe: rhsTpe, value: tupleColl(rhsItems) }
    return EQ(MC(100, 15, zeroAvlConst, [lhsConst]), MC(100, 15, zeroAvlConst, [rhsConst]))
  }

  const zeroInt: SValue = { kind: 'Int', value: 0 }
  const storedDigestBoxedCases: ReadonlyArray<{ label: string; expr: Expr; want: boolean; hdr: number; act: number }> = [
    [
      'pair cross-width ((1, 2L), 0, 0) vs ((1L, 2), 0, 0)',
      storedTupleDigestEq(
        T.Tuple(T.Tuple(T.Int, T.Long), T.Int, T.Int),
        [{ kind: 'Tuple', items: [{ kind: 'Int', value: 1 }, { kind: 'Long', value: 2n }] }, zeroInt, zeroInt],
        T.Tuple(T.Tuple(T.Long, T.Int), T.Int, T.Int),
        [{ kind: 'Tuple', items: [{ kind: 'Long', value: 1n }, { kind: 'Int', value: 2 }] }, zeroInt, zeroInt],
      ),
      true,
    ],
    [
      'byte vs int pair ((1.toByte, 2), 0, 0) vs ((1, 2), 0, 0)',
      storedTupleDigestEq(
        T.Tuple(T.Tuple(T.Byte, T.Int), T.Int, T.Int),
        [{ kind: 'Tuple', items: [{ kind: 'Byte', value: 1 }, { kind: 'Int', value: 2 }] }, zeroInt, zeroInt],
        T.Tuple(T.Tuple(T.Int, T.Int), T.Int, T.Int),
        [{ kind: 'Tuple', items: [{ kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }] }, zeroInt, zeroInt],
      ),
      true,
    ],
    [
      'nested pair cross-width ((1, (2, 3L)), 0, 0) vs ((1L, (2L, 3)), 0, 0)',
      storedTupleDigestEq(
        T.Tuple(T.Tuple(T.Int, T.Tuple(T.Int, T.Long)), T.Int, T.Int),
        [{ kind: 'Tuple', items: [{ kind: 'Int', value: 1 }, { kind: 'Tuple', items: [{ kind: 'Int', value: 2 }, { kind: 'Long', value: 3n }] }] }, zeroInt, zeroInt],
        T.Tuple(T.Tuple(T.Long, T.Tuple(T.Long, T.Int)), T.Int, T.Int),
        [{ kind: 'Tuple', items: [{ kind: 'Long', value: 1n }, { kind: 'Tuple', items: [{ kind: 'Long', value: 2n }, { kind: 'Int', value: 3 }] }] }, zeroInt, zeroInt],
      ),
      true,
    ],
    [
      'top-level class-strict (1, 0, 0) vs (1L, 0, 0)',
      storedTupleDigestEq(
        T.Tuple(T.Int, T.Int, T.Int),
        [{ kind: 'Int', value: 1 }, zeroInt, zeroInt],
        T.Tuple(T.Long, T.Int, T.Int),
        [{ kind: 'Long', value: 1n }, zeroInt, zeroInt],
      ),
      false,
    ],
    [
      'nested Coll class-strict ((Coll[Int](1), 2), 0, 0) vs ((Coll[Long](1L), 2), 0, 0)',
      storedTupleDigestEq(
        T.Tuple(T.Tuple(T.Coll(T.Int), T.Int), T.Int, T.Int),
        [{ kind: 'Tuple', items: [fromArray(T.Int, [{ kind: 'Int', value: 1 }], true), { kind: 'Int', value: 2 }] }, zeroInt, zeroInt],
        T.Tuple(T.Tuple(T.Coll(T.Long), T.Int), T.Int, T.Int),
        [{ kind: 'Tuple', items: [fromArray(T.Long, [{ kind: 'Long', value: 1n }], true), { kind: 'Int', value: 2 }] }, zeroInt, zeroInt],
      ),
      false,
    ],
  ].flatMap(([label, expr, want]) => [
    { label: `${label} (v0/a2)`, expr: expr as Expr, want: want as boolean, hdr: 0x00, act: 2 },
    { label: `${label} (v3/a3)`, expr: expr as Expr, want: want as boolean, hdr: 0x0b, act: 3 },
  ])

  it.each(storedDigestBoxedCases)('compares stored digest items: $label', ({ expr, want, hdr, act }) => {
    const tree = parseTree(treeBytes(expr, hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: want })
    expect(ctx.jitCost).toBe(114)
  })

  it('compares stored digest Some(1) vs Some(1L) as equal at tree v3', () => {
    const optCross = storedTupleDigestEq(
      T.Tuple(T.Option(T.Int), T.Int, T.Int),
      [{ kind: 'Option', elem: T.Int, value: { kind: 'Int', value: 1 } }, zeroInt, zeroInt],
      T.Tuple(T.Option(T.Long), T.Int, T.Int),
      [{ kind: 'Option', elem: T.Long, value: { kind: 'Long', value: 1n } }, zeroInt, zeroInt],
    )
    const optTree = parseTree(treeBytes(optCross, 0x0b), { activatedVersion: 3 })
    const ctxOpt = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(optTree, ctxOpt)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxOpt.jitCost).toBe(114)
  })

  // Reference identity for Function1 closures inside stored digests and Coll.startsWith/endsWith
  // (JVM CollsOverArrays.scala:44,46,142-154: Objects.deepEquals / BoxesRunTime.equals check `eq` first).
  const intFnTpe = { tag: 'SFunc' as const, args: [T.Int], result: T.Int, tpeParams: [] }
  const makeIdFn = (argId: number): Expr => ({
    tag: 'FuncValue',
    args: [{ id: argId, tpe: T.Int }],
    body: ValUse(argId, T.Int),
  })

  it('treats shared-Coll closure digest as equal (t.updateDigest(c) == t.updateDigest(c))', () => {
    const body = Block(
      [
        ValDef(1, makeIdFn(10)),
        ValDef(2, Coll(intFnTpe, [ValUse(1, intFnTpe)])),
      ],
      EQ(
        MC(100, 15, zeroAvlConst, [ValUse(2, T.Coll(intFnTpe))]),
        MC(100, 15, zeroAvlConst, [ValUse(2, T.Coll(intFnTpe))]),
      ),
    )
    const tree = parseTree(treeBytes(body, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    // Block(2) + ValDef1(5+5) + ValDef2(20+5+5) + 2*(Const(5)+MC(4)+ValUse(5)+updateDigest(40)) + EQ_AvlTree(6) = 156
    expect(ctx.jitCost).toBe(156)
  })

  it('treats distinct Coll(f) digests sharing the same closure instance as equal', () => {
    const body = Block(
      [ValDef(1, makeIdFn(10))],
      EQ(
        MC(100, 15, zeroAvlConst, [Coll(intFnTpe, [ValUse(1, intFnTpe)])]),
        MC(100, 15, zeroAvlConst, [Coll(intFnTpe, [ValUse(1, intFnTpe)])]),
      ),
    )
    const tree = parseTree(treeBytes(body, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Boolean', value: true })
    // Block(2) + ValDef1(5+5) + 2*(Const(5)+MC(4)+Coll(20)+ValUse(5)+updateDigest(40)) + EQ_AvlTree(6) = 166
    expect(ctx.jitCost).toBe(166)
  })

  it('treats shared closure in Coll(f).startsWith(Coll(f)) as equal at tree v3', () => {
    const swBody = Block(
      [ValDef(1, makeIdFn(10))],
      MC(12, 31, Coll(intFnTpe, [ValUse(1, intFnTpe)]), [Coll(intFnTpe, [ValUse(1, intFnTpe)])]),
    )
    const swTree = parseTree(treeBytes(swBody, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(swTree, ctx)).toEqual({ kind: 'Boolean', value: true })
    // Block(2) + ValDef1(5+5) + Coll(20+5) + MC(4) + Coll(20+5) + startsWith(Zip_CostKind: 10+1=11) = 77
    expect(ctx.jitCost).toBe(77)
  })

  it('treats shared closure in Coll(f).endsWith(Coll(f)) as equal at tree v3', () => {
    const ewBody = Block(
      [ValDef(1, makeIdFn(10))],
      MC(12, 32, Coll(intFnTpe, [ValUse(1, intFnTpe)]), [Coll(intFnTpe, [ValUse(1, intFnTpe)])]),
    )
    const ewTree = parseTree(treeBytes(ewBody, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(ewTree, ctx)).toEqual({ kind: 'Boolean', value: true })
    // Block(2) + ValDef1(5+5) + Coll(20+5) + MC(4) + Coll(20+5) + endsWith(Zip_CostKind: 10+1=11) = 77
    expect(ctx.jitCost).toBe(77)
  })

  it('treats two separately evaluated closure literals as unequal in stored digest EQ', () => {
    const digestBody = EQ(
      MC(100, 15, zeroAvlConst, [Coll(intFnTpe, [makeIdFn(10)])]),
      MC(100, 15, zeroAvlConst, [Coll(intFnTpe, [makeIdFn(11)])]),
    )
    const digestTree = parseTree(treeBytes(digestBody, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(digestTree, ctx)).toEqual({ kind: 'Boolean', value: false })
    // 2*(Const(5)+MC(4)+Coll(20)+FuncValue(5)+updateDigest(40)) + EQ_AvlTree(6) = 154
    expect(ctx.jitCost).toBe(154)
  })

  it('treats two separately evaluated closure literals as unequal in Coll.startsWith', () => {
    const swBody = MC(12, 31, Coll(intFnTpe, [makeIdFn(10)]), [Coll(intFnTpe, [makeIdFn(11)])])
    const swTree = parseTree(treeBytes(swBody, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(swTree, ctx)).toEqual({ kind: 'Boolean', value: false })
    // Coll(20+5) + MC(4) + Coll(20+5) + startsWith(Zip_CostKind: 10+1=11) = 65
    expect(ctx.jitCost).toBe(65)
  })
})

describe('Static-type arithmetic dispatch, SUnsignedBigInt checkType gate, and recorded pre-v3 upcast', () => {
  // Source-derived from trees.scala:722-736 & :861-869 (ArithOp.impls has entries only for
  // type codes 2, 3, 4, 5, 6, 9; any other concrete static left type rejects before addCost).
  const nonNumericArithExpr = (): Expr => {
    const emptyBools: Expr = { tag: 'Const', tpe: T.Coll(T.Bool), value: { kind: 'Coll', elem: T.Bool, items: [] } }
    const cRef = ValUse(1, T.Coll(T.Bool))
    const c0 = ByIndex(cRef, int(0))
    const sum = Plus(c0, c0)
    const idxOf = MC(12, 26, emptyBools, [sum, int(0)])
    const body = EQ(idxOf, int(-1))
    const fn: Expr = { tag: 'FuncValue', args: [{ id: 1, tpe: T.Coll(T.Bool) }], body }
    return { tag: 'Apply', func: fn, args: [collInt([1])] }
  }

  it.each([
    { label: 'tree v0 / activated 2', hdr: 0x00, act: 2 },
    { label: 'tree v3 / activated 3', hdr: 0x0b, act: 3 },
  ])('rejects Plus whose static left type is SBoolean before addCost ($label)', ({ hdr, act }) => {
    const tree = parseTree(treeBytes(nonNumericArithExpr(), hdr), { activatedVersion: act })
    const ctx = makeContext({ activatedScriptVersion: act })
    const err = captureEvalError(() => evaluateWith(tree, ctx))
    expect(err.code).toBe('bin-op-not-numeric')
    // Plus cost (15) must NOT be charged before ArithOp.impls lookup fails:
    // FuncValue(5) + Coll(5) + Apply(30) + bind(5) + emptyBools(5) + MC overhead(4)
    // + 2 * (ValUse(5) + Const(5) + ByIndex(30)) = 134
    expect(ctx.jitCost).toBe(134)
  })

  it('accepts Plus on Coll[Int] items inside an applied lambda', () => {
    const honestRef = ValUse(1, T.Coll(T.Int))
    const honestBody = EQ(Plus(ByIndex(honestRef, int(0)), ByIndex(honestRef, int(0))), int(2))
    const honestApply: Expr = {
      tag: 'Apply',
      func: { tag: 'FuncValue', args: [{ id: 1, tpe: T.Coll(T.Int) }], body: honestBody },
      args: [collInt([1])],
    }
    const honestTree = parseTree(treeBytes(honestApply, 0x0b), { activatedVersion: 3 })
    expect(evaluateWith(honestTree, makeContext({ activatedScriptVersion: 3 }))).toEqual({
      kind: 'Boolean',
      value: true,
    })
  })

  it('rejects Plus on a Coll[Boolean] item with bin-op-not-numeric before addCost (trees.scala:722-736, 861-869)', () => {
    const badRef = ValUse(1, T.Coll(T.Bool))
    const badEqBody = EQ(Plus(ByIndex(badRef, int(0)), ByIndex(badRef, int(0))), bool(true))
    const badEqApply: Expr = {
      tag: 'Apply',
      func: { tag: 'FuncValue', args: [{ id: 1, tpe: T.Coll(T.Bool) }], body: badEqBody },
      args: [collInt([1])],
    }
    const badEqTree = parseTree(treeBytes(badEqApply, 0x0b), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(badEqTree, ctx)).code)
      .toBe('bin-op-not-numeric')
    // FuncValue(5) + Coll(5) + Apply(30) + bind(5) + 2*(ValUse(5) + Const(5) + ByIndex(30)) = 125; Plus(15) NOT charged
    expect(ctx.jitCost).toBe(125)
  })

  it('rejects SUnsignedBigInt in assertCheckedValue below treeVersion 3 (SType.scala:194, :212)', () => {
    const valUseUbi: Expr = ValUse(1, { tag: 'SUnsignedBigInt' })
    const envOk = Env.empty().extend(1, { kind: 'UnsignedBigInt', value: 7n })
    expect(captureEvalError(() => evalExpr(valUseUbi, envOk, makeContext({ treeVersion: 2, activatedScriptVersion: 3 }))).code)
      .toBe('unsupported-value-type')
  })

  it('accepts SUnsignedBigInt in assertCheckedValue at treeVersion 3 (SType.scala:194)', () => {
    const valUseUbi: Expr = ValUse(1, { tag: 'SUnsignedBigInt' })
    const envOk = Env.empty().extend(1, { kind: 'UnsignedBigInt', value: 7n })
    expect(evalExpr(valUseUbi, envOk, makeContext({ treeVersion: 3, activatedScriptVersion: 3 })))
      .toEqual({ kind: 'UnsignedBigInt', value: 7n })
  })

  it('honors recordedRelationUpcast on pre-v3 EQ when left was substituted with own SAny', () => {
    // Models a pre-v3 EQ whose parse wrapped the narrower left operand in Upcast(_, SInt)
    // and whose left operand later became ergots own SAny with a runtime Int value:
    // the recorded Upcast still runs and charges its 10 cost (SigmaBuilder.scala:674-683).
    const ownSAnyLeft: Expr = ValUse(1, { tag: 'SAny' })
    const eqRecorded = EQ(ownSAnyLeft, int(7))
    recordRelationUpcast(eqRecorded, 'left')
    const eqUnrecorded = EQ(ownSAnyLeft, int(7))

    const env = Env.empty().extend(1, { kind: 'Int', value: 7 })
    const ctxRec = makeContext({ treeVersion: 0, activatedScriptVersion: 2 })
    const ctxUnrec = makeContext({ treeVersion: 0, activatedScriptVersion: 2 })
    expect(evalExpr(eqRecorded, env, ctxRec)).toEqual({ kind: 'Boolean', value: true })
    expect(evalExpr(eqUnrecorded, env, ctxUnrec)).toEqual({ kind: 'Boolean', value: true })
    expect(ctxRec.jitCost - ctxUnrec.jitCost).toBe(10)
  })

  it('falls back to runtime widening when recordedRelationUpcast has an unreadable right operand type', () => {
    // Direct MIR control: v0 LT(Int 5, If(false, Filter(ByIndex(Tuple(1, 2), 0), _ => true), 7L))
    // with recorded left upcast: right's exprTpe throws (ByIndex on Tuple), so the planner takes
    // the own-sany-fallback path and applies the pre-v3 upcast on the runtime values.
    const badTrueBranch: Expr = {
      tag: 'Filter',
      input: {
        tag: 'ByIndex',
        input: { tag: 'Tuple', items: [int(1), int(2)] },
        index: int(0),
        default: null,
      },
      condition: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SInt' } }],
        body: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
      },
    }
    const ltExpr: Expr = {
      tag: 'BinOp',
      op: { kind: 'Relation', op: 'Lt' },
      left: int(5),
      right: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: badTrueBranch,
        falseBranch: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 7n } },
      },
    }
    recordRelationUpcast(ltExpr, 'left')
    const ctx = makeContext({ treeVersion: 0, activatedScriptVersion: 2 })
    expect(evalExpr(ltExpr, Env.empty(), ctx)).toEqual({ kind: 'Boolean', value: true })
    // Int(5) + Upcast(10) + If(10) + Bool(5) + Long(5) + LT(20) = 55
    expect(ctx.jitCost).toBe(55)
  })
})
