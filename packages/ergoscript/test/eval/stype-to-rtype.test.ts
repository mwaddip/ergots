import { ByteWriter } from '@ergots/scorex'
import { describe, expect, it } from 'vitest'
import { evalExpr } from '../../src/eval/eval'
import { makeContext } from '../../src/eval/eval-context'
import { Env } from '../../src/eval/env'
import { evaluateWith, reduceWith } from '../../src/eval/evaluate'
import { GROUP_GENERATOR_BYTES } from '../../src/eval/_group-generator'
import { classOf, fromData, tupleColl, type CollValue } from '../../src/eval/_coll'
import { evalMethodSignature, evalStaticExprType } from '../../src/eval/_eval-call-tpe'
import { recordValStoreBinding, recordValUseFromStore } from '../../src/mir/expr-tpe'
import { hasSAny } from '../../src/mir/stype-helpers'
import { NOTYPE_JVM, SANY_JVM, type Expr, type ParsedErgoTree, type SType, type SValue } from '../../src/mir/types'
import { parseTree, serializeTree } from '../../src/wire/ergo-tree'
import { jvmMethodTable } from '../../src/wire/jvm-method-table'
import { serializeExpr } from '../../src/wire/serialize'
import { captureEvalError, hexToBytes, parseParsedTree, synthesizeStubBox } from '../_helpers'

const INT: SType = { tag: 'SInt' }
const VAR: SType = { tag: 'STypeVar', name: 'T' }
const COLL_VAR: SType = { tag: 'SColl', elem: VAR }
const MISSING: Expr = { tag: 'ValUse', valId: 99, tpe: INT }

describe('runtime type conversion', () => {
  // SANTA vectors/eval/v5/authored/Evaluation.stypeToRType_sites.json @ 889e518.
  it.each([
    ['coll-empty-collt-errored#19', '00b183000c670154'],
    ['coll-empty-optt-errored#37', '00b1830024670154'],
    ['coll-empty-pairintt-errored#50', '00b1830040670154'],
    ['coll-empty-triplet-errored#58', '00b18300480404670154'],
    ['getvar-node-t-errored#11', '00e6e301670154'],
    ['reg-node-absent-collt-errored#20', '00e6c663c0843d0008cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798000000000000000000000000000000000000000000000000000000000000000000000000040c670154'],
  ])('refuses %s', (_name, hex) => {
    const tree = parseTree(hexToBytes(hex))
    expect(() => evaluateWith(tree, makeContext({ activatedScriptVersion: 2, extension: { values: new Map() } })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  // SANTA vectors/eval/v6/authored/Evaluation.stypeToRType_sites_v6.json @ 889e518.
  it.each([
    ['coll-empty-f0-errored#149', '0b07b1830070000400'],
    ['coll-empty-fp-errored#162', '0b0bb183007001040401670154'],
    ['coll-empty-ftint-errored#171', '0b0ab1830070016701540400'],
    ['coll-empty-fintt-errored#185', '0b0ab1830070010467015400'],
    ['box-reg-other-absent-triplet-errored#117', '0b58e6c663c0843d0008cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f817980000010c480404670154000000000000000000000000000000000000000000000000000000000000000000000504'],
    ['getreg-method-absent-f2-errored#138', '0b59e6dc631363c0843d0008cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798000000000000000000000000000000000000000000000000000000000000000000000000010408700204040400'],
    ['getvarfrominput-f2-errored#139', '0b10e6dc650cfe0203000201700204040400'],
    ['none-f2-errored#140', '0b0be6db6a0add700204040400'],
    ['some-int-arg-f2-errored#141', '0b0ee6dc6a09dd010402700204040400'],
    ['deserializeto-00-optt-errored#80', '0b0de6dc6a04dd010e010024670154'],
  ])('refuses %s', (_name, hex) => {
    const tree = parseTree(hexToBytes(hex))
    expect(() => evaluateWith(tree, makeContext({ activatedScriptVersion: 3 })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  // SANTA vectors/eval/v6/authored/Evaluation.stypeToRType_sites_v6.json @ 889e518.
  it('accepts coll-empty-f1-control-accept#17', () => {
    const tree = parseTree(hexToBytes('0b08b183007001040400'))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
    expect(ctx.jitCost).toBe(34)
  })

  it('accepts the JVM SAny as a collection item type', () => {
    const collection: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: SANY_JVM, items: [] }
    expect(evalExpr(collection, Env.empty(), makeContext())).toMatchObject({
      kind: 'Coll', cls: { shape: 'array', array: 'Object' },
    })
  })

  it('refuses the JVM NoType as a collection item type', () => {
    const collection: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: NOTYPE_JVM, items: [] }
    expect(() => evalExpr(collection, Env.empty(), makeContext()))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts the collection type before evaluating its items', () => {
    const collection: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: COLL_VAR, items: [MISSING] }
    const ctx = makeContext({ jitCostLimit: 20 })
    expect(() => evalExpr(collection, Env.empty(), ctx))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts the GetVar type before charging its cost', () => {
    const expr: Expr = { tag: 'GetVar', varId: 1, varTpe: COLL_VAR }
    expect(() => evalExpr(expr, Env.empty(), makeContext({ jitCostLimit: 0 })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('evaluates the register receiver before charging the register cost', () => {
    const expr: Expr = { tag: 'ExtractRegisterAs', input: MISSING, registerId: 4, elemTpe: INT }
    const ctx = makeContext({ jitCostLimit: 5 })
    expect(() => evalExpr(expr, Env.empty(), ctx))
      .toThrow(expect.objectContaining({ code: 'val-use-unbound' }))
    expect(ctx.jitCost).toBe(5)
  })

  it('converts the fixed method descriptor before evaluating arguments', () => {
    const expr: Expr = {
      tag: 'MethodCall', typeId: 106, methodId: 9, obj: { tag: 'Global' },
      args: [MISSING], explicitTypeArgs: { T: COLL_VAR },
    }
    const ctx = makeContext({ treeVersion: 3, jitCostLimit: 9 })
    expect(() => evalExpr(expr, Env.empty(), ctx))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts the map opcode result type before charging the map cost', () => {
    const expr: Expr = {
      tag: 'Map',
      input: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      mapper: {
        tag: 'FuncValue', args: [{ id: 1, tpe: INT }],
        body: { tag: 'ValUse', valId: 99, tpe: COLL_VAR },
      },
    }
    const ctx = makeContext({ jitCostLimit: 25 })
    expect(() => evalExpr(expr, Env.empty(), ctx))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts the flatMap result item type before charging the flatMap cost', () => {
    const expr: Expr = {
      tag: 'MethodCall', typeId: 12, methodId: 15,
      obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      args: [{ tag: 'FuncValue', args: [{ id: 1, tpe: INT }], body: { tag: 'ValUse', valId: 99, tpe: COLL_VAR } }],
      explicitTypeArgs: {},
    }
    const ctx = makeContext({ jitCostLimit: 29 })
    expect(() => evalExpr(expr, Env.empty(), ctx))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts the stored type of a context variable read from another input', () => {
    const expr: Expr = {
      tag: 'MethodCall', typeId: 101, methodId: 12, obj: { tag: 'Context' },
      args: [
        { tag: 'Const', tpe: { tag: 'SShort' }, value: { kind: 'Short', value: 0 } },
        { tag: 'Const', tpe: { tag: 'SByte' }, value: { kind: 'Byte', value: 1 } },
      ],
      explicitTypeArgs: { T: INT },
    }
    const ctx = makeContext({
      treeVersion: 3,
      inputExtensions: [{ values: new Map([[1, { tpe: COLL_VAR, value: { kind: 'Coll', elem: VAR, items: [] } }]]) }],
    })
    expect(() => evalExpr(expr, Env.empty(), ctx))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it.each([
    ['tokens', 8],
    ['creationInfo', 6],
  ])('converts the stored register types when reading Box.%s', (_name, methodId) => {
    const box = synthesizeStubBox()
    box.registers[4] = { tpe: COLL_VAR, value: { kind: 'Coll', elem: VAR, items: [] } }
    const expr: Expr = {
      tag: 'PropertyCall', typeId: 99, methodId,
      obj: { tag: 'Const', tpe: { tag: 'SBox' }, value: { kind: 'Box', value: box } },
      explicitTypeArgs: {},
    }
    expect(() => evalExpr(expr, Env.empty(), makeContext()))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts the fromBigEndianBytes descriptor before evaluating arguments', () => {
    const expr: Expr = {
      tag: 'MethodCall', typeId: 106, methodId: 5, obj: { tag: 'Global' },
      args: [MISSING], explicitTypeArgs: { T: COLL_VAR },
    }
    expect(() => evalExpr(expr, Env.empty(), makeContext({ treeVersion: 3, jitCostLimit: 9 })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  // SANTA vectors/eval/v6/authored/Coll.methodcall_v5_ids.json @ 889e518 (version: activated 3, ergoTree 3).
  it('accepts map-accept#3 through the method-call opcode', () => {
    const tree = parseTree(hexToBytes('0b14dc0c038302040402040401d90101049a72010402'))
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toMatchObject({
      kind: 'Coll', elem: INT, items: [{ kind: 'Int', value: 2 }, { kind: 'Int', value: 3 }],
    })
    expect(ctx.jitCost).toBe(120)
  })

  // SANTA vectors/eval/v6/authored/Coll.methodcall_v5_ids.json @ 889e518 (version: activated 3, ergoTree 3).
  it('refuses fold-two-arg-op-errored#10 while evaluating the argument', () => {
    const tree = parseTree(hexToBytes('0b18dc0c0583020404020404020400d902010402049a72017202'))
    expect(() => evaluateWith(tree, makeContext({ activatedScriptVersion: 3 })))
      .toThrow(expect.objectContaining({ code: 'apply-arity-mismatch' }))
  })

  const UNCONVERTIBLE_EXT = {
    values: new Map<number, { tpe: SType; value: SValue }>([[1, {
      tpe: { tag: 'SColl', elem: { tag: 'STuple', items: [INT, INT, VAR] } },
      value: { kind: 'Coll', elem: SANY_JVM, items: [] },
    }]]),
  }

  function v0Tree(body: Expr): ParsedErgoTree {
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    return parseTree(bytes) as ParsedErgoTree
  }

  it('skips self-extension type conversion on the SigmaPropConstant P2PK short-circuit in reduceWith', () => {
    // Source-derived from Interpreter.scala:210-217 and ErgoLikeContext.scala:158-162.
    const p2pk = v0Tree({
      tag: 'Const',
      tpe: { tag: 'SSigmaProp' },
      value: { kind: 'SigmaProp', value: { tag: 'ProveDlog', h: GROUP_GENERATOR_BYTES } },
    })
    const ctx = makeContext({ extension: UNCONVERTIBLE_EXT })
    expect(reduceWith(p2pk, ctx)).toMatchObject({ kind: 'SigmaProp', value: { tag: 'ProveDlog' } })
    expect(ctx.jitCost).toBe(50)
  })

  it('converts self-extension types on a SigmaPropConstant tree in evaluateWith', () => {
    // Source-derived from CErgoTreeEvaluator.scala:556-564 and ErgoLikeContext.scala:158-162.
    const p2pk = v0Tree({
      tag: 'Const',
      tpe: { tag: 'SSigmaProp' },
      value: { kind: 'SigmaProp', value: { tag: 'ProveDlog', h: GROUP_GENERATOR_BYTES } },
    })
    expect(() => evaluateWith(p2pk, makeContext({ extension: UNCONVERTIBLE_EXT })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('skips self-extension type conversion on a segregated SigmaProp placeholder in reduceWith, converts in evaluateWith', () => {
    // Source-derived from Interpreter.scala:210-217 and CErgoTreeEvaluator.scala:556-564.
    const segBytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: true, rawHeader: 0x10 },
      constantTypes: [{ tag: 'SSigmaProp' }],
      constants: [{ kind: 'SigmaProp', value: { tag: 'ProveDlog', h: GROUP_GENERATOR_BYTES } }],
      body: { tag: 'ConstPlaceholder', id: 0, tpe: { tag: 'SSigmaProp' } },
    })
    const segTree = parseTree(segBytes) as ParsedErgoTree

    const reduceCtx = makeContext({ constants: segTree.constants, extension: UNCONVERTIBLE_EXT })
    expect(reduceWith(segTree, reduceCtx)).toMatchObject({ kind: 'SigmaProp', value: { tag: 'ProveDlog' } })
    expect(reduceCtx.jitCost).toBe(50)

    const evalCtx = makeContext({ constants: segTree.constants, extension: UNCONVERTIBLE_EXT })
    expect(() => evaluateWith(segTree, evalCtx))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts self-extension types on a DeserializeContext tree decoding SigmaPropConstant in evaluateWith', () => {
    const dcTree = v0Tree({ tag: 'DeserializeContext', id: 2, tpe: { tag: 'SSigmaProp' } })
    const extValues = new Map<number, { tpe: SType; value: SValue }>(UNCONVERTIBLE_EXT.values)
    extValues.set(2, {
      tpe: { tag: 'SColl', elem: { tag: 'SByte' } },
      value: {
        kind: 'Coll',
        elem: { tag: 'SByte' },
        items: [{ kind: 'Byte', value: 0x08 }, { kind: 'Byte', value: -45 }], // Const(SSigmaProp, TrueProp) = 08 d3
      },
    })
    expect(() => evaluateWith(dcTree, makeContext({ extension: { values: extValues } })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('converts self-extension types when evaluating a non-trivial proposition', () => {
    // Source-derived from CErgoTreeEvaluator.scala:563 and ErgoLikeContext.scala:158-162.
    const nonTrivial = v0Tree({
      tag: 'BoolToSigmaProp',
      input: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
    })
    expect(() => reduceWith(nonTrivial, makeContext({ height: 1, extension: UNCONVERTIBLE_EXT })))
      .toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('charges tree bytes before converting self-extension types on a Deserialize tree', () => {
    // Source-derived from Interpreter.scala:246-264 and CErgoTreeEvaluator.scala:563.
    const deser = v0Tree({ tag: 'DeserializeContext', id: 1, tpe: { tag: 'SSigmaProp' } })
    expect(() => reduceWith(deser, makeContext({ activatedScriptVersion: 3, jitCostLimit: 0, extension: UNCONVERTIBLE_EXT })))
      .toThrow(expect.objectContaining({ code: 'cost-limit-exceeded' }))
  })

  describe('Coll.map (12:3) and Coll.flatMap (12:15) mc.tpe specialisation (SMethod.scala:177-199)', () => {
    // Source-derived from methods.scala:862-866, 1004-1006 & SMethod.scala:177-199:
    // { val f = (x: Long) => 1; Coll[Int](...).map(f) } leaves OV unspecialised.
    function unspecialisedMapCall(items: Expr[]): Expr {
      const fBody: Expr = { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }
      const fDef: Expr = {
        tag: 'ValDef',
        id: 1,
        tpeArgs: [],
        rhs: { tag: 'FuncValue', args: [{ id: 2, tpe: { tag: 'SLong' } }], body: fBody },
      }
      const mc: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 3,
        explicitTypeArgs: {},
        obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items },
        args: [{ tag: 'ValUse', valId: 1, tpe: { tag: 'SFunc', args: [{ tag: 'SLong' }], result: INT, tpeParams: [] } }],
      }
      return { tag: 'BlockValue', items: [fDef], result: mc }
    }

    it.each([
      ['empty receiver', [] as Expr[]],
      ['non-empty receiver', [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 7 } }] as Expr[]],
    ])('rejects unspecialised Coll.map (12:3) on %s before MapCollection cost', (_label, items) => {
      const expr = unspecialisedMapCall(items)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))
      expect(err.code).toBe('unsupported-value-type')
      // Block(2) + FuncValue(5) + ValDef(5) + Collection(20 + 5*n) + MC overhead(4) + ValUse(5)
      // MapCollection per-item cost (20) must NOT be charged before stypeToRType(OV) fails.
      expect(ctx.jitCost).toBe(41 + 5 * items.length)
    })

    it('accepts an honest Coll.map (12:3) call', () => {
      const mc: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 3,
        explicitTypeArgs: {},
        obj: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: INT,
          items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 3 } }],
        },
        args: [{
          tag: 'FuncValue',
          args: [{ id: 1, tpe: INT }],
          body: { tag: 'ValUse', valId: 1, tpe: INT },
        }],
      }
      const res = evalExpr(mc, Env.empty(), makeContext({ treeVersion: 3, activatedScriptVersion: 3 }))
      expect(res).toMatchObject({ kind: 'Coll', elem: INT, items: [{ kind: 'Int', value: 3 }] })
    })

    function unspecialisedFlatMapCall(items: Expr[]): Expr {
      const collOne: Expr = {
        tag: 'Collection',
        kind: 'Exprs',
        elemTpe: INT,
        items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }],
      }
      const fDef: Expr = {
        tag: 'ValDef',
        id: 1,
        tpeArgs: [],
        rhs: { tag: 'FuncValue', args: [{ id: 2, tpe: { tag: 'SLong' } }], body: collOne },
      }
      const mc: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 15,
        explicitTypeArgs: {},
        obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items },
        args: [{
          tag: 'ValUse',
          valId: 1,
          tpe: { tag: 'SFunc', args: [{ tag: 'SLong' }], result: { tag: 'SColl', elem: INT }, tpeParams: [] },
        }],
      }
      return { tag: 'BlockValue', items: [fDef], result: mc }
    }

    it.each([
      ['empty receiver', [] as Expr[]],
      ['non-empty receiver', [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 7 } }] as Expr[]],
    ])('rejects unspecialised Coll.flatMap (12:15) on %s before loop and flatMap cost', (_label, items) => {
      const expr = unspecialisedFlatMapCall(items)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))
      expect(err.code).toBe('unsupported-value-type')
      // flatMap per-item cost (60) and lambda bind (5) must NOT be charged.
      expect(ctx.jitCost).toBe(41 + 5 * items.length)
    })
  })

  describe('hasSAny distinguishes ergots own SAny from JVM SANY_JVM and NOTYPE_JVM', () => {
    it('treats SANY_JVM and NOTYPE_JVM as concrete JVM types while matching own SAny', () => {
      expect(hasSAny(SANY_JVM)).toBe(false)
      expect(hasSAny(NOTYPE_JVM)).toBe(false)
      expect(hasSAny({ tag: 'SAny' })).toBe(true)
      expect(hasSAny({ tag: 'SColl', elem: SANY_JVM })).toBe(false)
      expect(hasSAny({ tag: 'SColl', elem: { tag: 'SAny' } })).toBe(true)
    })

    const env = Env.empty().extend(10, { kind: 'Int', value: 1 })
    const emptyReceiver: Expr = {
      tag: 'Collection',
      kind: 'Exprs',
      elemTpe: INT,
      items: [],
    }
    const nonEmptyReceiver: Expr = {
      tag: 'Collection',
      kind: 'Exprs',
      elemTpe: INT,
      items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }],
    }
    const anyMapper: Expr = {
      tag: 'FuncValue',
      args: [{ id: 1, tpe: INT }],
      body: { tag: 'ValUse', valId: 10, tpe: SANY_JVM },
    }

    it('gives Map an Object array class when static range is SANY_JVM (Evaluation.scala:25)', () => {
      const res = evalExpr(
        { tag: 'Map', input: emptyReceiver, mapper: anyMapper },
        env,
        makeContext({ treeVersion: 3, activatedScriptVersion: 3 }),
      ) as CollValue
      expect(classOf(res)).toEqual({ shape: 'array', specialised: false, array: 'Object' })
    })

    it('gives Coll.map (12:3) an Object array class when static range is SANY_JVM (methods.scala:864)', () => {
      const res = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: emptyReceiver, args: [anyMapper] },
        env,
        makeContext({ treeVersion: 3, activatedScriptVersion: 3 }),
      ) as CollValue
      expect(classOf(res)).toEqual({ shape: 'array', specialised: false, array: 'Object' })
    })

    it('gives Coll.flatMap (12:15) an Object array class when static range is SANY_JVM (methods.scala:1006)', () => {
      const anyFlatMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: INT }],
        body: {
          tag: 'If',
          condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
          trueBranch: { tag: 'ValUse', valId: 10, tpe: { tag: 'SColl', elem: SANY_JVM } },
          falseBranch: nonEmptyReceiver,
        },
      }
      const res = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: nonEmptyReceiver, args: [anyFlatMapper] },
        env,
        makeContext({ treeVersion: 3, activatedScriptVersion: 3 }),
      ) as CollValue
      expect(classOf(res)).toEqual({ shape: 'array', specialised: false, array: 'Object' })
    })

    it('rejects unspecialised Coll.map (12:3) over CONTEXT.dataInputs with mismatched mapper arg (methods.scala:862-866)', () => {
      // Source-derived from MethodCallSerializer.scala:77-96 & methods.scala:861-866:
      // CONTEXT.dataInputs (101:1) is uncataloged in parse-time exprTpe (own SAny) but resolves
      // to Coll[Box] via evalStaticExprType; mapping with (x: Long) => 1 fails IV unification (Box vs Long), leaving OV unspecialised.
      const dataInputsExpr: Expr = {
        tag: 'PropertyCall',
        typeId: 101,
        methodId: 1,
        explicitTypeArgs: {},
        obj: { tag: 'Context' },
      }
      const mismatchedMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SLong' } }],
        body: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: dataInputsExpr, args: [mismatchedMapper] },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('unsupported-value-type')
    })

    it('accepts Coll.map (12:3) over empty CONTEXT.dataInputs when mapper arg matches SBox', () => {
      const dataInputsExpr: Expr = {
        tag: 'PropertyCall',
        typeId: 101,
        methodId: 1,
        explicitTypeArgs: {},
        obj: { tag: 'Context' },
      }
      const boxMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SBox' } }],
        body: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
      const res = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: dataInputsExpr, args: [boxMapper] },
        Env.empty(),
        ctx,
      ) as CollValue
      expect(res.items).toEqual([])
      expect(classOf(res)).toEqual({ shape: 'array', specialised: false, array: 'int' })
    })

    const TRIPLE_INT: SType = { tag: 'STuple', items: [INT, INT, INT] }
    const COLL_TRIPLE_INT: SType = { tag: 'SColl', elem: TRIPLE_INT }
    const makeUpdatedTripleCollExpr = (): Expr => {
      const getColl: Expr = {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 3,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: COLL_TRIPLE_INT },
      }
      return {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 20,
        explicitTypeArgs: {},
        obj: getColl,
        args: [
          { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } },
          { tag: 'ByIndex', input: getColl, index: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }, default: null },
        ],
      }
    }
    const makeTripleCollExt = () => {
      const t1 = tupleColl([{ kind: 'Int', value: 1 }, { kind: 'Int', value: 2 }, { kind: 'Int', value: 3 }])
      const t2 = tupleColl([{ kind: 'Int', value: 4 }, { kind: 'Int', value: 5 }, { kind: 'Int', value: 6 }])
      return {
        values: new Map([[1, { tpe: COLL_TRIPLE_INT, value: fromData(TRIPLE_INT, [t1, t2]) }]]),
      }
    }

    it('rejects Coll.map (12:3) over getVar[Coll[(Int,Int,Int)]].get.updated with Coll[Any] mapper (methods.scala:862-866, 1033-1035)', () => {
      // Source-derived: updated (12:20) preserves static Coll[(Int,Int,Int)], whereas runtime data elem
      // is Coll[SANY_JVM] (CoreDataSerializer.scala:179-180); IV unification against Coll[Any] must fail.
      const collAnyMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SColl', elem: SANY_JVM } }],
        body: { tag: 'SizeOf', input: { tag: 'ValUse', valId: 1, tpe: { tag: 'SColl', elem: SANY_JVM } } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, extension: makeTripleCollExt() })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: makeUpdatedTripleCollExpr(), args: [collAnyMapper] },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('unsupported-value-type')
    })

    it('rejects Coll.flatMap (12:15) over getVar[Coll[(Int,Int,Int)]].get.updated with Coll[Any] mapper (methods.scala:1004-1007)', () => {
      const collAnyFlatMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SColl', elem: SANY_JVM } }],
        body: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [{ tag: 'SizeOf', input: { tag: 'ValUse', valId: 1, tpe: { tag: 'SColl', elem: SANY_JVM } } }] },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, extension: makeTripleCollExt() })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: makeUpdatedTripleCollExpr(), args: [collAnyFlatMapper] },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('unsupported-value-type')
    })

    it('rejects Coll.flatMap (12:15) when a ValUse-bound mapper has IV conflict and non-Coll Option.isDefined (36:2) body (methods.scala:1004-1007)', () => {
      // Empty Coll[Box] with a ValDef-bound mapper `(x: Int) => getVar[Int](1).isDefined` (36:2 -> SBoolean):
      // ValUse skips step 4's FuncValue elem check, so step 5's specialisation fails (Box vs Int and SBoolean vs Coll[OV])
      // before the loop and rejects via assertRuntimeType(OV).
      const emptyBoxes: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SBox' }, items: [] }
      const isDefinedBody: Expr = {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: INT },
      }
      const mismatchedMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: INT }],
        body: isDefinedBody,
      }
      const mapperTpe: SType = { tag: 'SFunc', args: [INT], result: { tag: 'SAny' }, tpeParams: [] }
      const blockExpr: Expr = {
        tag: 'BlockValue',
        items: [{ tag: 'ValDef', id: 2, tpeArgs: [], rhs: mismatchedMapper }],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 15,
          explicitTypeArgs: {},
          obj: emptyBoxes,
          args: [{ tag: 'ValUse', valId: 2, tpe: mapperTpe }],
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, extension: { values: new Map() } })
      const err = captureEvalError(() => evalExpr(blockExpr, Env.empty(), ctx))
      expect(err.code).toBe('unsupported-value-type')
    })

    it('rejects Coll.flatMap (12:15) when an inline FuncValue has IV conflict on data-erased tuples and non-Coll Option.isDefined (36:2) body', () => {
      // Coll[(Int,Int,Int)] data elem is Coll[SANY_JVM], matching Coll[Any] arg at step 4;
      // step 5's specialisation still rejects static (Int,Int,Int) vs Coll[Any] and SBoolean vs Coll[OV].
      const isDefinedBody: Expr = {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: INT },
      }
      const collAnyMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SColl', elem: SANY_JVM } }],
        body: isDefinedBody,
      }
      const ctx2 = makeContext({ treeVersion: 3, activatedScriptVersion: 3, extension: makeTripleCollExt() })
      const err2 = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: makeUpdatedTripleCollExpr(), args: [collAnyMapper] },
          Env.empty(),
          ctx2,
        ),
      )
      expect(err2.code).toBe('unsupported-value-type')
    })

    it('lifts a genuinely own-SAny body in Coll.flatMap (12:15) step 5 so IV conflicts still reject via assertRuntimeType(OV)', () => {
      // An unrecorded API-built ValUse with fresh `{ tag: 'SAny' }` remains own-SAny through evalStaticExprType;
      // step 5 lifts own-SAny to Coll[own SAny] so IV still checks Box vs Int and rejects via assertRuntimeType(OV).
      const emptyBoxes: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SBox' }, items: [] }
      const ownSAnyBody: Expr = { tag: 'ValUse', valId: 99, tpe: { tag: 'SAny' } }
      const mapper: Expr = { tag: 'FuncValue', args: [{ id: 1, tpe: INT }], body: ownSAnyBody }
      const mapperTpe: SType = { tag: 'SFunc', args: [INT], result: { tag: 'SAny' }, tpeParams: [] }
      const blockExpr: Expr = {
        tag: 'BlockValue',
        items: [{ tag: 'ValDef', id: 2, tpeArgs: [], rhs: mapper }],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 15,
          explicitTypeArgs: {},
          obj: emptyBoxes,
          args: [{ tag: 'ValUse', valId: 2, tpe: mapperTpe }],
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      expect(captureEvalError(() => evalExpr(blockExpr, Env.empty(), ctx)).code).toBe('unsupported-value-type')
    })

    it('accepts PropertyCall(Context, 101:4).zip(OUTPUTS).flatMap with (Box, Box) mapper (methods.scala:1742-1743)', () => {
      const zipExpr: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 29,
        explicitTypeArgs: {},
        obj: { tag: 'PropertyCall', typeId: 101, methodId: 4, explicitTypeArgs: {}, obj: { tag: 'Context' } },
        args: [{ tag: 'GlobalVars', kind: 'Outputs' }],
      }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'STuple', items: [{ tag: 'SBox' }, { tag: 'SBox' }] } }],
        body: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, inputs: [], outputs: [] })
      const val = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: zipExpr, args: [mapper] },
        Env.empty(),
        ctx,
      )
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual(INT)
        expect(val.items).toEqual([])
      }
    })

    it('accepts PropertyCall(Context, 101:4).zip(OUTPUTS).map with (Box, Box) mapper (methods.scala:1742-1743)', () => {
      const zipExpr: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 29,
        explicitTypeArgs: {},
        obj: { tag: 'PropertyCall', typeId: 101, methodId: 4, explicitTypeArgs: {}, obj: { tag: 'Context' } },
        args: [{ tag: 'GlobalVars', kind: 'Outputs' }],
      }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'STuple', items: [{ tag: 'SBox' }, { tag: 'SBox' }] } }],
        body: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, inputs: [], outputs: [] })
      const val = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: zipExpr, args: [mapper] },
        Env.empty(),
        ctx,
      )
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual(INT)
        expect(val.items).toEqual([])
      }
    })

    it('accepts Coll.flatMap over zip with an uncataloged operand', () => {
      // A ValUse carrying ergots' own SAny (e.g. from a ValDef whose parse-time
      // exprTpe fell back to own SAny) is not statically known, so zip(Coll[Int], own SAny)
      // drops back to own SAny rather than leaking Coll[(Int, OV)] into flatMap.
      const ownSAnyVal: Expr = {
        tag: 'ValUse',
        valId: 90,
        tpe: { tag: 'SAny' },
      }
      // JVM type is trueBranch's type (`trees.scala:1351`); ergots types it as
      // own SAny; the runtime value is the empty Coll[Byte].
      const ownSAnyEmptyBytes: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: ownSAnyVal,
        falseBranch: { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
      }
      const zipExpr: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 29,
        explicitTypeArgs: {},
        obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        args: [ownSAnyEmptyBytes],
      }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'STuple', items: [INT, { tag: 'SByte' }] } }],
        body: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const val = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: zipExpr, args: [mapper] },
        Env.empty(),
        ctx,
      )
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual(INT)
        expect(val.items).toEqual([])
      }
    })

    it('accepts Coll.flatMap on If(false, Global.xor(Coll[Byte](), Coll[Byte]()), Coll[Int]()) with Byte mapper (trees.scala:1351)', () => {
      // Source-derived from trees.scala:1351 (`If.tpe = trueBranch.tpe = Coll[Byte]`),
      // MethodCallSerializer.scala:84-96, and methods.scala:1000-1010.
      const xorCall: Expr = {
        tag: 'MethodCall',
        typeId: 106,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'Global' },
        args: [
          { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
          { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
        ],
      }
      const ifRecv: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: xorCall,
        falseBranch: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const mapperFn: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SByte' } }],
        body: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const mapperTpe: SType = {
        tag: 'SFunc',
        args: [{ tag: 'SByte' }],
        result: { tag: 'SColl', elem: INT },
        tpeParams: [],
      }
      const block: Expr = {
        tag: 'BlockValue',
        items: [{ tag: 'ValDef', id: 2, tpeArgs: [], rhs: mapperFn }],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 15,
          explicitTypeArgs: {},
          obj: ifRecv,
          args: [{ tag: 'ValUse', valId: 2, tpe: mapperTpe }],
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const val = evalExpr(block, Env.empty(), ctx)
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual(INT)
        expect(val.items).toEqual([])
      }
    })

    it('accepts Coll.flatMap on empty If(false, Global.xor(Coll[Byte](), Coll[Byte]()), Coll[Int]()) with inline FuncValue Byte mapper (trees.scala:1351, values.scala:1072-1074)', () => {
      // Source-derived from trees.scala:1351 (`If.tpe = trueBranch.tpe = Coll[Byte]`),
      // methods.scala:1000-1010 (`xs.flatMap(f)`), and values.scala:1072-1074 (`FuncValue`
      // checks the argument type only when applied to an item).
      const xorCall: Expr = {
        tag: 'MethodCall',
        typeId: 106,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'Global' },
        args: [
          { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
          { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
        ],
      }
      const ifRecv: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: xorCall,
        falseBranch: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const inlineMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SByte' } }],
        body: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SByte' },
          items: [{ tag: 'ValUse', valId: 1, tpe: { tag: 'SByte' } }],
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const val = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: ifRecv, args: [inlineMapper] },
        Env.empty(),
        ctx,
      )
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual({ tag: 'SByte' })
        expect(val.items).toEqual([])
      }
      // Const(5) + If(10) + ConcreteCollection(20) + MethodCall(4) + FuncValue(5) + flatMap(60 + 10) = 114.
      expect(ctx.jitCost).toBe(114)
    })

    it('rejects non-empty Coll.flatMap on If(false, Global.xor(Coll[Byte](), Coll[Byte]()), Coll[Int](1)) with inline FuncValue Byte mapper (values.scala:1072-1074)', () => {
      // Source-derived from values.scala:1072-1074: on a non-empty input, applying the
      // Byte mapper to an Int element rejects before any outer flatMap cost charge.
      const xorCall: Expr = {
        tag: 'MethodCall',
        typeId: 106,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'Global' },
        args: [
          { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
          { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SByte' }, items: [] },
        ],
      }
      const ifRecv: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: xorCall,
        falseBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: INT,
          items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }],
        },
      }
      const inlineMapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SByte' } }],
        body: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SByte' },
          items: [{ tag: 'ValUse', valId: 1, tpe: { tag: 'SByte' } }],
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: ifRecv, args: [inlineMapper] },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('checked-value-class')
      // Const(5) + If(10) + ConcreteCollection(20) + Const(5) + MethodCall(4) + FuncValue(5) = 49 (no outer flatMap cost).
      expect(ctx.jitCost).toBe(49)
    })

    it('accepts Coll.flatMap on If(false, own-SAny ValUse, Coll[Int]()) without runtime receiver fallback (trees.scala:1351)', () => {
      const ownSAnyTrueBranch: Expr = {
        tag: 'ValUse',
        valId: 90,
        tpe: { tag: 'SAny' },
      }
      const ifRecv: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: ownSAnyTrueBranch,
        falseBranch: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const mapperFn: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SByte' } }],
        body: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
      }
      const mapperTpe: SType = {
        tag: 'SFunc',
        args: [{ tag: 'SByte' }],
        result: { tag: 'SColl', elem: INT },
        tpeParams: [],
      }
      const block: Expr = {
        tag: 'BlockValue',
        items: [{ tag: 'ValDef', id: 2, tpeArgs: [], rhs: mapperFn }],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 15,
          explicitTypeArgs: {},
          obj: ifRecv,
          args: [{ tag: 'ValUse', valId: 2, tpe: mapperTpe }],
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const val = evalExpr(block, Env.empty(), ctx)
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual(INT)
        expect(val.items).toEqual([])
      }
    })

    it('rejects MapCollection opcode when mapper body fails method specialisation (transformers.scala:40-46)', () => {
      // MapCollection(Coll[Int](), (x: Int) => Coll[Int]().updated(0, 1L)):
      // Coll.updated fails to unify IV (Int vs Long) so mapper.tpe.tRange is Coll[IV]
      // and stypeToRType refuses it before charging MapCollection's per-item cost.
      const mapExpr: Expr = {
        tag: 'Map',
        input: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        mapper: {
          tag: 'FuncValue',
          args: [{ id: 1, tpe: INT }],
          body: {
            tag: 'MethodCall',
            typeId: 12,
            methodId: 20,
            explicitTypeArgs: {},
            obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
            args: [
              { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } },
              { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 1n } },
            ],
          },
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      expect(captureEvalError(() => evalExpr(mapExpr, Env.empty(), ctx)).code).toBe('unsupported-value-type')
    })

    it.each([
      ['Header.version (104:2)', 104, 2],
      ['Header.height (104:9)', 104, 9],
      ['Header.minerPk (104:11)', 104, 11],
    ] as const)('rejects Coll[Header]().flatMap(h => %s) because closed accessor range is not a Coll', (_label, typeId, methodId) => {
      const emptyHeaders: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SHeader' }, items: [] }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SHeader' } }],
        body: { tag: 'PropertyCall', typeId, methodId, explicitTypeArgs: {}, obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SHeader' } } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      expect(
        captureEvalError(() =>
          evalExpr({ tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: emptyHeaders, args: [mapper] }, Env.empty(), ctx),
        ).code,
      ).toBe('unsupported-value-type')
    })

    it('rejects Coll[Int]().flatMap(x => getVar[Int](1).isDefined) because Option.isDefined (36:2) is SBoolean', () => {
      const emptyInts: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: INT }],
        body: {
          tag: 'PropertyCall',
          typeId: 36,
          methodId: 2,
          explicitTypeArgs: {},
          obj: { tag: 'GetVar', varId: 1, varTpe: INT },
        },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      expect(
        captureEvalError(() =>
          evalExpr({ tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: emptyInts, args: [mapper] }, Env.empty(), ctx),
        ).code,
      ).toBe('unsupported-value-type')
    })

    it('rejects Coll[Header]().flatMap(h => h.stateRoot) because Header.stateRoot (104:5) is SAvlTree (methods.scala:1800-1801)', () => {
      const emptyHeaders: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SHeader' }, items: [] }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SHeader' } }],
        body: { tag: 'PropertyCall', typeId: 104, methodId: 5, explicitTypeArgs: {}, obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SHeader' } } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: emptyHeaders, args: [mapper] },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('unsupported-value-type')
    })

    it('accepts Coll[Header]().flatMap(h => h.ADProofsRoot) because Header.ADProofsRoot (104:4) is Coll[Byte] (methods.scala:1800)', () => {
      const emptyHeaders: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SHeader' }, items: [] }
      const mapper: Expr = {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SHeader' } }],
        body: { tag: 'PropertyCall', typeId: 104, methodId: 4, explicitTypeArgs: {}, obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SHeader' } } },
      }
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const val = evalExpr(
        { tag: 'MethodCall', typeId: 12, methodId: 15, explicitTypeArgs: {}, obj: emptyHeaders, args: [mapper] },
        Env.empty(),
        ctx,
      )
      expect(val.kind).toBe('Coll')
      if (val.kind === 'Coll') {
        expect(val.elem).toEqual({ tag: 'SByte' })
        expect(val.items).toEqual([])
      }
    })
  })

  describe('evaluateWith self-extension validation on Deserialize trees (Interpreter.scala:240-264, CErgoTreeEvaluator.scala:563)', () => {
    const makeDcConstSigmaPropTree = (): ParsedErgoTree => ({
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      constantTypes: [],
      constants: [],
      body: { tag: 'DeserializeContext', id: 1, tpe: { tag: 'SSigmaProp' } },
    })
    const sigmaPropInnerBytes = (): Uint8Array => {
      const w = new ByteWriter()
      serializeExpr(
        { tag: 'Const', tpe: { tag: 'SSigmaProp' }, value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } } },
        w,
        3,
      )
      return w.toBytes()
    }

    it('rejects out-of-range extension key 200 in evaluateWith after DeserializeContext yields Const(SSigmaProp)', () => {
      const inner = sigmaPropInnerBytes()
      const ctx = makeContext({
        treeVersion: 3,
        activatedScriptVersion: 3,
        extension: {
          values: new Map<number, { tpe: SType; value: SValue }>([
            [1, { tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: fromData({ tag: 'SByte' }, Array.from(inner, (b) => ({ kind: 'Byte' as const, value: (b << 24) >> 24 }))) }],
            [200, { tpe: INT, value: { kind: 'Int', value: 0 } }],
          ]),
        },
      })
      expect(captureEvalError(() => evaluateWith(makeDcConstSigmaPropTree(), ctx)).code).toBe('context-extension-key-out-of-range')
    })

    it('rejects refused Coll[(Int, Int, T)] extension entry in evaluateWith after DeserializeContext yields Const(SSigmaProp)', () => {
      const inner = sigmaPropInnerBytes()
      const unconvertibleElem: SType = { tag: 'STuple', items: [INT, INT, VAR] }
      const ctx = makeContext({
        treeVersion: 3,
        activatedScriptVersion: 3,
        extension: {
          values: new Map<number, { tpe: SType; value: SValue }>([
            [1, { tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: fromData({ tag: 'SByte' }, Array.from(inner, (b) => ({ kind: 'Byte' as const, value: (b << 24) >> 24 }))) }],
            [2, { tpe: { tag: 'SColl', elem: unconvertibleElem }, value: { kind: 'Coll', elem: unconvertibleElem, items: [] } }],
          ]),
        },
      })
      expect(captureEvalError(() => evaluateWith(makeDcConstSigmaPropTree(), ctx)).code).toBe('unsupported-value-type')
    })

    it('rejects out-of-range extension key 200 in reduceWith on DeserializeContext tree (evaluate.ts reduce-mode path)', () => {
      const inner = sigmaPropInnerBytes()
      const ctx = makeContext({
        treeVersion: 3,
        activatedScriptVersion: 3,
        extension: {
          values: new Map<number, { tpe: SType; value: SValue }>([
            [1, { tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: fromData({ tag: 'SByte' }, Array.from(inner, (b) => ({ kind: 'Byte' as const, value: (b << 24) >> 24 }))) }],
            [200, { tpe: INT, value: { kind: 'Int', value: 0 } }],
          ]),
        },
      })
      expect(captureEvalError(() => reduceWith(makeDcConstSigmaPropTree(), ctx)).code).toBe('context-extension-key-out-of-range')
    })

    it('rejects refused Coll[(Int, Int, T)] extension entry in reduceWith on DeserializeContext tree (evaluate.ts reduce-mode path)', () => {
      const inner = sigmaPropInnerBytes()
      const unconvertibleElem: SType = { tag: 'STuple', items: [INT, INT, VAR] }
      const ctx = makeContext({
        treeVersion: 3,
        activatedScriptVersion: 3,
        extension: {
          values: new Map<number, { tpe: SType; value: SValue }>([
            [1, { tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: fromData({ tag: 'SByte' }, Array.from(inner, (b) => ({ kind: 'Byte' as const, value: (b << 24) >> 24 }))) }],
            [2, { tpe: { tag: 'SColl', elem: unconvertibleElem }, value: { kind: 'Coll', elem: unconvertibleElem, items: [] } }],
          ]),
        },
      })
      expect(captureEvalError(() => reduceWith(makeDcConstSigmaPropTree(), ctx)).code).toBe('unsupported-value-type')
    })
  })

  describe('evaluation and cost ordering invariants', () => {
    it('ExtractCreationInfo charges 16 only after evaluating its box input (transformers.scala:519-521)', () => {
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() =>
        evalExpr({ tag: 'ExtractCreationInfo', input: MISSING }, Env.empty(), ctx),
      )
      expect(err.code).toBe('val-use-unbound')
      expect(ctx.jitCost).toBe(5) // ValUse(5) only; ExtractCreationInfo(16) NOT charged
    })

    it('MethodCall charges overhead 4 only after evaluating the receiver (values.scala:1361-1362)', () => {
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'MethodCall', typeId: 12, methodId: 3, explicitTypeArgs: {}, obj: MISSING, args: [] },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('val-use-unbound')
      expect(ctx.jitCost).toBe(5) // ValUse(5) only; overhead(4) NOT charged
    })

    it('PropertyCall charges overhead 4 only after evaluating the receiver (values.scala:1361-1362)', () => {
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() =>
        evalExpr(
          { tag: 'PropertyCall', typeId: 99, methodId: 8, explicitTypeArgs: {}, obj: MISSING },
          Env.empty(),
          ctx,
        ),
      )
      expect(err.code).toBe('val-use-unbound')
      expect(ctx.jitCost).toBe(5) // ValUse(5) only; overhead(4) NOT charged
    })

    const deserializeNonBytesExpr: Expr = {
      tag: 'MethodCall',
      typeId: 106,
      methodId: 4,
      explicitTypeArgs: { T: INT },
      obj: { tag: 'Global' },
      args: [{
        tag: 'Collection',
        kind: 'Exprs',
        elemTpe: INT,
        items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }],
      }],
    }

    it('Global.deserializeTo charges PerItemCost (166 total) before casting the Coll[Byte] argument (methods.scala:1948-1954)', () => {
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evalExpr(deserializeNonBytesExpr, Env.empty(), ctx))
      expect(err.code).toBe('coll-class-cast')
      // Global(5) + MC overhead(4) + Collection(20 + 5) + PerItemCost(100, 32, 32, len=1 => 132) = 166
      expect(ctx.jitCost).toBe(166)
    })

    it('Global.deserializeTo trips cost-limit-exceeded before casting the Coll[Byte] argument', () => {
      const ctxTight = makeContext({ treeVersion: 3, activatedScriptVersion: 3, jitCostLimit: 40 })
      expect(captureEvalError(() => evalExpr(deserializeNonBytesExpr, Env.empty(), ctxTight)).code).toBe('cost-limit-exceeded')
    })
  })

  describe('Coll.fold (12:5) static two-arg operator specialisation (methods.scala:880-883)', () => {
    function mapWithDeadFold(opFunc: Expr): Expr {
      return {
        tag: 'Map',
        input: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: INT,
          items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }],
        },
        mapper: {
          tag: 'FuncValue',
          args: [{ id: 1, tpe: INT }],
          body: {
            tag: 'If',
            condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
            trueBranch: {
              tag: 'MethodCall',
              typeId: 12,
              methodId: 5,
              explicitTypeArgs: {},
              obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
              args: [
                { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } },
                opFunc,
              ],
            },
            falseBranch: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 5 } },
          },
        },
      }
    }

    it('accepts Coll(1).map(x => if (false) Coll[Int]().fold(0, (acc, e) => acc) else 5) with JVM two-arg op', () => {
      // Source-derived from methods.scala:880-883 and trees.scala:1348-1351:
      // Coll.fold (12:5) expects SFunc([OV, IV], OV), binding OV to SInt so MapCollection succeeds.
      const twoArgOp: Expr = {
        tag: 'FuncValue',
        args: [{ id: 2, tpe: INT }, { id: 3, tpe: INT }],
        body: { tag: 'ValUse', valId: 2, tpe: INT },
      }
      const bytes = serializeTree({
        header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
        constantTypes: [],
        constants: [],
        body: mapWithDeadFold(twoArgOp),
      })
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const res = evaluateWith(parseParsedTree(bytes), ctx) as CollValue
      expect(res.kind).toBe('Coll')
      expect(res.elem).toEqual(INT)
      expect(res.items).toEqual([{ kind: 'Int', value: 5 }])
    })

    it('rejects Coll(1).map(x => if (false) Coll[Int]().fold(0, ((acc, e)) => acc) else 5) with one-arg tuple op before map cost', () => {
      // Source-derived from methods.scala:880-883, package.scala:56-57, and transformers.scala:43:
      // a 1-arg tuple lambda fails arity unification against SFunc([OV, IV], OV), leaving OV unbound.
      const oneArgPairOp: Expr = {
        tag: 'FuncValue',
        args: [{ id: 2, tpe: { tag: 'STuple', items: [INT, INT] } }],
        body: { tag: 'SelectField', input: { tag: 'ValUse', valId: 2, tpe: { tag: 'STuple', items: [INT, INT] } }, fieldIndex: 1 },
      }
      const bytes = serializeTree({
        header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
        constantTypes: [],
        constants: [],
        body: mapWithDeadFold(oneArgPairOp),
      })
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evaluateWith(parseParsedTree(bytes), ctx))
      expect(err.code).toBe('unsupported-value-type')
      // ConcreteCollection(20 + 5) + FuncValue(5) = 30 (before MapCollection per-item cost).
      expect(ctx.jitCost).toBe(30)
    })
  })

  describe('evalStaticExprType recovery through parse-order ValUse, Map, Fold, Apply, SelectField, and Tuple', () => {
    const dataInputsExpr: Expr = {
      tag: 'PropertyCall',
      typeId: 101,
      methodId: 1,
      explicitTypeArgs: {},
      obj: { tag: 'Context' },
    }
    const collIntTpe: SType = { tag: 'SColl', elem: INT }
    const collIntToInt: Expr = {
      tag: 'FuncValue',
      args: [{ id: 10, tpe: collIntTpe }],
      body: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 7 } },
    }
    const collIntToCollInt: Expr = {
      tag: 'FuncValue',
      args: [{ id: 10, tpe: collIntTpe }],
      body: {
        tag: 'Collection',
        kind: 'Exprs',
        elemTpe: INT,
        items: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 7 } }],
      },
    }
    const mapOfDataInputs: Expr = {
      tag: 'Map',
      input: {
        tag: 'Collection',
        kind: 'Exprs',
        elemTpe: INT,
        items: [
          { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } },
          { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 2 } },
        ],
      },
      mapper: {
        tag: 'FuncValue',
        args: [{ id: 11, tpe: INT }],
        body: dataInputsExpr,
      },
    }

    function parseBody(body: Expr, version: 0 | 2 | 3) {
      const hasSize = version >= 1
      const rawHeader = version === 0 ? 0x00 : version === 2 ? 0x0a : 0x0b
      const bytes = serializeTree({
        header: { version, hasSize, constantSegregation: false, rawHeader },
        constantTypes: [],
        constants: [],
        body,
      })
      return parseParsedTree(bytes)
    }

    it.each([0, 2, 3] as const)('rejects 12:3 over parsed ValUse-bound CONTEXT.dataInputs with mismatched mapper before map cost (v%i)', (treeVersion) => {
      // Source-derived from MethodCallSerializer.scala:67-96, SMethod.scala:193-199,
      // package.scala:17-34, ValDefSerializer.scala:48, ValUseSerializer.scala:19, methods.scala:862-866:
      // Parse links ValUse(1) to ValDef(1)'s rhs (CONTEXT.dataInputs -> Coll[Box]), so IV conflicts with Coll[Int] -> Coll[OV].
      const block: Expr = {
        tag: 'BlockValue',
        items: [
          { tag: 'ValDef', id: 1, tpeArgs: [], rhs: dataInputsExpr },
          { tag: 'ValDef', id: 2, tpeArgs: [], rhs: collIntToInt },
        ],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 3,
          explicitTypeArgs: {},
          obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } },
          args: [{ tag: 'ValUse', valId: 2, tpe: { tag: 'SFunc', args: [collIntTpe], result: INT, tpeParams: [] } }],
        },
      }
      const tree = parseBody(block, treeVersion)
      const ctx = makeContext({ treeVersion, activatedScriptVersion: 3, dataInputs: [] })
      const err = captureEvalError(() => evaluateWith(tree, ctx))
      expect(err.code).toBe('unsupported-value-type')
      // Block(2) + ValDef1(Context 1 + PC 4 + dataInputs 15 + bind 5) + ValDef2(Func 5 + bind 5)
      // + ValUse(5) + MC overhead(4) + ValUse(5) = 51 (MapCollection cost 20 NOT charged).
      expect(ctx.jitCost).toBe(51)
    })

    it.each([0, 2, 3] as const)('rejects 12:3 over Map(..., _ => CONTEXT.dataInputs) with mismatched mapper before map cost (v%i)', (treeVersion) => {
      const block: Expr = {
        tag: 'BlockValue',
        items: [{ tag: 'ValDef', id: 2, tpeArgs: [], rhs: collIntToInt }],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 3,
          explicitTypeArgs: {},
          obj: mapOfDataInputs,
          args: [{ tag: 'ValUse', valId: 2, tpe: { tag: 'SFunc', args: [collIntTpe], result: INT, tpeParams: [] } }],
        },
      }
      const tree = parseBody(block, treeVersion)
      const ctx = makeContext({ treeVersion, activatedScriptVersion: 3, dataInputs: [] })
      const err = captureEvalError(() => evaluateWith(tree, ctx))
      expect(err.code).toBe('unsupported-value-type')
      // Outer MapCollection cost (21) must NOT be charged (127 before outer map vs 168 if it ran).
      expect(ctx.jitCost).toBe(127)
    })

    it.each([0, 2, 3] as const)('rejects 12:15 over Map(..., _ => CONTEXT.dataInputs) with mismatched mapper before flatMap cost (v%i)', (treeVersion) => {
      const block: Expr = {
        tag: 'BlockValue',
        items: [{ tag: 'ValDef', id: 2, tpeArgs: [], rhs: collIntToCollInt }],
        result: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 15,
          explicitTypeArgs: {},
          obj: mapOfDataInputs,
          args: [{ tag: 'ValUse', valId: 2, tpe: { tag: 'SFunc', args: [collIntTpe], result: collIntTpe, tpeParams: [] } }],
        },
      }
      const tree = parseBody(block, treeVersion)
      const ctx = makeContext({ treeVersion, activatedScriptVersion: 3, dataInputs: [] })
      const err = captureEvalError(() => evaluateWith(tree, ctx))
      expect(err.code).toBe('unsupported-value-type')
      // Outer flatMap loop and cost (60+) must NOT be charged (127 before flatMap vs 257 if it ran).
      expect(ctx.jitCost).toBe(127)
    })

    it('follows parse-order ValDefTypeStore on shadowed ValDef with inline FuncValue mapper (accepts empty Coll[Long] as Int 0)', () => {
      // Source-derived from ValDefTypeStore.scala:9-12, ValDefSerializer.scala:48, ValUseSerializer.scala:19, values.scala:1072-1074:
      // { val v1 = Coll[Long](); val v2 = { val v1 = Coll[Int]().updateMany(Coll(), Coll()); 0 }; v1.map((x: Int) => x).size }
      // Parse-order store overwrites v1 with inner Coll[Int] (updateMany 12:21), so outer ValUse(1) types as Coll[Int];
      // runtime lexical Env evaluates v1 to empty Coll[Long](), specialization succeeds, empty input skips per-item checks, and size returns 0.
      const innerUpdateMany: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 21,
        explicitTypeArgs: {},
        obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        args: [
          { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
          { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        ],
      }
      const idFn: Expr = {
        tag: 'FuncValue',
        args: [{ id: 4, tpe: INT }],
        body: { tag: 'ValUse', valId: 4, tpe: INT },
      }
      const body: Expr = {
        tag: 'BlockValue',
        items: [
          { tag: 'ValDef', id: 1, tpeArgs: [], rhs: { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SLong' }, items: [] } },
          {
            tag: 'ValDef',
            id: 2,
            tpeArgs: [],
            rhs: {
              tag: 'BlockValue',
              items: [{ tag: 'ValDef', id: 1, tpeArgs: [], rhs: innerUpdateMany }],
              result: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } },
            },
          },
        ],
        result: {
          tag: 'SizeOf',
          input: {
            tag: 'MethodCall',
            typeId: 12,
            methodId: 3,
            explicitTypeArgs: {},
            obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } },
            args: [idFn],
          },
        },
      }
      const tree = parseBody(body, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
    })

    it('follows parse-order ValDefTypeStore on shadowed ValDef with ValUse-bound mapper (accepts empty Coll[Long] as Int 0)', () => {
      const innerUpdateMany: Expr = {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 21,
        explicitTypeArgs: {},
        obj: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        args: [
          { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
          { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        ],
      }
      const idFn: Expr = {
        tag: 'FuncValue',
        args: [{ id: 4, tpe: INT }],
        body: { tag: 'ValUse', valId: 4, tpe: INT },
      }
      const body: Expr = {
        tag: 'BlockValue',
        items: [
          { tag: 'ValDef', id: 1, tpeArgs: [], rhs: { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SLong' }, items: [] } },
          {
            tag: 'ValDef',
            id: 2,
            tpeArgs: [],
            rhs: {
              tag: 'BlockValue',
              items: [{ tag: 'ValDef', id: 1, tpeArgs: [], rhs: innerUpdateMany }],
              result: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } },
            },
          },
          { tag: 'ValDef', id: 3, tpeArgs: [], rhs: idFn },
        ],
        result: {
          tag: 'SizeOf',
          input: {
            tag: 'MethodCall',
            typeId: 12,
            methodId: 3,
            explicitTypeArgs: {},
            obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } },
            args: [{ tag: 'ValUse', valId: 3, tpe: { tag: 'SFunc', args: [INT], result: INT, tpeParams: [] } }],
          },
        },
      }
      const tree = parseBody(body, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
    })

    it('follows parse-order ValDefTypeStore on shadowed ValDef (rejects when inner parse-order def conflicts with mapper)', () => {
      // Mirror of the shadowing case above:
      // { val v1 = Coll[Int](); val v2 = { val v1 = CONTEXT.dataInputs; 0 }; v1.map((x: Int) => x).size }
      // Parse-order store overwrites v1 with inner Coll[Box], conflicting with (x: Int) => x.
      const body: Expr = {
        tag: 'BlockValue',
        items: [
          { tag: 'ValDef', id: 1, tpeArgs: [], rhs: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] } },
          {
            tag: 'ValDef',
            id: 2,
            tpeArgs: [],
            rhs: {
              tag: 'BlockValue',
              items: [{ tag: 'ValDef', id: 1, tpeArgs: [], rhs: dataInputsExpr }],
              result: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } },
            },
          },
        ],
        result: {
          tag: 'SizeOf',
          input: {
            tag: 'MethodCall',
            typeId: 12,
            methodId: 3,
            explicitTypeArgs: {},
            obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } },
            args: [{ tag: 'FuncValue', args: [{ id: 3, tpe: INT }], body: { tag: 'ValUse', valId: 3, tpe: INT } }],
          },
        },
      }
      const tree = parseBody(body, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
      expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-value-type')
    })

    it('recovers static type through Tuple and SelectField over catalogued CONTEXT.dataInputs', () => {
      const tupleSelect: Expr = {
        tag: 'SelectField',
        input: { tag: 'Tuple', items: [dataInputsExpr, { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } }] },
        fieldIndex: 1,
      }
      const tree = parseBody({
        tag: 'MethodCall',
        typeId: 12,
        methodId: 3,
        explicitTypeArgs: {},
        obj: tupleSelect,
        args: [collIntToInt],
      }, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
      expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-value-type')
    })

    it('recovers static type through Apply of a FuncValue returning catalogued CONTEXT.dataInputs', () => {
      const applied: Expr = {
        tag: 'Apply',
        func: {
          tag: 'FuncValue',
          args: [{ id: 12, tpe: INT }],
          body: dataInputsExpr,
        },
        args: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } }],
      }
      const tree = parseBody({
        tag: 'MethodCall',
        typeId: 12,
        methodId: 3,
        explicitTypeArgs: {},
        obj: applied,
        args: [collIntToInt],
      }, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
      expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-value-type')
    })

    it('recovers static type through Fold whose zero is catalogued CONTEXT.dataInputs', () => {
      const pairTpe: SType = { tag: 'STuple', items: [{ tag: 'SColl', elem: { tag: 'SBox' } }, INT] }
      const foldExpr: Expr = {
        tag: 'Fold',
        input: { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] },
        zero: dataInputsExpr,
        foldOp: {
          tag: 'FuncValue',
          args: [{ id: 12, tpe: pairTpe }],
          body: { tag: 'SelectField', input: { tag: 'ValUse', valId: 12, tpe: pairTpe }, fieldIndex: 1 },
        },
      }
      const tree = parseBody({
        tag: 'MethodCall',
        typeId: 12,
        methodId: 3,
        explicitTypeArgs: {},
        obj: foldExpr,
        args: [collIntToInt],
      }, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
      expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-value-type')
    })

    // Source-derived from values.scala:1247-1251, SType.scala:838, Evaluation.scala:54-55:
    // Apply over an STuple (produced by Coll((1,2)).apply(0), 12:10) types as NoType (NOT SAny),
    // so stypeToRType(NoType) rejects before Map, 12:3, and 12:15 cost charges.
    const tupleApplyBody: Expr = {
      tag: 'Apply',
      func: {
        tag: 'MethodCall',
        typeId: 12,
        methodId: 10,
        explicitTypeArgs: {},
        obj: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'STuple', items: [INT, INT] },
          items: [{
            tag: 'Tuple',
            items: [
              { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } },
              { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 2 } },
            ],
          }],
        },
        args: [{ tag: 'Const', tpe: INT, value: { kind: 'Int', value: 0 } }],
      },
      args: [{ tag: 'ValUse', valId: 1, tpe: INT }],
    }
    const tupleApplyMapper: Expr = {
      tag: 'FuncValue',
      args: [{ id: 1, tpe: INT }],
      body: tupleApplyBody,
    }
    const emptyInts: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] }

    it('rejects Map over empty Coll when mapper body is Apply of an STuple (types as NoType)', () => {
      const tree = parseBody({
        tag: 'SizeOf',
        input: { tag: 'Map', input: emptyInts, mapper: tupleApplyMapper },
      }, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evaluateWith(tree, ctx))
      expect(err.code).toBe('unsupported-value-type')
      // SizeOf(14) + Collection(20) + FuncValue(5) = 39 (MapCollection cost 20 NOT charged).
      expect(ctx.jitCost).toBe(39)
    })

    it('rejects 12:3 Coll.map over empty Coll when mapper body is Apply of an STuple (types as NoType)', () => {
      const tree = parseBody({
        tag: 'MethodCall',
        typeId: 12,
        methodId: 3,
        explicitTypeArgs: {},
        obj: emptyInts,
        args: [tupleApplyMapper],
      }, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evaluateWith(tree, ctx))
      expect(err.code).toBe('unsupported-value-type')
      // Collection(20) + MC overhead(4) + FuncValue(5) = 29 (MapCollection cost 20 NOT charged).
      expect(ctx.jitCost).toBe(29)
    })

    it('rejects 12:15 Coll.flatMap over empty Coll when mapper body is Apply of an STuple (types as NoType)', () => {
      const tree = parseBody({
        tag: 'MethodCall',
        typeId: 12,
        methodId: 15,
        explicitTypeArgs: {},
        obj: emptyInts,
        args: [tupleApplyMapper],
      }, 3)
      const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
      const err = captureEvalError(() => evaluateWith(tree, ctx))
      expect(err.code).toBe('unsupported-value-type')
      // Collection(20) + MC overhead(4) + FuncValue(5) = 29 (flatMap cost 60 NOT charged).
      expect(ctx.jitCost).toBe(29)
    })

    describe('memoized evalStaticExprType stays linear on depth-40 ValDef/Tuple doubling DAGs', () => {
      function buildDoublingChain(depth: number): Expr[] {
        // v1 = CONTEXT.dataInputs (uncatalogued own-SAny in exprTpe);
        // vk = (v(k-1), v(k-1)) for k = 2..depth (doubling DAG).
        const items: Expr[] = [
          { tag: 'ValDef', id: 1, tpeArgs: [], rhs: dataInputsExpr },
        ]
        for (let k = 2; k <= depth; k++) {
          const prevUse: Expr = { tag: 'ValUse', valId: k - 1, tpe: { tag: 'SAny' } }
          items.push({
            tag: 'ValDef',
            id: k,
            tpeArgs: [],
            rhs: { tag: 'Tuple', items: [prevUse, prevUse] },
          })
        }
        return items
      }

      const DEPTH = 40
      const emptyBoxes: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SBox' }, items: [] }
      const chainItems = buildDoublingChain(DEPTH)
      const tailUse: Expr = { tag: 'ValUse', valId: DEPTH, tpe: { tag: 'SAny' } }

      it('evaluates depth-40 doubling chain in MapCollection in linear time', () => {
        const body: Expr = {
          tag: 'BlockValue',
          items: chainItems,
          result: {
            tag: 'SizeOf',
            input: {
              tag: 'Map',
              input: emptyBoxes,
              mapper: { tag: 'FuncValue', args: [{ id: 100, tpe: { tag: 'SBox' } }], body: tailUse },
            },
          },
        }
        const tree = parseBody(body, 3)
        const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
        expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
      })

      it('evaluates depth-40 doubling chain in Coll.map (12:3) in linear time', () => {
        const body: Expr = {
          tag: 'BlockValue',
          items: chainItems,
          result: {
            tag: 'SizeOf',
            input: {
              tag: 'MethodCall',
              typeId: 12,
              methodId: 3,
              explicitTypeArgs: {},
              obj: emptyBoxes,
              args: [{ tag: 'FuncValue', args: [{ id: 100, tpe: { tag: 'SBox' } }], body: tailUse }],
            },
          },
        }
        const tree = parseBody(body, 3)
        const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
        expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
      })

      it('evaluates depth-40 doubling chain in Coll.flatMap (12:15) in linear time', () => {
        const body: Expr = {
          tag: 'BlockValue',
          items: chainItems,
          result: {
            tag: 'SizeOf',
            input: {
              tag: 'MethodCall',
              typeId: 12,
              methodId: 15,
              explicitTypeArgs: {},
              obj: emptyBoxes,
              args: [{
                tag: 'FuncValue',
                args: [{ id: 100, tpe: { tag: 'SBox' } }],
                body: {
                  tag: 'Map',
                  input: emptyBoxes,
                  mapper: { tag: 'FuncValue', args: [{ id: 101, tpe: { tag: 'SBox' } }], body: tailUse },
                },
              }],
            },
          },
        }
        const tree = parseBody(body, 3)
        const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
        expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
      })

      it('evaluates depth-40 SelectField(Tuple) doubling chain in Coll.flatMap (12:15) in linear time', () => {
        // Shallow output type (Coll[Box]) over an exponential expression DAG:
        // v1 = CONTEXT.dataInputs; vk = (v(k-1), v(k-1))._1
        const items: Expr[] = [
          { tag: 'ValDef', id: 1, tpeArgs: [], rhs: dataInputsExpr },
        ]
        for (let k = 2; k <= DEPTH; k++) {
          const prevUse: Expr = { tag: 'ValUse', valId: k - 1, tpe: { tag: 'SAny' } }
          items.push({
            tag: 'ValDef',
            id: k,
            tpeArgs: [],
            rhs: { tag: 'SelectField', input: { tag: 'Tuple', items: [prevUse, prevUse] }, fieldIndex: 1 },
          })
        }
        const body: Expr = {
          tag: 'BlockValue',
          items,
          result: {
            tag: 'SizeOf',
            input: {
              tag: 'MethodCall',
              typeId: 12,
              methodId: 15,
              explicitTypeArgs: {},
              obj: emptyBoxes,
              args: [{
                tag: 'FuncValue',
                args: [{ id: 100, tpe: { tag: 'SBox' } }],
                body: tailUse,
              }],
            },
          },
        }
        const tree = parseBody(body, 3)
        const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3, dataInputs: [] })
        expect(evaluateWith(tree, ctx)).toEqual({ kind: 'Int', value: 0 })
      })
    })

    describe('evalStaticExprType through BinOp (Arith/Bit), Negation, BitInversion, and jvmMethodTable completeness', () => {
      // Source-derived from trees.scala:707, 884, 902, 915, SigmaBuilder.scala:750-765,
      // methods.scala:1004-1006, and Evaluation.scala:54-55.
      const xToLong: Expr = {
        tag: 'PropertyCall',
        typeId: 4,
        methodId: 4,
        explicitTypeArgs: {},
        obj: { tag: 'ValUse', valId: 1, tpe: INT },
      }
      const oneLong: Expr = { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 1n } }
      const emptyIntsV3: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: INT, items: [] }

      it.each<[string, Expr]>([
        ['Arith BinOp (x.toLong + 1L)', { tag: 'BinOp', op: { kind: 'Arith', op: 'Plus' }, left: xToLong, right: oneLong }],
        ['Negation (-x.toLong)', { tag: 'Negation', input: xToLong }],
        ['BitInversion (~x.toLong)', { tag: 'BitInversion', input: xToLong }],
        ['Bit BinOp (x.toLong | 1L)', { tag: 'BinOp', op: { kind: 'Bit', op: 'BitOr' }, left: xToLong, right: oneLong }],
      ])('rejects empty Coll[Int]().flatMap over %s with unsupported-value-type at v3', (_label, bodyExpr) => {
        const tree = parseBody({
          tag: 'MethodCall',
          typeId: 12,
          methodId: 15,
          explicitTypeArgs: {},
          obj: emptyIntsV3,
          args: [{ tag: 'FuncValue', args: [{ id: 1, tpe: INT }], body: bodyExpr }],
        }, 3)
        const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
        expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('unsupported-value-type')
      })

      it('gives Coll[Int]().map(x => x.toLong + 1L) a concrete long array class (not unknown) for both Map and 12:3', () => {
        const mapper: Expr = {
          tag: 'FuncValue',
          args: [{ id: 1, tpe: INT }],
          body: { tag: 'BinOp', op: { kind: 'Arith', op: 'Plus' }, left: xToLong, right: oneLong },
        }
        const mapTree = parseBody({ tag: 'Map', input: emptyIntsV3, mapper }, 3)
        const mapRes = evaluateWith(mapTree, makeContext({ treeVersion: 3, activatedScriptVersion: 3 })) as CollValue
        expect(classOf(mapRes)).toEqual({ shape: 'array', specialised: false, array: 'long' })

        const mcTree = parseBody({
          tag: 'MethodCall',
          typeId: 12,
          methodId: 3,
          explicitTypeArgs: {},
          obj: emptyIntsV3,
          args: [mapper],
        }, 3)
        const mcRes = evaluateWith(mcTree, makeContext({ treeVersion: 3, activatedScriptVersion: 3 })) as CollValue
        expect(classOf(mcRes)).toEqual({ shape: 'array', specialised: false, array: 'long' })
      })

      it('widens pre-v3 Arith BinOp in evalStaticExprType (SHeader.version (Byte) + Int -> int array class)', () => {
        // SHeader.version (104:2) is Byte in EVAL_ONLY_SIGNATURES (own SAny in parse-time exprTpe);
        // below v3, Byte + Int widens to Int (SigmaBuilder.scala:750-765).
        const emptyHeaders: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SHeader' }, items: [] }
        const hdrVersion: Expr = {
          tag: 'PropertyCall',
          typeId: 104,
          methodId: 2,
          explicitTypeArgs: {},
          obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SHeader' } },
        }
        const mapper: Expr = {
          tag: 'FuncValue',
          args: [{ id: 1, tpe: { tag: 'SHeader' } }],
          body: {
            tag: 'BinOp',
            op: { kind: 'Arith', op: 'Plus' },
            left: hdrVersion,
            right: { tag: 'Const', tpe: INT, value: { kind: 'Int', value: 1 } },
          },
        }
        const tree = parseBody({ tag: 'Map', input: emptyHeaders, mapper }, 0)
        const res = evaluateWith(tree, makeContext({ treeVersion: 0, activatedScriptVersion: 3 })) as CollValue
        expect(classOf(res)).toEqual({ shape: 'array', specialised: false, array: 'int' })
      })

      it('covers every (typeId, methodId) in jvmMethodTable(0) and jvmMethodTable(3) via evalMethodSignature', () => {
        for (const tv of [0, 3]) {
          const missing: string[] = []
          for (const [typeId, methodIds] of jvmMethodTable(tv)) {
            for (const methodId of methodIds) {
              if (evalMethodSignature(typeId, methodId) === undefined) {
                missing.push(`${typeId}:${methodId}`)
              }
            }
          }
          expect(missing).toEqual([])
        }
      })

      it('resolves a 50,000-link ValUse alias chain iteratively without stack overflow (ValDefTypeStore.scala:9-12)', () => {
        // Source-derived from ValDefTypeStore.scala:9-12 & Interpreter.scala:99-107:
        // flat BlockValue ValUse alias chains are unbounded by MaxTreeDepth inside
        // DeserializeContext scripts, so evalStaticExprType must stay O(1) in JS stack depth.
        const store = new Map<number, SType>()
        const dataInputs: Expr = {
          tag: 'PropertyCall',
          typeId: 101,
          methodId: 1,
          explicitTypeArgs: {},
          obj: { tag: 'Context' },
        }
        recordValStoreBinding(store, 1, { kind: 'expr', expr: dataInputs })
        let lastUse: Expr = { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } }
        recordValUseFromStore(lastUse, store)
        const links = 50_000
        for (let id = 2; id <= links; id++) {
          recordValStoreBinding(store, id, { kind: 'expr', expr: lastUse })
          const nextUse: Expr = { tag: 'ValUse', valId: id, tpe: { tag: 'SAny' } }
          recordValUseFromStore(nextUse, store)
          lastUse = nextUse
        }
        expect(evalStaticExprType(lastUse, 3)).toEqual({ tag: 'SColl', elem: { tag: 'SBox' } })
      })

      it('resolves a 50,000-link Append ValUse chain iteratively without stack overflow (ValDefTypeStore.scala:9-12)', () => {
        // Source-derived from ValDefTypeStore.scala:9-12 & Interpreter.scala:99-107:
        // flat Append chains over ValUse aliases also stay O(1) in JS stack depth.
        const store = new Map<number, SType>()
        const dataInputs: Expr = {
          tag: 'PropertyCall',
          typeId: 101,
          methodId: 1,
          explicitTypeArgs: {},
          obj: { tag: 'Context' },
        }
        const emptyBoxes: Expr = { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SBox' }, items: [] }
        recordValStoreBinding(store, 1, { kind: 'expr', expr: dataInputs })
        let lastUse: Expr = { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } }
        recordValUseFromStore(lastUse, store)
        const links = 50_000
        for (let id = 2; id <= links; id++) {
          const rhs: Expr = { tag: 'Append', input: lastUse, col2: emptyBoxes }
          recordValStoreBinding(store, id, { kind: 'expr', expr: rhs })
          const nextUse: Expr = { tag: 'ValUse', valId: id, tpe: { tag: 'SAny' } }
          recordValUseFromStore(nextUse, store)
          lastUse = nextUse
        }
        expect(evalStaticExprType(lastUse, 3)).toEqual({ tag: 'SColl', elem: { tag: 'SBox' } })
      })
    })
  })
})
