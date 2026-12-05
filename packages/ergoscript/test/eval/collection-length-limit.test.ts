import { describe, expect, it } from 'vitest'
import { evaluateWith } from '../../src/eval/evaluate'
import { evalExpr } from '../../src/eval/eval'
import { Env } from '../../src/eval/env'
import { makeContext } from '../../src/eval/eval-context'
import { byteColl, collOverArray, flatMapped, MAX_ARRAY_LENGTH } from '../../src/eval/_coll'
import type { Expr, SType, SValue } from '../../src/mir/types'
import { parseTree } from '../../src/wire/ergo-tree'
import { captureEvalError, hexToBytes } from '../_helpers'

function parseV5(hex: string) {
  return parseTree(hexToBytes(hex), { activatedVersion: 2 })
}

describe('Collection length and dispatch at activated version 2', () => {
  it('rejects Coll.append at method dispatch', () => {
    // SANTA 889e518, eval/v5/authored/Coll.append_length_limit.json,
    // append-method-bytes-50000+50000-v0-a2#0: errored (NoSuchMethodException).
    const tree = parseV5('00b1d811d6010e0101d602b372017201d603b372027202d604b372037203d605b372047204d606b372057205d607b372067206d608b372077207d609b372087208d60ab372097209d60bb3720a720ad60cb3720b720bd60db3720c720cd60eb3720d720dd60fb3720e720ed610b3720f720fd611b372107210dc0c09b47211040004a08d0601b47211040004a08d06')
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-eval-node')
  })

  it('rejects SigmaProp.propBytes at property dispatch', () => {
    // SANTA 889e518, eval/v5/authored/SigmaProp.propBytes_length_limit.json,
    // grow-propBytes-method-and-k9-v0-a2#0: errored (NoSuchMethodException).
    const tree = parseV5('00b1d809d60108cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798d602ea0272017201d603ea0272027202d604ea0272037203d605ea0272047204d606ea0272057205d607ea0272067206d608ea0272077207d609ea0272087208db08017209')
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-eval-node')
  })

  it('evaluates the MethodCall receiver before charging the 4-unit call overhead', () => {
    // JVM values.scala:1361-1363 (sigma-state v6.0.7): obj is evaluated before
    // charging MethodCall overhead (4). With jitCostLimit = 5, an unbound ValUse
    // receiver (cost 5) fails with 'val-use-unbound' rather than 'cost-limit-exceeded'.
    const mc: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 20,
      explicitTypeArgs: {},
      obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SColl', elem: { tag: 'SInt' } } },
      args: [
        { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
        { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
      ],
    }
    const ctxMc = makeContext({ activatedScriptVersion: 2, jitCostLimit: 5 })
    expect(captureEvalError(() => evalExpr(mc, Env.empty(), ctxMc)).code).toBe('val-use-unbound')
    expect(ctxMc.jitCost).toBe(5)
  })

  it('evaluates the PropertyCall receiver before charging the 4-unit call overhead', () => {
    // JVM values.scala:1351,1361-1363 (sigma-state v6.0.7): PropertyCall shares MethodCall.eval.
    const pc: Expr = {
      tag: 'PropertyCall',
      typeId: 100,
      methodId: 1,
      explicitTypeArgs: {},
      obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAvlTree' } },
    }
    const ctxPc = makeContext({ activatedScriptVersion: 2, jitCostLimit: 5 })
    expect(captureEvalError(() => evalExpr(pc, Env.empty(), ctxPc)).code).toBe('val-use-unbound')
    expect(ctxPc.jitCost).toBe(5)
  })

  it('rejects an oversized flatMap result before charging for its output', () => {
    // SANTA 889e518, eval/v5/authored/Coll.flatMap_length_limit.json,
    // grow-flatMap-bytes-50001x2-v0-a2#1: errored (100002 items).
    // jitCostLimit: 1_800_000 is this test's device to pin that construction's
    // length refusal fires before flatMap's output-length charge (methods.scala:1004-1008).
    const tree = parseV5('00b1d811d6010e0101d602b372017201d603b372027202d604b372037203d605b372047204d606b372057205d607b372067206d608b372077207d609b372087208d60ab372097209d60bb3720a720ad60cb3720b720bd60db3720c720cd60eb3720d720dd60fb3720e720ed610b3720f720fd611b372107210dc0c0fb47211040004a28d0601d901280283020272287228')
    const ctx = makeContext({ activatedScriptVersion: 2, jitCostLimit: 1_800_000 })
    expect(captureEvalError(() => evaluateWith(tree, ctx))).toMatchObject({
      code: 'coll-length-limit-exceeded',
      message: 'Cannot create collection with size 100002 greater than 100000',
    })
  })

  it('rejects a shared-part flatMap fan-out without allocating an oversized array', () => {
    // SANTA 889e518, eval/v5/authored/Coll.flatMap_length_limit.json,
    // fan-fan-bytes-65536x64-v0-a2#138: errored (4194304 items > 100000).
    const tree = parseV5('00b1d812d6010e0101d602b372017201d603b372027202d604b372037203d605b372047204d606b372057205d607b372067206d608b372077207d609b372087208d60ab372097209d60bb3720a720ad60cb3720b720bd60db3720c720cd60eb3720d720dd60fb3720e720ed610b3720f720fd611b372107210d612b472110400048001dc0c0f721101d90128027212')
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(captureEvalError(() => evaluateWith(tree, ctx))).toMatchObject({
      code: 'coll-length-limit-exceeded',
      message: 'Cannot create collection with size 4194304 greater than 100000',
    })
  })

  it('throws length limit on the non-pair left side before inspecting nested right-side pairs', () => {
    // JVM CollsOverArrays.scala:205-215, Colls.scala:349-350: fromBoxedPairs stores
    // top-level components into Array[A] and Array[B], then builds ls before rs.
    // For (Int, (Box, Int)), ls is a non-pair Int leaf and fails the 100,000 limit
    // before rs unpacks the nested (Box, Int) side holding a GroupElement.
    const innerPair: SType = { tag: 'STuple', items: [{ tag: 'SBox' }, { tag: 'SInt' }] }
    const outerPair: SType = { tag: 'STuple', items: [{ tag: 'SInt' }, innerPair] }
    const badRightItem: SValue = {
      kind: 'Tuple',
      items: [
        { kind: 'Int', value: 1 },
        { kind: 'Tuple', items: [{ kind: 'GroupElement', value: new Uint8Array(33) }, { kind: 'Int', value: 2 }] },
      ],
    }
    const part = collOverArray(outerPair, Array.from({ length: 1_000 }, () => badRightItem))
    const parts = Array.from({ length: 101 }, () => part)
    const receiver = byteColl(new Uint8Array(1), true)
    expect(captureEvalError(() => flatMapped(receiver, outerPair, parts))).toMatchObject({
      code: 'coll-length-limit-exceeded',
      message: `Cannot create collection with size 101000 greater than ${MAX_ARRAY_LENGTH}`,
    })
  })

  it('enforces the 100000-item boundary in byteColl', () => {
    // JVM CollsOverArrays.scala:11-17, package.scala:7 (MaxArrayLength = 100000).
    expect(byteColl(new Uint8Array(MAX_ARRAY_LENGTH), true).items.length).toBe(MAX_ARRAY_LENGTH)
    expect(captureEvalError(() => byteColl(new Uint8Array(MAX_ARRAY_LENGTH + 1), true))).toMatchObject({
      code: 'coll-length-limit-exceeded',
      message: `Cannot create collection with size ${MAX_ARRAY_LENGTH + 1} greater than ${MAX_ARRAY_LENGTH}`,
    })
  })

  it('charges for a flatMap result of exactly 100000 items', () => {
    // SANTA 889e518, eval/v5/authored/Coll.flatMap_length_limit.json,
    // grow-flatMap-bytes-50000x2-v0-a2#0: Int(100000) at cost 1879321.
    const tree = parseV5('00b1d811d6010e0101d602b372017201d603b372027202d604b372037203d605b372047204d606b372057205d607b372067206d608b372077207d609b372087208d60ab372097209d60bb3720a720ad60cb3720b720bd60db3720c720cd60eb3720d720dd60fb3720e720ed610b3720f720fd611b372107210dc0c0fb47211040004a08d0601d901280283020272287228')
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 100_000 })
    expect(ctx.jitCost).toBe(1_879_321)
  })

  it('keeps 100000 bytes through Global.xor', () => {
    // SANTA 889e518, eval/v5/authored/Coll.length_kept_at_limit.json,
    // keep-xorMethod-bytes-v0-a2#91: Int(100000) at cost 10290.
    const tree = parseV5('00b1d811d6010e0101d602b372017201d603b372027202d604b372037203d605b372047204d606b372057205d607b372067206d608b372077207d609b372087208d60ab372097209d60bb3720a720ad60cb3720b720bd60db3720c720cd60eb3720d720dd60fb3720e720ed610b3720f720fd611b372107210dc6a02dd02b37211b47211040004c09a04b37211b47211040004c09a04')
    const ctx = makeContext({ activatedScriptVersion: 2 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 100_000 })
    expect(ctx.jitCost).toBe(10_290)
  })
})
