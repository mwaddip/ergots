/**
 * Static-type Negation dispatch, shallow HOF/flatMap per-element checking,
 * and untyped DeserializeRegister default + root BoolToSigmaProp wrap.
 *
 * SANTA vectors below are quoted inline at commit `889e518`; source-derived
 * regression tests serialize trees programmatically via `serializeTree`.
 */
import { describe, expect, it } from 'vitest'
import { fromArray } from '../../src/coll'
import { evaluateWith, reduceWith } from '../../src/eval/evaluate'
import { evalExpr } from '../../src/eval/eval'
import { Env } from '../../src/eval/env'
import { makeContext } from '../../src/eval/eval-context'
import { substituteDeserialize } from '../../src/eval/_substitute-deserialize'
import { parseTree, serializeTree } from '../../src/wire/ergo-tree'
import { ExprParseError } from '../../src/wire/errors'
import { exprTpe } from '../../src/mir/expr-tpe'
import { isUnparsedTree, NOTYPE_JVM, SANY_JVM, type ParsedErgoTree, type Expr } from '../../src/mir/types'
import { captureEvalError, hexToBytes, parseParsedTree, synthesizeStubBox, withoutClass } from '../_helpers'

function evalHex(hex: string) {
  const tree = parseParsedTree(hexToBytes(hex))
  const ctx = makeContext({ constants: tree.constants, treeVersion: tree.header.version, activatedScriptVersion: 3 })
  const value = evaluateWith(tree, ctx)
  return { value: withoutClass(value), cost: ctx.jitCost }
}

function evalErr(hex: string) {
  const tree = parseParsedTree(hexToBytes(hex))
  const ctx = makeContext({ constants: tree.constants, treeVersion: tree.header.version, activatedScriptVersion: 3 })
  const err = captureEvalError(() => evaluateWith(tree, ctx))
  return { code: err.code, cost: ctx.jitCost }
}

describe('Negation.mixed_width (SANTA eval/v6/authored/Negation.mixed_width.json @ 889e518)', () => {
  it.each([
    ['control-negate-long-v3-accept#0', '0b03f00502', -1n, 35],
    ['control-negate-long-v0-accept#1', '00f00502', -1n, 35],
    ['negate-if-honest-long-v3-accept#6', '0b08f095010005020504', -2n, 50],
    ['negate-if-honest-long-v0-accept#7', '00f095010005020504', -2n, 50],
  ] as const)('accepts %s', (_name, hex, wantVal, wantCost) => {
    expect(evalHex(hex)).toEqual({ value: { kind: 'Long', value: wantVal }, cost: wantCost })
  })

  it.each([
    ['negate-narrow-value-v3-errored#2', '0b08f095010005020404'],
    ['negate-narrow-value-v0-errored#3', '00f095010005020404'],
    ['negate-wide-value-v3-errored#4', '0b08f095010004020504'],
    ['negate-wide-value-v0-errored#5', '00f095010004020504'],
  ] as const)('rejects %s after charging Negation cost (30)', (_name, hex) => {
    const res = evalErr(hex)
    expect(res.code).toBe('bin-op-not-numeric')
    // SANTA blesses errored (cost: null); 50 = If(20) + Negation(30) is source-derived (trees.scala:885-890).
    expect(res.cost).toBe(50)
  })
})

describe('Coll.hof_element_type_mismatch (SANTA eval/v6/authored/Coll.hof_element_type_mismatch.json @ 889e518)', () => {
  it.each([
    ['exists-runtime-elem-accept#0', '0b14ae95010083010404028301050504d90101050101', 59],
    ['forall-runtime-elem-accept#1', '0b14af95010083010404028301050504d90101050101', 59],
    ['map-runtime-elem-accept#2', '0b1893b1ad95010083010404028301050504d901010572010402', 98],
    ['filter-runtime-elem-accept#3', '0b1893b1b595010083010404028301050504d901010501010402', 98],
    ['exists-empty-accept#8', '0b1593ae9501008301040402830005d901010401010100', 52],
    ['forall-empty-accept#9', '0b12af9501008301040402830005d90101040101', 44],
    ['map-empty-accept#10', '0b1693b1ad9501008301040402830005d901010472010400', 83],
    ['filter-empty-accept#11', '0b1693b1b59501008301040402830005d901010401010400', 83],
  ] as const)('accepts %s', (_name, hex, wantCost) => {
    expect(evalHex(hex)).toEqual({ value: { kind: 'Boolean', value: true }, cost: wantCost })
  })

  it.each([
    ['exists-node-elem-errored#4', '0b14ae95010083010404028301050504d90101040101'],
    ['forall-node-elem-errored#5', '0b14af95010083010404028301050504d90101040101'],
    ['map-node-elem-errored#6', '0b1893b1ad95010083010404028301050504d901010472010402'],
    ['filter-node-elem-errored#7', '0b1893b1b595010083010404028301050504d901010401010402'],
  ] as const)('rejects %s via per-element lambda argument check', (_name, hex) => {
    expect(evalErr(hex).code).toBe('checked-value-class')
  })
})

describe('Coll.flatMap_element_type (SANTA eval/v6/authored/Coll.flatMap_element_type.json @ 889e518)', () => {
  it('accepts flatmap-nested-lie-accept#0 (shallow SColl lambda argument check)', () => {
    expect(evalHex('0b20dc0c0f9501008301108301040402830111830105050401d9010110db0c0e7201')).toEqual({
      value: { kind: 'Coll', elem: { tag: 'SInt' }, items: [{ kind: 'Int', value: 0 }] },
      cost: 175,
    })
  })

  it('accepts flatmap-empty-accept#1 (empty input skips lambda application)', () => {
    expect(evalHex('0b1bdc0c0f950100830110830104040283001101d9010110db0c0e7201')).toEqual({
      value: { kind: 'Coll', elem: { tag: 'SInt' }, items: [] },
      cost: 114,
    })
  })

  it('rejects flatmap-long-element-errored#2 at parse (collection-item-type-mismatch)', () => {
    let caught: unknown
    try {
      parseTree(hexToBytes('0b1ddc0c0f9501008301108301040402830104050401d9010110db0c0e7201'))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ExprParseError)
    expect((caught as ExprParseError).code).toBe('collection-item-type-mismatch')
  })

  it('rejects a runtime Long element in flatMap expecting Coll[Int] via shallow Coll check', () => {
    // Source-derived from values.scala:1074 & SType.scala:198:
    // If(false, Coll[Coll[Int]](Coll[Int](1)), Coll[Long](2L)).flatMap((x: Coll[Int]) => x.indices)
    // evaluates to a runtime Long element inside a Coll; FuncValue.eval checks x: Coll[Int].
    const expr: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 15,
      explicitTypeArgs: {},
      obj: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SColl', elem: { tag: 'SInt' } },
          items: [{
            tag: 'Collection',
            kind: 'Exprs',
            elemTpe: { tag: 'SInt' },
            items: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }],
          }],
        },
        falseBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SLong' },
          items: [{ tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 2n } }],
        },
      },
      args: [{
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'SColl', elem: { tag: 'SInt' } } }],
        body: {
          tag: 'PropertyCall',
          typeId: 12,
          methodId: 14,
          explicitTypeArgs: {},
          obj: { tag: 'ValUse', valId: 1, tpe: { tag: 'SColl', elem: { tag: 'SInt' } } },
        },
      }],
    }
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))
    expect(err.code).toBe('checked-value-class')
  })
})

describe('Negation static-type dispatch edges (source-derived from trees.scala:861-890)', () => {
  it('charges 30 then rejects SUnsignedBigInt (ArithOp.impls resolves, negate throws)', () => {
    const expr: Expr = {
      tag: 'Negation',
      input: { tag: 'Const', tpe: { tag: 'SUnsignedBigInt' }, value: { kind: 'UnsignedBigInt', value: 1n } },
    }
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))
    expect(err.code).toBe('bin-op-not-numeric')
    expect(ctx.jitCost).toBe(35) // Const(5) + Negation(30)
  })

  it.each([
    ['SBoolean', { tag: 'SBoolean' as const }],
    ['SANY_JVM', SANY_JVM],
    ['NOTYPE_JVM', NOTYPE_JVM],
  ])('rejects non-numeric static type %s before charging Negation cost (30)', (_label, tpe) => {
    // Wrap in an If whose true branch holds the non-numeric static type and false branch executes
    // Const(1): exprTpe(input) returns the true branch's static type while evaluation returns Int(1).
    const wrapped: Expr = {
      tag: 'Negation',
      input: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: { tag: 'ValUse', valId: 1, tpe },
        falseBranch: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
      },
    }
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    const err = captureEvalError(() => evalExpr(wrapped, Env.empty(), ctx))
    expect(err.code).toBe('bin-op-not-numeric')
    expect(ctx.jitCost).toBe(20) // If(10) + Const(false)(5) + Const(1)(5); Negation(30) NOT charged
  })
})

describe('assertCheckedValue SUnsignedBigInt version gate (SType.scala:194, :212)', () => {
  const valUseUbi: Expr = { tag: 'ValUse', valId: 1, tpe: { tag: 'SUnsignedBigInt' } }

  it('rejects SUnsignedBigInt below treeVersion 3 with unsupported-value-type', () => {
    const ctx = makeContext({ treeVersion: 2, activatedScriptVersion: 3 })
    const env = Env.empty().extend(1, { kind: 'UnsignedBigInt', value: 7n })
    expect(captureEvalError(() => evalExpr(valUseUbi, env, ctx)).code).toBe('unsupported-value-type')
  })

  it('accepts SUnsignedBigInt at treeVersion 3', () => {
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    const env = Env.empty().extend(1, { kind: 'UnsignedBigInt', value: 7n })
    expect(evalExpr(valUseUbi, env, ctx)).toEqual({ kind: 'UnsignedBigInt', value: 7n })
  })

  it('rejects a mismatched runtime kind for SUnsignedBigInt at treeVersion 3 with checked-value-class', () => {
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    const env = Env.empty().extend(1, { kind: 'BigInt', value: 7n })
    expect(captureEvalError(() => evalExpr(valUseUbi, env, ctx)).code).toBe('checked-value-class')
  })
})

describe('ConcreteCollection runtime array store (values.scala:887-898)', () => {
  it('rejects storing a Coll item into a Coll[SigmaProp] backing array with coll-array-store', () => {
    // Models an untyped DeserializeRegister default substituting Coll[Int]() into ConcreteCollection(SSigmaProp):
    // assertCheckedNode checks the item against its own SColl[SInt] type (passes), then storeIntoArray fails.
    const expr: Expr = {
      tag: 'Collection',
      kind: 'Exprs',
      elemTpe: { tag: 'SSigmaProp' },
      items: [{
        tag: 'Collection',
        kind: 'Exprs',
        elemTpe: { tag: 'SInt' },
        items: [],
      }],
    }
    const ctx = makeContext({ treeVersion: 3, activatedScriptVersion: 3 })
    expect(captureEvalError(() => evalExpr(expr, Env.empty(), ctx)).code).toBe('coll-array-store')
  })
})

describe('DeserializeRegister root default wrap (Interpreter.toValidScriptTypeJITC)', () => {
  it('wraps a Boolean default at the spend root in BoolToSigmaProp (SANTA vectors/transaction/v6/authored/deserialize-substitution-spend.json root-boolean-default-true-accept#20 @ 889e518)', () => {
    // 00 d5 04 08 01 01 01: DeserializeRegister(R4, SSigmaProp, default = true)
    const tree = parseParsedTree(hexToBytes('00d50408010101'))
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(reduceWith(tree, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
    // 7 tree bytes * 20 (chargeTreeBytes) + 5 (Const true) + 15 (BoolToSigmaProp) = 160
    expect(ctx.jitCost).toBe(160)
  })

  // Programmatic MIR equivalent of DeserializeRegister(R4, SSigmaProp, default = Int(42))
  const nonBoolDefaultTree: ParsedErgoTree = {
    header: {
      version: 0,
      hasSize: false,
      constantSegregation: false,
      rawHeader: 0x00,
    },
    constantTypes: [],
    constants: [],
    body: {
      tag: 'DeserializeRegister',
      reg: 4,
      tpe: { tag: 'SSigmaProp' },
      default: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 42 } },
    },
  }

  it('evaluateWith returns a non-SigmaProp, non-Boolean default unchanged', () => {
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(evaluateWith(nonBoolDefaultTree, ctx)).toEqual({ kind: 'Int', value: 42 })
  })

  it('reduceWith rejects a non-SigmaProp, non-Boolean default with deserialize-tpe-mismatch', () => {
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(captureEvalError(() => reduceWith(nonBoolDefaultTree, ctx)).code).toBe('deserialize-tpe-mismatch')
  })

  it('reduceWith wraps SOption.isDefined (36:2) DR default root in BoolToSigmaProp (+15)', () => {
    // SOption.isDefined (36:2) types as SBoolean in METHOD_SIGNATURES; after untyped default
    // substitution, toValidScriptType wraps it in BoolToSigmaProp (+15).
    const defaultExpr: Expr = {
      tag: 'PropertyCall',
      typeId: 36,
      methodId: 2,
      explicitTypeArgs: {},
      obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
    }
    const defaultTpe = exprTpe(defaultExpr, 0)
    expect(defaultTpe).toEqual({ tag: 'SBoolean' })

    const tree: ParsedErgoTree = {
      header: {
        version: 0,
        hasSize: false,
        constantSegregation: false,
        rawHeader: 0x00,
      },
      constantTypes: [],
      constants: [],
      body: {
        tag: 'DeserializeRegister',
        reg: 4,
        tpe: { tag: 'SSigmaProp' },
        default: defaultExpr,
      },
    }
    const treeBytesLen = serializeTree(tree).length
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox, extension })
    expect(reduceWith(tree, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
    // chargeTreeBytes(treeBytesLen * 20) + PropertyCall(4) + GetVar(10) + SOption.isDefined(10) + BoolToSigmaProp(15)
    expect(ctx.jitCost).toBe(treeBytesLen * 20 + 39)
  })

  it.each([
    ['v0', 0, false, 0x00],
    ['v3', 3, true, 0x0b],
  ] as const)('reduceWith rejects DR under OptionGet(Option.map) yielding Boolean at tree %s', (_label, version, hasSize, rawHeader) => {
    // Source-derived from ErgoTreeSerializer.scala:173-175, values.scala:1356-1381, Interpreter.scala:177-180:
    // Root is PropertyCall(SOption.get) typed SSigmaProp at parse; after untyped default substitution the body
    // returns Boolean(true), which reduceToCryptoJITC rejects as non-SigmaProp.
    const body: Expr = {
      tag: 'PropertyCall',
      typeId: 36,
      methodId: 3,
      explicitTypeArgs: {},
      obj: {
        tag: 'MethodCall',
        typeId: 36,
        methodId: 7,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SInt' } },
        args: [{
          tag: 'FuncValue',
          args: [{ id: 1, tpe: { tag: 'SInt' } }],
          body: {
            tag: 'DeserializeRegister',
            reg: 9,
            tpe: { tag: 'SSigmaProp' },
            default: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
          },
        }],
      },
    }
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SInt' as const }, value: { kind: 'Int' as const, value: 42 } }]]),
    }
    const bytes = serializeTree({
      header: { version, hasSize, constantSegregation: false, rawHeader },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: version, selfBox, extension })
    expect(captureEvalError(() => reduceWith(parsed, ctx)).code).toBe('deserialize-tpe-mismatch')
  })

  it('box-parsed non-SigmaProp If(true, SOption.isDefined, DR) degrades on rule 1001 and reduceWith rejects it', () => {
    // Source-derived from ErgoTreeSerializer.scala:173-175 (rule 1001): SOption.isDefined (36:2)
    // is catalogued as SBoolean, so under checkType=true the sized non-SigmaProp root degrades
    // to UnparsedErgoTree and reduceWith rejects with 'unparsed-ergotree'.
    const body: Expr = {
      tag: 'If',
      condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
      trueBranch: {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
      },
      falseBranch: {
        tag: 'DeserializeRegister',
        reg: 9,
        tpe: { tag: 'SBoolean' },
        default: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
      },
    }
    const bytes = serializeTree({
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      constantTypes: [],
      constants: [],
      body,
    })
    const boxParsed = parseTree(bytes, { checkType: true, activatedVersion: 3 })
    expect(isUnparsedTree(boxParsed)).toBe(true)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 3, selfBox, extension })
    expect(captureEvalError(() => reduceWith(boxParsed, ctx)).code).toBe('unparsed-ergotree')
  })

  it.each([
    ['v0', 0, false, 0x00],
    ['v3', 3, true, 0x0b],
  ] as const)('reduceWith rejects DR default under a relation via Option.map/get with checked-value-class at tree %s', (_label, version, hasSize, rawHeader) => {
    // Source-derived from trees.scala:1225-1226 & values.scala:1355-1359:
    // SOption.map (36:7) and SOption.get (36:3) record parse-time types SOption(SInt) and SInt;
    // substitution preserves recordedCallType across rebuild, so NEQ's Value.checkType rejects Long(5n) against SInt.
    const body: Expr = {
      tag: 'BoolToSigmaProp',
      input: {
        tag: 'BinOp',
        op: { kind: 'Relation', op: 'NEq' },
        left: {
          tag: 'PropertyCall',
          typeId: 36,
          methodId: 3,
          explicitTypeArgs: {},
          obj: {
            tag: 'MethodCall',
            typeId: 36,
            methodId: 7,
            explicitTypeArgs: {},
            obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SInt' } },
            args: [{
              tag: 'FuncValue',
              args: [{ id: 1, tpe: { tag: 'SInt' } }],
              body: {
                tag: 'DeserializeRegister',
                reg: 9,
                tpe: { tag: 'SInt' },
                default: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 5n } },
              },
            }],
          },
        },
        right: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 7 } },
      },
    }
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SInt' as const }, value: { kind: 'Int' as const, value: 42 } }]]),
    }
    const bytes = serializeTree({
      header: { version, hasSize, constantSegregation: false, rawHeader },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: version, selfBox, extension })
    expect(captureEvalError(() => reduceWith(parsed, ctx)).code).toBe('checked-value-class')
  })

  it.each([
    ['v0', 0, false, 0x00],
    ['v3', 3, true, 0x0b],
  ] as const)('Negation rejects SColl.apply (12:10) over If(false, Coll[Int], Coll[Long]) at tree %s', (_label, version, hasSize, rawHeader) => {
    // Source-derived from methods.scala:940-941 & trees.scala:861-869, 879-891:
    // SColl.apply types as SInt from the If trueBranch; Negation dispatches on SInt and rejects runtime Long.
    const applyExpr: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 10,
      explicitTypeArgs: {},
      obj: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SInt' },
          items: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }],
        },
        falseBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SLong' },
          items: [{ tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 2n } }],
        },
      },
      args: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }],
    }
    const bytes = serializeTree({
      header: { version, hasSize, constantSegregation: false, rawHeader },
      constantTypes: [],
      constants: [],
      body: { tag: 'Negation', input: applyExpr },
    })
    const parsed = parseParsedTree(bytes)
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: version })
    expect(captureEvalError(() => evaluateWith(parsed, ctx)).code).toBe('bin-op-not-numeric')
  })

  it('relation checkType rejects SColl.apply (12:10) over If(false, Coll[Int], Coll[Long]) with checked-value-class at tree v3', () => {
    // Source-derived from methods.scala:940-941 & trees.scala:1225-1226:
    // SColl.apply records SInt at parse, so NEq's Value.checkType rejects runtime Long(2n).
    const applyExpr: Expr = {
      tag: 'MethodCall',
      typeId: 12,
      methodId: 10,
      explicitTypeArgs: {},
      obj: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SInt' },
          items: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }],
        },
        falseBranch: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SLong' },
          items: [{ tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 2n } }],
        },
      },
      args: [{ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } }],
    }
    const body: Expr = {
      tag: 'BoolToSigmaProp',
      input: {
        tag: 'BinOp',
        op: { kind: 'Relation', op: 'NEq' },
        left: applyExpr,
        right: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 7 } },
      },
    }
    const bytes = serializeTree({
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 3 })
    expect(captureEvalError(() => reduceWith(parsed, ctx)).code).toBe('checked-value-class')
  })

  it.each([
    ['v0', 0, false, 0x00],
    ['v3', 3, true, 0x0b],
  ] as const)('reduceWith wraps Boolean result via rootStaticType when DR default lies on If.trueBranch at tree %s', (_label, version, hasSize, rawHeader) => {
    // Source-derived from Interpreter.scala:148-156, 598-602, trees.scala:1348, ErgoLikeInterpreter.scala:37:
    // If(true, DR(R4, SigmaProp, getVar[Boolean](1).isDefined), sigmaProp(false)) substitutes the untyped
    // default onto the root's type spine (If.tpe = trueBranch.tpe), so toValidScriptTypeJITC wraps Boolean -> TrivialProp (+15).
    const body: Expr = {
      tag: 'If',
      condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
      trueBranch: {
        tag: 'DeserializeRegister',
        reg: 4,
        tpe: { tag: 'SSigmaProp' },
        default: {
          tag: 'PropertyCall',
          typeId: 36,
          methodId: 2,
          explicitTypeArgs: {},
          obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
        },
      },
      falseBranch: {
        tag: 'BoolToSigmaProp',
        input: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
      },
    }
    const bytes = serializeTree({
      header: { version, hasSize, constantSegregation: false, rawHeader },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: version, selfBox, extension })
    expect(reduceWith(parsed, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it.each([
    ['v0', 0, false, 0x00],
    ['v3', 3, true, 0x0b],
  ] as const)('reduceWith wraps Boolean result via rootStaticType when DR default sits at Fold.zero at tree %s', (_label, version, hasSize, rawHeader) => {
    // Source-derived from transformers.scala:222 (Fold.tpe = zero.tpe), ErgoLikeInterpreter.scala:37,
    // Interpreter.scala:148-156, 598-602: Fold(Coll[Int](), DR(R4, SSigmaProp, getVar[Boolean](1).isDefined), p => p._1).
    const body: Expr = {
      tag: 'Fold',
      input: { tag: 'Collection', kind: 'Exprs', elemTpe: { tag: 'SInt' }, items: [] },
      zero: {
        tag: 'DeserializeRegister',
        reg: 4,
        tpe: { tag: 'SSigmaProp' },
        default: {
          tag: 'PropertyCall',
          typeId: 36,
          methodId: 2,
          explicitTypeArgs: {},
          obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
        },
      },
      foldOp: {
        tag: 'FuncValue',
        args: [{ id: 1, tpe: { tag: 'STuple', items: [{ tag: 'SSigmaProp' }, { tag: 'SInt' }] } }],
        body: { tag: 'SelectField', input: { tag: 'ValUse', valId: 1, tpe: { tag: 'STuple', items: [{ tag: 'SSigmaProp' }, { tag: 'SInt' }] } }, fieldIndex: 1 },
      },
    }
    const bytes = serializeTree({
      header: { version, hasSize, constantSegregation: false, rawHeader },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: version, selfBox, extension })
    expect(reduceWith(parsed, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it.each([
    ['v0', 0, false, 0x00],
    ['v3', 3, true, 0x0b],
  ] as const)('reduceWith wraps Boolean result via rootStaticType through SelectField(If(Tuple(DR, 1), Tuple(sigmaProp(false), 1)), 1) at tree %s', (_label, version, hasSize, rawHeader) => {
    // Source-derived from transformers.scala:294, trees.scala:1351, values.scala:812, Interpreter.scala:148-156, 598-602.
    const drExpr: Expr = {
      tag: 'DeserializeRegister',
      reg: 4,
      tpe: { tag: 'SSigmaProp' },
      default: {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
      },
    }
    const body: Expr = {
      tag: 'SelectField',
      input: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
        trueBranch: { tag: 'Tuple', items: [drExpr, { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }] },
        falseBranch: {
          tag: 'Tuple',
          items: [
            { tag: 'BoolToSigmaProp', input: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } } },
            { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
          ],
        },
      },
      fieldIndex: 1,
    }
    const bytes = serializeTree({
      header: { version, hasSize, constantSegregation: false, rawHeader },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: version, selfBox, extension })
    expect(reduceWith(parsed, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it('reduceWith wraps Boolean result via rootStaticType through nested SelectField(SelectField(Tuple(Tuple(DR, 1), 2), 1), 1) at tree v3', () => {
    const drExpr: Expr = {
      tag: 'DeserializeRegister',
      reg: 4,
      tpe: { tag: 'SSigmaProp' },
      default: {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
      },
    }
    const body: Expr = {
      tag: 'SelectField',
      input: {
        tag: 'SelectField',
        input: {
          tag: 'Tuple',
          items: [
            { tag: 'Tuple', items: [drExpr, { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }] },
            { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 2 } },
          ],
        },
        fieldIndex: 1,
      },
      fieldIndex: 1,
    }
    const bytes = serializeTree({
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 3, selfBox, extension })
    expect(reduceWith(parsed, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it('reduceWith rejects If(false, DR(R4, SigmaProp, 36:2), sigmaProp(true)) at activated v3 and accepts at v1', () => {
    // Source-derived from Interpreter.scala:598-602 and trees.scala:32-51, 1351:
    // after substitution If's static type is SBoolean (from SOption.isDefined 36:2 on trueBranch),
    // so toValidScriptTypeJITC wraps the root in BoolToSigmaProp. Taking falseBranch yields
    // SigmaProp(true), which BoolToSigmaProp rejects at activated >= 2 ('bin-op-not-boolean') and
    // passes through at activated < 2.
    const body: Expr = {
      tag: 'If',
      condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
      trueBranch: {
        tag: 'DeserializeRegister',
        reg: 4,
        tpe: { tag: 'SSigmaProp' },
        default: {
          tag: 'PropertyCall',
          typeId: 36,
          methodId: 2,
          explicitTypeArgs: {},
          obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
        },
      },
      falseBranch: {
        tag: 'Const',
        tpe: { tag: 'SSigmaProp' },
        value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } },
      },
    }
    const bytesV3 = serializeTree({
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      constantTypes: [],
      constants: [],
      body,
    })
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctxV3 = makeContext({ activatedScriptVersion: 3, treeVersion: 3, selfBox })
    expect(captureEvalError(() => reduceWith(parseParsedTree(bytesV3), ctxV3)).code).toBe('bin-op-not-boolean')

    const bytesV0 = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const ctxV1 = makeContext({ activatedScriptVersion: 1, treeVersion: 0, selfBox })
    expect(reduceWith(parseParsedTree(bytesV0), ctxV1)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it('reduceWith rejects If(false, DR(R4, SigmaProp, 12:26 indexOf), sigmaProp(true)) before eval', () => {
    // Source-derived from Interpreter.scala:598-602 and methods.scala:1075:
    // SColl.indexOf (12:26) has static return type SInt, so toValidScriptTypeJITC rejects the
    // substituted If root before evaluation even though falseBranch is SigmaProp(true).
    const body: Expr = {
      tag: 'If',
      condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
      trueBranch: {
        tag: 'DeserializeRegister',
        reg: 4,
        tpe: { tag: 'SSigmaProp' },
        default: {
          tag: 'MethodCall',
          typeId: 12,
          methodId: 26,
          explicitTypeArgs: {},
          obj: { tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SInt' } }, value: fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 1 }], true) },
          args: [
            { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
            { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
          ],
        },
      },
      falseBranch: {
        tag: 'Const',
        tpe: { tag: 'SSigmaProp' },
        value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } },
      },
    }
    const bytes = serializeTree({
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      constantTypes: [],
      constants: [],
      body,
    })
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 3, selfBox })
    expect(captureEvalError(() => reduceWith(parseParsedTree(bytes), ctx)).code).toBe('deserialize-tpe-mismatch')
  })

  it('HOF shallow Coll check does not allow same-static-type v0 arithmetic to coerce Int to Long', () => {
    // Source-derived from SType.scala:198 and trees.scala:722-736:
    // Coll(Coll(1)).exists((x: Coll[Long]) => x(0) + 1L > 0L) passes the shallow Coll check on x,
    // then x(0) evaluates to Int(1) while both Plus operands have static type SLong (so no Upcast
    // is inserted at parse even at tree v0). ArithOp.eval casts both operands to Long and fails.
    const body: Expr = {
      tag: 'BoolToSigmaProp',
      input: {
        tag: 'Exists',
        input: {
          tag: 'Collection',
          kind: 'Exprs',
          elemTpe: { tag: 'SColl', elem: { tag: 'SInt' } },
          items: [{
            tag: 'Const',
            tpe: { tag: 'SColl', elem: { tag: 'SInt' } },
            value: fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 1 }], true),
          }],
        },
        condition: {
          tag: 'FuncValue',
          args: [{ id: 1, tpe: { tag: 'SColl', elem: { tag: 'SLong' } } }],
          body: {
            tag: 'BinOp',
            op: { kind: 'Relation', op: 'Gt' },
            left: {
              tag: 'BinOp',
              op: { kind: 'Arith', op: 'Plus' },
              left: {
                tag: 'ByIndex',
                input: { tag: 'ValUse', valId: 1, tpe: { tag: 'SColl', elem: { tag: 'SLong' } } },
                index: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
                default: null,
              },
              right: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 1n } },
            },
            right: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 0n } },
          },
        },
      },
    }
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const ctx = makeContext({ activatedScriptVersion: 2, treeVersion: 0 })
    expect(captureEvalError(() => evaluateWith(parseParsedTree(bytes), ctx)).code).toBe('bin-op-kind-mismatch')
  })

  it('reduceWith resolves BlockValue ValUse bound to uncatalogued 36:2 through DR default and wraps in BoolToSigmaProp', () => {
    // Source-derived from ValDefSerializer.scala:48, ValUseSerializer.scala:19, values.scala:1015,
    // and Interpreter.scala:598-602: { val b = getVar[Boolean](1).isDefined; DR(R4, SigmaProp, b) }.
    const body: Expr = {
      tag: 'BlockValue',
      items: [{
        tag: 'ValDef',
        id: 1,
        tpeArgs: [],
        rhs: {
          tag: 'PropertyCall',
          typeId: 36,
          methodId: 2,
          explicitTypeArgs: {},
          obj: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
        },
      }],
      result: {
        tag: 'DeserializeRegister',
        reg: 4,
        tpe: { tag: 'SSigmaProp' },
        default: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } },
      },
    }
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const extension = {
      values: new Map([[1, { tpe: { tag: 'SBoolean' as const }, value: { kind: 'Boolean' as const, value: true } }]]),
    }
    const ctx = makeContext({ activatedScriptVersion: 2, treeVersion: 0, selfBox, extension })
    expect(reduceWith(parsed, ctx)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it.each([
    ['left upcast', true],
    ['right upcast', false],
  ] as const)('pre-v3 arithmetic upcast to BigInt rejects a runtime BigInt on the upcast side (%s)', (_label, upcastLeft) => {
    // Source-derived from SType.scala:522-530 and SigmaBuilder.scala:674-683:
    // SBigInt.upcast accepts a runtime BigInt only at tree v3+, while SigmaBuilder inserts
    // Upcast(_, SBigInt) below v3 whenever one operand has a narrower numeric static type (e.g. Long).
    const liedLongExpr: Expr = {
      tag: 'If',
      condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
      trueBranch: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 1n } },
      falseBranch: { tag: 'Const', tpe: { tag: 'SBigInt' }, value: { kind: 'BigInt', value: 2n } },
    }
    const bigIntThree: Expr = { tag: 'Const', tpe: { tag: 'SBigInt' }, value: { kind: 'BigInt', value: 3n } }
    const body: Expr = {
      tag: 'BinOp',
      op: { kind: 'Arith', op: 'Plus' },
      left: upcastLeft ? liedLongExpr : bigIntThree,
      right: upcastLeft ? bigIntThree : liedLongExpr,
    }
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const ctx = makeContext({ activatedScriptVersion: 2, treeVersion: 0 })
    expect(captureEvalError(() => evaluateWith(parseParsedTree(bytes), ctx)).code).toBe('tree-version-too-low')
  })

  it('SOption.isDefined on GetVar(1, SAny) rejects under checkType rule 1001 matching the JVM', () => {
    // With the 199-pair catalog, SOption.isDefined (36:2) types as SBoolean and rejects an unsized
    // box tree under rule 1001 (soft-fork-without-size-bit <- root-not-sigma-prop), matching the JVM.
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body: {
        tag: 'PropertyCall',
        typeId: 36,
        methodId: 2,
        explicitTypeArgs: {},
        obj: { tag: 'GetVar', varId: 1, varTpe: SANY_JVM },
      },
    })
    let thrown: unknown
    try {
      parseTree(bytes, { checkType: true, activatedVersion: 2 })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toMatchObject({
      code: 'soft-fork-without-size-bit',
      cause: { code: 'root-not-sigma-prop' },
    })
  })

  it.each([
    ['left DR default Long with Int right', true],
    ['Int left with right DR default Long', false],
  ] as const)('pre-v3 arithmetic keeps parse-time no-upcast decision after untyped DR substitution (%s)', (_label, drOnLeft) => {
    // Source-derived from SigmaBuilder.scala:674-712, trees.scala:707,722-736,747:
    // Both operands are SInt at parse so SigmaBuilder inserts no Upcast. After substituting
    // an untyped Long default, ArithOp.eval selects impls(left.tpe) and rejects the mismatched
    // other operand rather than widening at eval.
    const drExpr: Expr = {
      tag: 'DeserializeRegister',
      reg: 4,
      tpe: { tag: 'SInt' },
      default: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 1n } },
    }
    const intOne: Expr = { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }
    const plusNode: Expr = {
      tag: 'BinOp',
      op: { kind: 'Arith', op: 'Plus' },
      left: drOnLeft ? drExpr : intOne,
      right: drOnLeft ? intOne : drExpr,
    }
    const body: Expr = {
      tag: 'BoolToSigmaProp',
      input: {
        tag: 'BinOp',
        op: { kind: 'Relation', op: 'Gt' },
        left: plusNode,
        right: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } },
      },
    }
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(captureEvalError(() => reduceWith(parsed, ctx)).code).toBe('bin-op-kind-mismatch')

    // Mirror check on exprTpe(Arith) after substitution: Plus(1, DR->Long) keeps SInt (left.tpe),
    // whereas Plus(DR->Long, 1) re-reads left.tpe as SLong (trees.scala:707).
    const substCtx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    const rebuilt = substituteDeserialize(parsed.body, parsed, substCtx, true)
    expect(rebuilt.tag).toBe('BoolToSigmaProp')
    if (rebuilt.tag === 'BoolToSigmaProp' && rebuilt.input.tag === 'BinOp') {
      expect(exprTpe(rebuilt.input.left, 0)).toEqual({ tag: drOnLeft ? 'SLong' : 'SInt' })
    }
  })

  it('pre-v3 arithmetic with parse-time right upcast rejects when left DR substitutes a narrower Int default', () => {
    // Source-derived from SigmaBuilder.scala:674-712 and trees.scala:707,722-736:
    // Plus(DR(R4, Long, default 1), HEIGHT) parses with (SLong, SInt), so the builder wraps
    // HEIGHT in Upcast(HEIGHT, SLong). After substituting Const(1) for left, left.tpe is SInt,
    // impls(SInt) runs, and the Long result of Upcast(HEIGHT, SLong) fails the Int class check.
    const body: Expr = {
      tag: 'BoolToSigmaProp',
      input: {
        tag: 'BinOp',
        op: { kind: 'Relation', op: 'Gt' },
        left: {
          tag: 'BinOp',
          op: { kind: 'Arith', op: 'Plus' },
          left: {
            tag: 'DeserializeRegister',
            reg: 4,
            tpe: { tag: 'SLong' },
            default: { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } },
          },
          right: { tag: 'GlobalVars', kind: 'Height' },
        },
        right: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 0n } },
      },
    }
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox, height: 100 })
    expect(captureEvalError(() => reduceWith(parsed, ctx)).code).toBe('bin-op-kind-mismatch')
  })

  it('pre-v3 arithmetic rebuild re-runs Upcast require on the builder-wrapped operand even in a dead branch', () => {
    // Source-derived from trees.scala:397 and Rewriter.scala:180-190:
    // If(false, Plus(DR(R4, Int, default true), 1L) > 0L, true) wraps left in Upcast(_, SLong)
    // at parse; Kiama dup rebuilds that Upcast over Const(true) and fails its numeric require.
    const body: Expr = {
      tag: 'BoolToSigmaProp',
      input: {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: {
          tag: 'BinOp',
          op: { kind: 'Relation', op: 'Gt' },
          left: {
            tag: 'BinOp',
            op: { kind: 'Arith', op: 'Plus' },
            left: {
              tag: 'DeserializeRegister',
              reg: 4,
              tpe: { tag: 'SInt' },
              default: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
            },
            right: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 1n } },
          },
          right: { tag: 'Const', tpe: { tag: 'SLong' }, value: { kind: 'Long', value: 0n } },
        },
        falseBranch: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
      },
    }
    const bytes = serializeTree({
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body,
    })
    const parsed = parseParsedTree(bytes)
    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const ctx = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(captureEvalError(() => reduceWith(parsed, ctx)).code).toBe('deserialize-rebuild-failed')
  })

  it('reduceWith keeps parse-time MethodCall (36:4) type across substitution: rejects Boolean false branch and accepts SigmaProp', () => {
    // Source-derived from values.scala:1355, MethodCallSerializer.scala:96, SMethod.scala:193-199,
    // trees.scala:1351, Interpreter.scala:171-186,598-602:
    // Option[SigmaProp].getOrElse fixes MethodCall.tpe = SSigmaProp at parse. After DR replaces
    // both children with Boolean expressions, If.tpe stays SSigmaProp (no BoolToSigmaProp wrap),
    // so a Boolean falseBranch rejects while a SigmaProp falseBranch accepts.
    const makeTree = (argExpr: Expr, falseBranch: Expr): ParsedErgoTree => {
      const body: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: {
          tag: 'MethodCall',
          typeId: 36,
          methodId: 4,
          explicitTypeArgs: {},
          obj: {
            tag: 'DeserializeRegister',
            reg: 4,
            tpe: { tag: 'SOption', elem: { tag: 'SSigmaProp' } },
            default: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
          },
          args: [argExpr],
        },
        falseBranch,
      }
      const bytes = serializeTree({
        header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
        constantTypes: [],
        constants: [],
        body,
      })
      return parseParsedTree(bytes)
    }

    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const boolTrue: Expr = { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } }
    const spTrue: Expr = { tag: 'Const', tpe: { tag: 'SSigmaProp' }, value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } } }

    // Probe B: arg is DR(R5, SigmaProp, false), falseBranch is DR(R6, SigmaProp, true) -> rejects (non-SigmaProp result).
    const treeB = makeTree(
      { tag: 'DeserializeRegister', reg: 5, tpe: { tag: 'SSigmaProp' }, default: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } } },
      { tag: 'DeserializeRegister', reg: 6, tpe: { tag: 'SSigmaProp' }, default: boolTrue },
    )
    const ctxB = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(captureEvalError(() => reduceWith(treeB, ctxB)).code).toBe('deserialize-tpe-mismatch')

    // Probe C: arg is sigmaProp(true) (mismatching substituted Option[Boolean]), falseBranch is sigmaProp(true) -> accepts.
    const treeC = makeTree(spTrue, spTrue)
    const ctxC = makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox })
    expect(reduceWith(treeC, ctxC)).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })

  it('reduceWith keeps parse-time BlockValue ValUse type for uncatalogued 36:4 across substitution', () => {
    // Source-derived from ValDefSerializer.scala:48, ValUseSerializer.scala:19, values.scala:1355:
    // ValDef binds 36:4 (Option[SigmaProp].getOrElse) typed SSigmaProp at parse; ValUse keeps
    // that parse-time type after DR substitutes Boolean children inside the ValDef's rhs.
    // Placing BlockValue in If's dead trueBranch exercises root typing without invoking 36:4.
    const makeDeadBlockTree = (argExpr: Expr, falseBranch: Expr): ParsedErgoTree => {
      const mc: Expr = {
        tag: 'MethodCall',
        typeId: 36,
        methodId: 4,
        explicitTypeArgs: {},
        obj: {
          tag: 'DeserializeRegister',
          reg: 4,
          tpe: { tag: 'SOption', elem: { tag: 'SSigmaProp' } },
          default: { tag: 'GetVar', varId: 1, varTpe: { tag: 'SBoolean' } },
        },
        args: [argExpr],
      }
      const body: Expr = {
        tag: 'If',
        condition: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: false } },
        trueBranch: {
          tag: 'BlockValue',
          items: [{ tag: 'ValDef', id: 1, tpeArgs: [], rhs: mc }],
          result: { tag: 'ValUse', valId: 1, tpe: { tag: 'SAny' } },
        },
        falseBranch,
      }
      const bytes = serializeTree({
        header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
        constantTypes: [],
        constants: [],
        body,
      })
      return parseParsedTree(bytes)
    }

    const selfBox = { ...synthesizeStubBox(), registers: {} }
    const spTrue: Expr = { tag: 'Const', tpe: { tag: 'SSigmaProp' }, value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } } }
    const boolTrue: Expr = { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } }

    const rejectTree = makeDeadBlockTree(
      { tag: 'DeserializeRegister', reg: 5, tpe: { tag: 'SSigmaProp' }, default: boolTrue },
      { tag: 'DeserializeRegister', reg: 6, tpe: { tag: 'SSigmaProp' }, default: boolTrue },
    )
    expect(captureEvalError(() => reduceWith(rejectTree, makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox }))).code)
      .toBe('deserialize-tpe-mismatch')

    const acceptTree = makeDeadBlockTree(spTrue, spTrue)
    expect(reduceWith(acceptTree, makeContext({ activatedScriptVersion: 3, treeVersion: 0, selfBox }))).toEqual({
      kind: 'SigmaProp',
      value: { tag: 'TrivialProp', value: true },
    })
  })
})
