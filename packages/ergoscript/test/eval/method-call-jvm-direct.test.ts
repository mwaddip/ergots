/**
 * JVM-direct MethodCall and PropertyCall forms.
 *
 * These vectors exercise calls that sigma-state 6.0.7 evaluates through
 * MethodCall.eval rather than through the dedicated ErgoTree node emitted by
 * the compiler. Each test names the SANTA entry and corpus commit that fixes
 * the byte sequence and expected outcome.
 */

import { describe, expect, it } from 'vitest'

import { evalExpr } from '../../src/eval/eval'
import { Env } from '../../src/eval/env'
import { makeContext } from '../../src/eval/eval-context'
import type { EvalOpts } from '../../src/eval/eval-context'
import { evaluateWith } from '../../src/eval/evaluate'
import { methodSignature, resolveMethodCallType } from '../../src/mir/method-signatures'
import { NOTYPE_JVM, SANY_JVM } from '../../src/mir/types'
import type { Expr, ParsedErgoTree } from '../../src/mir/types'
import { serializeTree } from '../../src/wire/ergo-tree'
import {
  captureEvalError,
  hexToBytes,
  parseParsedTree,
  synthesizeStubBox,
  withoutClass,
} from '../_helpers'

function run(hex: string, opts: EvalOpts = {}) {
  const tree = parseParsedTree(hexToBytes(hex))
  const ctx = makeContext({ constants: tree.constants, ...opts })
  const value = evaluateWith(tree, ctx)
  return { value: withoutClass(value), cost: ctx.jitCost }
}

function runError(hex: string, opts: EvalOpts = {}) {
  const tree = parseParsedTree(hexToBytes(hex))
  const ctx = makeContext({ constants: tree.constants, ...opts })
  const err = captureEvalError(() => evaluateWith(tree, ctx))
  return { code: err.code, cost: ctx.jitCost }
}

function runTreeV3Error(body: Expr) {
  const tree: ParsedErgoTree = {
    header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
    constantTypes: [],
    constants: [],
    body,
  }
  const parsed = parseParsedTree(serializeTree(tree))
  const ctx = makeContext({ constants: parsed.constants, activatedScriptVersion: 3 })
  const err = captureEvalError(() => evaluateWith(parsed, ctx))
  return { code: err.code, cost: ctx.jitCost }
}

const COLL_INT_123: Expr = {
  tag: 'Const',
  tpe: { tag: 'SColl', elem: { tag: 'SInt' } },
  value: {
    kind: 'Coll',
    elem: { tag: 'SInt' },
    items: [{ kind: 'Int', value: 0 }, { kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }],
  },
}

describe('MethodCall reflective primitive widening', () => {
  it('widens Byte to Int for SCollection.apply', () => {
    // SANTA vectors/eval/v5/authored/MethodCall.argument_widening.json,
    // w1d-accept#2 at 889e518: Int(1), cost 44.
    expect(run('00dc0c0a1003000204010201')).toEqual({
      value: { kind: 'Int', value: 1 },
      cost: 44,
    })
  })

  it('widens Short to Int for SCollection.apply', () => {
    // SANTA vectors/eval/v5/authored/MethodCall.argument_widening.json,
    // w1s-accept#3 at 889e518: Int(1), cost 59.
    expect(run('00dc0c0a10030002040195010004020302')).toEqual({
      value: { kind: 'Int', value: 1 },
      cost: 59,
    })
  })

  it('widens Byte to Short for SContext.getVarFromInput', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w10-accept#27 at 889e518: None, cost 40.
    const result = run('0b0fdc650cfe0295010003000200020104')
    expect(result.value).toMatchObject({ kind: 'Option', value: null })
    expect(result.cost).toBe(40)
  })

  it('widens Int to Long for SGlobal.decodeNbits', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w7-accept#18 at 889e518: BigInt(0), cost 79.
    expect(run('0b0cdc6a07dd0195010005020402')).toEqual({
      value: { kind: 'BigInt', value: 0n },
      cost: 79,
    })
  })

  it('widens Byte to Long for SGlobal.decodeNbits', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w7b-accept#19 at 889e518: BigInt(0), cost 64.
    expect(run('0b07dc6a07dd010201')).toEqual({ value: { kind: 'BigInt', value: 0n }, cost: 64 })
  })

  it('rejects a Long at an Int parameter', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w1n-errored#4 at 889e518: evaluation error.
    expect(runError('0b10dc0c0a10030002040195010004020502').code).toBe('coll-by-index-index-not-int')
  })

  it('keeps the unresolved static result of apply with a Byte index', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // q3-errored#35 at 889e518: equality rejects the unresolved result type.
    expect(runError('0b18d193dc0c0a1003000204010201dc0c0a1003000204010201').code)
      .toBe('unsupported-value-type')
  })

  it('widens Byte to Int for SCollection.get (12:33)', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w3-accept#9 at 889e518: Some(Int(1)), cost 59.
    expect(run('0b10dc0c2110030002040195010004020201')).toEqual({
      value: { kind: 'Option', elem: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
      cost: 59,
    })
  })

  it('widens Byte to Int for SCollection.indexOf (12:26)', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w4-accept#11 at 889e518: Int(1), cost 70.
    expect(run('0b12dc0c1a100300020402040295010004000200')).toEqual({
      value: { kind: 'Int', value: 1 },
      cost: 70,
    })
  })

  it('widens Byte to Int for SCollection.patch (12:19) from index', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w5a-accept#13 at 889e518: Coll[Int](7, 1, 2), cost 71.
    expect(run('0b15dc0c131003000204039501000400020010010e0402')).toEqual({
      value: {
        kind: 'Coll',
        elem: { tag: 'SInt' },
        items: [{ kind: 'Int', value: 7 }, { kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }],
      },
      cost: 71,
    })
  })

  it('widens Short to Int for SCollection.patch (12:19) replaced count', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w5b-accept#14 at 889e518: Coll[Int](7, 1, 2), cost 71.
    expect(run('0b15dc0c13100300020403040010010e95010004020302')).toEqual({
      value: {
        kind: 'Coll',
        elem: { tag: 'SInt' },
        items: [{ kind: 'Int', value: 7 }, { kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }],
      },
      cost: 71,
    })
  })

  it('widens Short to Int for SCollection.updated (12:20)', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w6-accept#16 at 889e518: Coll[Int](7, 1, 2), cost 55.
    expect(run('0b12dc0c1410030002040295010004000300040e')).toEqual({
      value: {
        kind: 'Coll',
        elem: { tag: 'SInt' },
        items: [{ kind: 'Int', value: 7 }, { kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }],
      },
      cost: 55,
    })
  })

  it('widens Byte to Int for SBox.getReg (99:19)', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w9-accept#24 at 889e518: Some(Long(1000000)), cost 84.
    const selfBox = { ...synthesizeStubBox(), value: 1000000n }
    expect(run('0b0ddc6313a7019501000400020005', { selfBox, inputs: [selfBox] })).toEqual({
      value: { kind: 'Option', elem: { tag: 'SLong' }, value: { kind: 'Long', value: 1000000n } },
      cost: 84,
    })
  })

  it('widens Byte to Int for SGlobal.powHit (106:8)', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w8a-accept#21 at 889e518: UnsignedBigInt(96566879392494624156397952267128259866519712759229477849069774825406061952798), cost 780.
    expect(run('0b22dc6a08dd05950100044002200e01010e0800000000000000010e0400000001048010')).toEqual({
      value: {
        kind: 'UnsignedBigInt',
        value: 96566879392494624156397952267128259866519712759229477849069774825406061952798n,
      },
      cost: 780,
    })
  })

  it('rejects non-Int collection items in SCollection.updateMany without widening', () => {
    // SANTA vectors/eval/v5/authored/MethodCall.argument_widening.json,
    // x5-errored#15 at 889e518: collection elements are never reflectively widened.
    expect(runError('00dc0c151003000204029501001001000e010010010e').code).toBe('method-call-type-mismatch')
  })

  it('rejects a Short at SAvlTree.updateOperations with method-call-type-mismatch', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // x4-errored#31 at 889e518: evaluation error (Short does not widen to Byte).
    expect(runError('0b33db6402dc6408640000000000000000000000000000000000000000000000000000000000000000000720000195010002010302').code)
      .toBe('method-call-type-mismatch')
  })

  it('rejects a non-Coll at SAvlTree.updateDigest with method-call-type-mismatch', () => {
    // SANTA vectors/eval/v5/authored/MethodCall.argument_widening.json,
    // u1-errored#32 at 889e518: evaluation error.
    expect(runError('00db6403dc640f64000000000000000000000000000000000000000000000000000000000000000000072000019501000e21010101010101010101010101010101010101010101010101010101010101010101d10101').code)
      .toBe('method-call-type-mismatch')
  })
})

describe('PropertyCall arity on multi-argument Coll methods', () => {
  it('rejects PropertyCall to SCollection.getOrElse (12:2) with method-call-type-mismatch after overhead', () => {
    // Source-derived from PropertyCallSerializer.scala:30-52 & values.scala:1383-1391:
    // zero arguments fail reflected invocation after receiver (5) + overhead (4) = 9.
    const pc: Expr = { tag: 'PropertyCall', typeId: 12, methodId: 2, explicitTypeArgs: {}, obj: COLL_INT_123 }
    expect(runTreeV3Error(pc)).toEqual({ code: 'method-call-type-mismatch', cost: 9 })
  })

  it('rejects PropertyCall to SCollection.map (12:3) with method-call-type-mismatch after overhead', () => {
    const pc: Expr = { tag: 'PropertyCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: COLL_INT_123 }
    expect(runTreeV3Error(pc)).toEqual({ code: 'method-call-type-mismatch', cost: 9 })
  })
})

describe('Unspecialised type-variable preservation and MapCollection range check', () => {
  it('keeps the unresolved static result of SCollection.get (12:33) with a Byte index', () => {
    // Source-derived from JVM SMethod.specializeFor / MethodCall.eval (c.get(1.toByte).get == c.get(1.toByte).get):
    // unifyTypes fails on Byte vs Int, leaving Option[IV] -> OptionGet returns IV -> EQ rejects STypeVar.
    const getCall: Expr = {
      tag: 'OptionGet',
      input: {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 33,
        explicitTypeArgs: {},
        obj: COLL_INT_123,
        args: [{ tag: 'Const', tpe: { tag: 'SByte' }, value: { kind: 'Byte', value: 1 } }],
      },
    }
    const expr: Expr = { tag: 'BinOp', op: { kind: 'Relation', op: 'Eq' }, left: getCall, right: getCall }
    expect(runTreeV3Error(expr).code).toBe('unsupported-value-type')
  })

  it('keeps the unresolved static result of SCollection.patch (12:19) with a Byte index', () => {
    // Source-derived from JVM SMethod.specializeFor / ArithOp.eval (c.patch(0.toByte, c, 1)(0) + 1):
    // unifyTypes fails on Byte vs Int, leaving Coll[IV] -> ByIndex returns IV -> ArithOp rejects STypeVar.
    const patchCall: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 19,
      explicitTypeArgs: {},
      obj: COLL_INT_123,
      args: [
        { tag: 'Const', tpe: { tag: 'SByte' }, value: { kind: 'Byte', value: 0 } },
        COLL_INT_123,
        { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
      ],
    }
    const expr: Expr = {
      tag: 'BinOp',
      op: { kind: 'Arith', op: 'Plus' },
      left: { tag: 'ByIndex', input: patchCall, index: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }, default: null },
      right: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
    }
    expect(runTreeV3Error(expr).code).toBe('bin-op-not-numeric')
  })

  it('keeps the unresolved static result of SCollection.updated (12:20) with a Short index', () => {
    // Source-derived from JVM SMethod.specializeFor / ArithOp.eval (c.updated(0.toShort, 9)(0) + 1):
    // unifyTypes fails on Short vs Int, leaving Coll[IV] -> ByIndex returns IV -> ArithOp rejects STypeVar.
    const updatedCall: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 20,
      explicitTypeArgs: {},
      obj: COLL_INT_123,
      args: [
        { tag: 'Const', tpe: { tag: 'SShort' }, value: { kind: 'Short', value: 0 } },
        { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 9 } },
      ],
    }
    const expr: Expr = {
      tag: 'BinOp',
      op: { kind: 'Arith', op: 'Plus' },
      left: { tag: 'ByIndex', input: updatedCall, index: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }, default: null },
      right: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
    }
    expect(runTreeV3Error(expr).code).toBe('bin-op-not-numeric')
  })

  it.each([
    ['non-empty input', [{ kind: 'Int' as const, value: 1 }, { kind: 'Int' as const, value: 2 }]],
    ['empty input', []],
  ])('rejects opcode MapCollection whose range contains a nested type variable (%s) before charging Map cost', (_label, items) => {
    // Source-derived from transformers.scala:40-45 & Evaluation.scala:49,54-55:
    // Coll(...).map(_ => c.patch(1.toByte, c, 0)) has range Coll[IV]; stypeToRType recurses and fails.
    const patchBody: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 19,
      explicitTypeArgs: {},
      obj: COLL_INT_123,
      args: [
        { tag: 'Const', tpe: { tag: 'SByte' }, value: { kind: 'Byte', value: 1 } },
        COLL_INT_123,
        { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
      ],
    }
    const mapExpr: Expr = {
      tag: 'Map',
      input: {
        tag: 'Const',
        tpe: { tag: 'SColl', elem: { tag: 'SInt' } },
        value: { kind: 'Coll', elem: { tag: 'SInt' }, items },
      },
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SInt' } }],
        body: patchBody,
      },
    }
    const res = runTreeV3Error(mapExpr)
    expect(res.code).toBe('unsupported-value-type')
    // Const(5) + FuncValue(5) = 10; MapCollection outer cost (20) must NOT be charged.
    expect(res.cost).toBe(10)
  })

  it('rejects arithmetic over an unspecialised SCollection.patch element type', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.unspecialised_call_names_v6.json,
    // rows-nested2-recv-plus-Coll-T-patch-apply#103 at 889e518: evaluation error.
    expect(runError('0b269adc0c0adc0c13950100b283000c670154040000100306020403040010011204020104000402').code)
      .toBe('bin-op-not-numeric')
  })

  it('rejects arithmetic over an unspecialised SCollection.updated element type', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.unspecialised_call_names_v6.json,
    // rows-nested2-recv-plus-Coll-T-updated-0-9-apply#85 at 889e518: evaluation error.
    expect(runError('0b239adc0c0adc0c14950100b283000c670154040000100306020402040004120104000402').code)
      .toBe('bin-op-not-numeric')
  })
})

describe('SCollection.size PropertyCall / MethodCall', () => {
  it('charges the size property and call overhead', () => {
    // SANTA vectors/eval/v6/authored/Coll.methodcall_v5_ids.json,
    // size-accept#0 at 889e518: Int(2), cost 48.
    expect(run('0b0adb0c0183020404020404')).toEqual({ value: { kind: 'Int', value: 2 }, cost: 48 })
  })

  it('rejects SCollection.size on a non-Coll receiver after charging SizeOf (14)', () => {
    // Source-derived from JVM SCollection.sizeMethod (methods.scala:821-822).
    const badRecv: Expr = {
      tag: 'MethodCall', typeId: 12, methodId: 1, explicitTypeArgs: {},
      obj: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
      args: [],
    }
    const ctxRecv = makeContext({})
    expect(captureEvalError(() => evalExpr(badRecv, Env.empty(), ctxRecv)).code).toBe('method-call-type-mismatch')
    expect(ctxRecv.jitCost).toBe(23) // 5 (const) + 4 (call) + 14 (SizeOf)
  })

  it('rejects SCollection.size with extra arguments after charging SizeOf (14)', () => {
    // Source-derived from JVM SCollection.sizeMethod (methods.scala:821-822).
    const extraArg: Expr = {
      tag: 'MethodCall', typeId: 12, methodId: 1, explicitTypeArgs: {},
      obj: { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: { kind: 'Coll', elem: { tag: 'SInt' }, items: [] } },
      args: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }],
    }
    const ctxArg = makeContext({})
    expect(captureEvalError(() => evalExpr(extraArg, Env.empty(), ctxArg)).code).toBe('method-call-type-mismatch')
    expect(ctxArg.jitCost).toBe(28) // 5 + 4 + 5 + 14
  })
})

describe('SCollection.getOrElse MethodCall', () => {
  it('returns a mismatched default from a generic primitive collection', () => {
    // SANTA vectors/eval/v6/authored/Coll.specialisation_getorelse.json,
    // bool_concrete_int_default_oob-accept#2 at 889e518: Int(1), cost 79.
    expect(run('0b0bdc0c0285030502040a0402')).toEqual({
      value: { kind: 'Int', value: 1 },
      cost: 79,
    })
  })

  it('rejects a mismatched default before indexing a specialised collection', () => {
    // SANTA vectors/eval/v6/authored/Coll.specialisation_getorelse.json,
    // bool_constant_int_default_in_range-errored#1 at 889e518: evaluation error.
    expect(runError('0b0bdc0c020d03050204000402').code).toBe('coll-class-cast')
  })

  it('rejects a non-pair default through the PairOfCols bridge', () => {
    // SANTA vectors/eval/v6/authored/Coll.pair_shape_map.json,
    // paircols_const_bool_default_oob-errored#0 at 889e518: evaluation error.
    expect(runError('0b0fdc0c020c58020204060802040a0101').code).toBe('coll-class-cast')
  })

  it('widens a Byte index to Int via JVM reflective invocation', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.argument_widening_v6.json,
    // w2-accept#6 at 889e518: Int(1), cost 64.
    expect(run('0b12dc0c0210030002040295010004020201040e')).toEqual({
      value: { kind: 'Int', value: 1 },
      cost: 64,
    })
  })
})

describe('SCollection.map MethodCall', () => {
  it('maps each item with the JVM method-call cost', () => {
    // SANTA vectors/eval/v6/authored/Coll.methodcall_v5_ids.json,
    // map-accept#3 at 889e518: Coll[Int](2, 3), cost 120.
    expect(run('0b14dc0c038302040402040401d90101049a72010402')).toEqual({
      value: {
        kind: 'Coll',
        elem: { tag: 'SInt' },
        items: [
          { kind: 'Int', value: 2 },
          { kind: 'Int', value: 3 },
        ],
      },
      cost: 120,
    })
  })

  it('keeps the mapped element type when zip truncates to an empty collection', () => {
    // SANTA vectors/eval/v6/authored/Coll.zip_unequal_sides_v6.json,
    // zip-rs-empty-map.method-v0-a3#21 at 889e518: empty Coll[Int], cost 55.
    expect(run('00dc0c03dc0c1d100302040601110001d9010140058c720101')).toEqual({
      value: { kind: 'Coll', elem: { tag: 'SInt' }, items: [] },
      cost: 55,
    })
  })

  it('preserves the plain pair-array shape produced by PairOfCols.map', () => {
    // SANTA vectors/eval/v6/authored/Coll.pair_shape_map.json,
    // mapped_pair_bool_default_oob-accept#2 at 889e518: Boolean(true), cost 99.
    expect(run('0b19dc0c02dc0c030c58020204060801d9010158720102040a0101')).toEqual({
      value: { kind: 'Boolean', value: true },
      cost: 99,
    })
  })

  it('rejects SCollection.map with an unresolved result type variable before costing', () => {
    const expr: Expr = {
      tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {},
      obj: { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: { kind: 'Coll', elem: { tag: 'SInt' }, items: [] } },
      args: [{
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SInt' } }],
        body: { tag: 'ValUse', valId: 1, tpe: { tag: 'STypeVar', name: 'OV' } },
      }],
    }
    const ctx = makeContext({})
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('unsupported-value-type')
    expect(ctx.jitCost).toBe(14) // 5 (coll const) + 4 (call) + 5 (func const); MapCollection cost not charged
  })
})

describe('SContext PropertyCall return types', () => {
  it('evaluates a zero-argument MethodCall below tree v3', () => {
    // SANTA vectors/eval/v5/authored/Context.method_call_no_args.json,
    // h-method-call#4 at 889e518: Int(0), cost 31.
    expect(run('00dc6506fe00', { height: 0 })).toEqual({ value: { kind: 'Int', value: 0 }, cost: 31 })
  })

  it.each([
    ['INPUTS', 4, 10],
    ['OUTPUTS', 5, 10],
    ['HEIGHT', 6, 26],
    ['SELF', 7, 10],
  ] as const)('rejects SContext.%s (101:%i) with non-empty arguments', (_name, methodId, fixedCost) => {
    const selfBox = synthesizeStubBox()
    const expr: Expr = {
      tag: 'MethodCall', typeId: 101, methodId, explicitTypeArgs: {},
      obj: { tag: 'Context' },
      args: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }],
    }
    const ctx = makeContext({ selfBox, inputs: [selfBox], outputs: [], height: 0 })
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('method-call-type-mismatch')
    // 1 (Context) + 4 (call) + 5 (arg) + fixedCost
    expect(ctx.jitCost).toBe(10 + fixedCost)
  })

  it('types INPUTS like the dedicated INPUTS node', () => {
    // SANTA vectors/eval/v5/authored/Context.property_call_forms.json,
    // inputs-propertycall-eq-node-accept-t0#10 at 889e518: Boolean(true), cost 46.
    const selfBox = synthesizeStubBox()
    expect(run('0093db6504fea4', { selfBox, inputs: [selfBox] })).toEqual({
      value: { kind: 'Boolean', value: true },
      cost: 46,
    })
  })

  it('types SELF like the dedicated SELF node', () => {
    // SANTA vectors/eval/v5/authored/Context.property_call_forms.json,
    // self-propertycall-eq-node-accept-t0#13 at 889e518: Boolean(true), cost 31.
    const selfBox = synthesizeStubBox()
    expect(run('0093db6507fea7', { selfBox, inputs: [selfBox] })).toEqual({
      value: { kind: 'Boolean', value: true },
      cost: 31,
    })
  })
})

describe('SCollection.apply return type', () => {
  it('keeps the JVM SAny type for an item fetched from a non-pair tuple', () => {
    // SANTA vectors/eval/v6/authored/Tuple.non_pair_value_gates.json,
    // plus_method_left_any-errored#5 at 889e518: evaluation error.
    expect(runError('0b109adc0c0a480404040204060104000402').code).toBe('bin-op-not-numeric')
  })
})

const unsupportedMethodCases: ReadonlyArray<{
  source: string
  hex: string
  selfBox?: true
  expectedCost?: number
}> = [
  {
    source: 'vectors/eval/v6/authored/Coll.methodcall_v5_ids.json exists-errored#5 at 889e518',
    hex: '0b14dc0c048302040402040401d90101049172010402',
  },
  {
    source: 'vectors/eval/v6/authored/Coll.methodcall_v5_ids.json forall-errored#6 at 889e518',
    hex: '0b14dc0c068302040402040401d90101049172010400',
  },
  {
    source: 'vectors/eval/v6/authored/Coll.methodcall_v5_ids.json slice-errored#7 at 889e518',
    hex: '0b11dc0c078303040402040404060204020406',
  },
  {
    source: 'vectors/eval/v6/authored/Coll.methodcall_v5_ids.json filter-errored#8 at 889e518',
    hex: '0b14dc0c088302040402040401d90101049172010402',
  },
  {
    source: 'vectors/eval/v6/authored/Coll.methodcall_v5_ids.json append-errored#9 at 889e518',
    hex: '0b0edc0c098301040402018301040404',
  },
  {
    source: 'vectors/eval/v6/authored/Coll.methodcall_v5_ids.json fold-pair-op-errored#11 at 889e518',
    hex: '0b1adc0c0583020404020404020400d90101589a8c7201018c720102',
  },
  {
    source: 'vectors/eval/v6/authored/Numeric.methodcall_ids.json int-tobyte-id1-errored#0 at 889e518',
    hex: '0b05db04010402',
  },
  {
    source: 'vectors/eval/v6/authored/Numeric.methodcall_ids.json int-tobigint-id5-errored#1 at 889e518',
    hex: '0b05db04050402',
  },
  {
    source: 'vectors/eval/v6/authored/SigmaProp.methodcall_ids.json propbytes-propertycall-errored#0 at 889e518',
    hex: '0b0bd191b1db0801d101010400',
  },
  {
    source: 'vectors/eval/v6/authored/SigmaProp.methodcall_ids.json isproven-propertycall-errored#1 at 889e518',
    hex: '0b07d1db0802d10101',
  },
  {
    source: 'vectors/eval/v6/authored/MethodCall.v5_methods_missing_in_rust.json box_r0_is_defined-errored#2 at 889e518',
    hex: '0b05e6db6309a7',
    selfBox: true,
    // ergots charges OptionIsDefined(10) before evaluating SELF.R0 (10 + 4 + 50 = 64; JVM evaluates input first).
    expectedCost: 74,
  },
  {
    source: 'vectors/eval/v6/authored/MethodCall.v5_methods_missing_in_rust.json box_r4_is_defined-errored#3 at 889e518',
    hex: '0b05e6db630da7',
    selfBox: true,
    // ergots charges OptionIsDefined(10) before evaluating SELF.R4 (10 + 4 + 50 = 64; JVM evaluates input first).
    expectedCost: 74,
  },
  {
    source: 'vectors/eval/v6/authored/MethodCall.v5_methods_missing_in_rust.json option_get_or_else_some-errored#8 at 889e518',
    hex: '0b0edc2404dc6a09dd01040a04010412',
    expectedCost: 48, // 5 (Global) + 4 (call) + 5 (Int) + 5 (some) + 4 (call) + 5 (Int) + 20 (OptionGetOrElse)
  },
  {
    source: 'vectors/eval/v6/authored/MethodCall.v5_methods_missing_in_rust.json option_get_or_else_none-errored#9 at 889e518',
    hex: '0b0bdc2404db6a0add04010412',
    expectedCost: 43, // 5 (Global) + 4 (call) + 5 (none) + 4 (call) + 5 (Int) + 20 (OptionGetOrElse)
  },
]

describe('catalogued MethodCalls without a JVM evaluator', () => {
  it.each(unsupportedMethodCases)('$source', ({ hex, selfBox, expectedCost }) => {
    const box = selfBox === true ? synthesizeStubBox() : undefined
    const res = runError(hex, box === undefined ? {} : { selfBox: box, inputs: [box] })
    expect(res.code).toBe('unsupported-eval-node')
    if (expectedCost !== undefined) {
      expect(res.cost).toBe(expectedCost)
    }
  })

  it('charges GetVar FixedCost(10) before rejecting Context.getVar (101:11)', () => {
    // Source-derived from JVM methods.scala:1750-1753 and transformers.scala:585-589.
    const expr: Expr = {
      tag: 'MethodCall', typeId: 101, methodId: 11, explicitTypeArgs: {},
      obj: { tag: 'Context' },
      args: [{ tag: 'Const', tpe: { tag: 'SByte' }, value: { kind: 'Byte', value: 1 } }],
    }
    const ctx = makeContext({})
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('unsupported-eval-node')
    expect(ctx.jitCost).toBe(20) // 1 (Context) + 4 (call) + 5 (Byte arg) + 10 (GetVar FixedCost)
  })

  it.each([
    ['SELF.R0 (99:9)', 9],
    ['SELF.R4 (99:13)', 13],
  ] as const)('charges ExtractRegisterAs FixedCost(50) before rejecting bare %s at exact JVM cost 64', (_label, methodId) => {
    // Source-derived from JVM methods.scala:1273-1286 and CErgoTreeEvaluator.scala:350-351.
    const box = synthesizeStubBox()
    const expr: Expr = {
      tag: 'PropertyCall', typeId: 99, methodId, explicitTypeArgs: {},
      obj: { tag: 'GlobalVars', kind: 'SelfBox' },
    }
    const ctx = makeContext({ selfBox: box, inputs: [box] })
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('unsupported-eval-node')
    expect(ctx.jitCost).toBe(64) // 10 (SELF) + 4 (call) + 50 (ExtractRegisterAs FixedCost)
  })
})

describe('MethodCall receiver checks and unresolved type-variable preservation', () => {
  it('rejects SContext.getVarFromInput on Global', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.receiver_kind.json,
    // get_var_from_input_global_receiver-errored#8 at 889e518: evaluation error.
    expect(runError('0b0adc650cdd020300020104').code).toBe('context-obj-not-context')
  })

  it('rejects SContext.getVarFromInput on Int', () => {
    // SANTA vectors/eval/v6/authored/MethodCall.receiver_kind.json,
    // get_var_from_input_int_receiver-errored#9 at 889e518: evaluation error.
    expect(runError('0b0bdc650c0402020300020104').code).toBe('context-obj-not-context')
  })

  it('rejects SGlobal.groupGenerator on an Int receiver', () => {
    // SANTA vectors/eval/v6/authored/Numeric.methodcall_ids.json,
    // sglobal-id1-on-int-errored#2 at 889e518: evaluation error.
    expect(runError('0b05db6a010402').code).toBe('method-call-type-mismatch')
  })

  it('rejects SGlobal.groupGenerator with extra arguments after charging FixedCost(10)', () => {
    // Source-derived from JVM SGlobal.groupGeneratorMethod (methods.scala:1871-1874, JavaImpl.scala:136).
    const expr: Expr = {
      tag: 'MethodCall', typeId: 106, methodId: 1, explicitTypeArgs: {},
      obj: { tag: 'Global' },
      args: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }],
    }
    const ctx = makeContext({})
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('method-call-type-mismatch')
    expect(ctx.jitCost).toBe(24) // 5 (Global) + 4 (call) + 5 (Int arg) + 10 (FixedCost)
  })

  it('keeps NOTYPE_JVM on Global.serialize static path so the serializer refuses it', () => {
    // Source-derived from JVM serialize_eval (methods.scala:1982) and CoreDataSerializer catch-all (:89-91).
    const expr: Expr = {
      tag: 'MethodCall', typeId: 106, methodId: 3, explicitTypeArgs: {},
      obj: { tag: 'Global' },
      args: [{ tag: 'Const', tpe: NOTYPE_JVM, value: { kind: 'Int', value: 1 } }],
    }
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('global-serialize-failed')
  })

  const collInt = { tag: 'SColl' as const, elem: { tag: 'SInt' as const } }

  it('preserves unresolved IV on SCollection.apply (12:10) with a Byte index', () => {
    expect(resolveMethodCallType(methodSignature(12, 10)!, collInt, [{ tag: 'SByte' }], {}))
      .toEqual({ tag: 'STypeVar', name: 'IV' })
  })

  it('preserves unresolved IV on SCollection.apply (12:10) with a JVM SAny receiver', () => {
    expect(resolveMethodCallType(methodSignature(12, 10)!, SANY_JVM, [{ tag: 'SInt' }], {}))
      .toEqual({ tag: 'STypeVar', name: 'IV' })
  })

  it('preserves unresolved Option[IV] on SCollection.get (12:33) with a Byte index', () => {
    expect(resolveMethodCallType(methodSignature(12, 33)!, collInt, [{ tag: 'SByte' }], {}))
      .toEqual({ tag: 'SOption', elem: { tag: 'STypeVar', name: 'IV' } })
  })

  it('preserves unresolved Coll[IV] on SCollection.patch (12:19) with a Byte index', () => {
    expect(resolveMethodCallType(methodSignature(12, 19)!, collInt, [{ tag: 'SByte' }, collInt, { tag: 'SInt' }], {}))
      .toEqual({ tag: 'SColl', elem: { tag: 'STypeVar', name: 'IV' } })
  })

  it('preserves unresolved Coll[IV] on SCollection.updated (12:20) with a Short index', () => {
    expect(resolveMethodCallType(methodSignature(12, 20)!, collInt, [{ tag: 'SShort' }, { tag: 'SInt' }], {}))
      .toEqual({ tag: 'SColl', elem: { tag: 'STypeVar', name: 'IV' } })
  })

  it('keeps unspecialized IV when receiver cannot bind IV (SMethod.specializeFor)', () => {
    const ownSAny = { tag: 'SAny' as const }
    expect(resolveMethodCallType(methodSignature(12, 10)!, ownSAny, [{ tag: 'SInt' }], {}))
      .toEqual({ tag: 'STypeVar', name: 'IV' })
  })
})
