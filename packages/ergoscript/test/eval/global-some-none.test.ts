/**
 * v6 P4 — SGlobal.some (MethodCall, 106:9) and SGlobal.none (PropertyCall, 106:10)
 * eval handlers.
 *
 * JVM source: methods.scala:1986-1999 — both `FixedCost(JitCost(5))`, V3-gated
 * (`isV3OrLaterErgoTreeVersion`). `some(value: T): Option[T]` is a MethodCall
 * opcode (1 arg); `none[T](): Option[T]` is a PropertyCall opcode (0 args).
 *
 * Cost (DERIVED — consensus-load-bearing, asserted exactly):
 *   - `Global.some[Byte](Const 0)` (MethodCall):
 *       4 (dispatcher) + 5 (Global arm) + 5 (Const arg) + 5 (handler) = 19
 *   - `Global.none[Byte]()` (PropertyCall):
 *       4 (dispatcher) + 5 (Global arm) + 5 (handler) = 14
 *
 * Modeled on test/eval/sglobal-group-generator.test.ts (the 106:1 handler test).
 */

import { describe, expect, it } from 'vitest'
import { evalMethodCall, evalPropertyCall } from '../../src/eval/method-call'
import { Env } from '../../src/eval/env'
import { makeContext, EvalError } from '../../src/eval/eval-context'
import { evaluateWith } from '../../src/eval/evaluate'
import { parseTree } from '../../src/wire/ergo-tree'
import type { MethodCall as MethodCallExpr, PropertyCall as PropertyCallExpr, SType } from '../../src/mir/types'

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function v3TreeHex(bodyHex: string): string {
  const len = bodyHex.length / 2
  const vlq = len < 0x80 ? len.toString(16).padStart(2, '0') : ((len & 0x7f) | 0x80).toString(16).padStart(2, '0') + (len >> 7).toString(16).padStart(2, '0')
  return '0b' + vlq + bodyHex
}

const SBYTE: SType = { tag: 'SByte' }

// Const 0 / Const 1 of type Byte — the `some` argument expr.
function constByte(value: number): MethodCallExpr['args'][number] {
  return { tag: 'Const', tpe: SBYTE, value: { kind: 'Byte', value } }
}

// Global.some[T](arg) — MethodCall opcode, 1 arg, explicitTypeArgs {T}.
function someExpr(arg: MethodCallExpr['args'][number]): MethodCallExpr {
  return {
    tag: 'MethodCall',
    obj: { tag: 'Global' },
    typeId: 106,
    methodId: 9,
    args: [arg],
    explicitTypeArgs: { T: SBYTE },
  }
}

// Global.none[T]() — PropertyCall opcode, 0 args, explicitTypeArgs {T}.
function noneExpr(): PropertyCallExpr {
  return {
    tag: 'PropertyCall',
    obj: { tag: 'Global' },
    typeId: 106,
    methodId: 10,
    explicitTypeArgs: { T: SBYTE },
  }
}

describe('SGlobal.some (106:9) handler — v6 P4', () => {
  it('Global.some[Byte](Const 0) at treeVersion 3 → Some(Byte 0), cost 19', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const result = evalMethodCall(someExpr(constByte(0)), Env.empty(), ctx)
    expect(result).toEqual({ kind: 'Option', elem: SBYTE, value: { kind: 'Byte', value: 0 } })
    expect(ctx.jitCost).toBe(19)
  })

  it('Global.some[Byte](Const 1) at treeVersion 3 → Some(Byte 1)', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const result = evalMethodCall(someExpr(constByte(1)), Env.empty(), ctx)
    expect(result).toEqual({ kind: 'Option', elem: SBYTE, value: { kind: 'Byte', value: 1 } })
    expect(ctx.jitCost).toBe(19)
  })
})

describe('SGlobal.none (106:10) handler — v6 P4', () => {
  it('Global.none[Byte]() at treeVersion 3 → None (elem Byte), cost 14', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const result = evalPropertyCall(noneExpr(), Env.empty(), ctx)
    expect(result).toEqual({ kind: 'Option', elem: SBYTE, value: null })
    expect(ctx.jitCost).toBe(14)
  })
})

describe('SGlobal.some / none — V3 gate (minVersion 3)', () => {
  it('Global.some at treeVersion 2 throws EvalError(tree-version-too-low)', () => {
    const ctx = makeContext({ treeVersion: 2 })
    expect(() => evalMethodCall(someExpr(constByte(0)), Env.empty(), ctx)).toThrowError(EvalError)
    try {
      makeContext({ treeVersion: 2 })
      evalMethodCall(someExpr(constByte(0)), Env.empty(), makeContext({ treeVersion: 2 }))
    } catch (err) {
      expect((err as EvalError).code).toBe('tree-version-too-low')
    }
  })

  it('Global.none at treeVersion 2 throws EvalError(tree-version-too-low)', () => {
    const ctx = makeContext({ treeVersion: 2 })
    expect(() => evalPropertyCall(noneExpr(), Env.empty(), ctx)).toThrowError(EvalError)
    try {
      evalPropertyCall(noneExpr(), Env.empty(), makeContext({ treeVersion: 2 }))
    } catch (err) {
      expect((err as EvalError).code).toBe('tree-version-too-low')
    }
  })
})

describe('SGlobal.some / none — handler arity guards (V3)', () => {
  // `none` built as a MethodCall with 1 arg → handler's own 0-arg guard throws.
  it('none (106:10) as a MethodCall with 1 arg throws EvalError', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const badNone: MethodCallExpr = {
      tag: 'MethodCall',
      obj: { tag: 'Global' },
      typeId: 106,
      methodId: 10,
      args: [constByte(0)],
      explicitTypeArgs: { T: SBYTE },
    }
    expect(() => evalMethodCall(badNone, Env.empty(), ctx)).toThrowError(EvalError)
  })

  // `some` built as a PropertyCall (0 args) → handler's own 1-arg guard throws.
  it('some (106:9) as a PropertyCall (0 args) throws EvalError', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const badSome: PropertyCallExpr = {
      tag: 'PropertyCall',
      obj: { tag: 'Global' },
      typeId: 106,
      methodId: 9,
      explicitTypeArgs: { T: SBYTE },
    }
    expect(() => evalPropertyCall(badSome, Env.empty(), ctx)).toThrowError(EvalError)
  })
})

describe('SGlobal.some (106:9) explicit STypeVar specialization via argument unification', () => {
  const qVar = '670151'   // STypeVar("Q")
  const tVar = '670154'   // STypeVar("T")
  const optQ = '24670151' // Option[Q]
  const collQ = '0c670151' // Coll[Q]
  // OptionGet(If(false, 1, Some(1)).map((x: Int) => 1)): static type STypeVar("R"), runtime Int(1).
  const optGetR = 'e4dc24079501000402dc6a09dd0104020401d90101040402'

  function runV3(bodyHex: string) {
    const tree = parseTree(hexToBytes(v3TreeHex(bodyHex)), { activatedVersion: 3 })
    const ctx = makeContext({ treeVersion: 3 })
    const value = evaluateWith(tree, ctx)
    return { value, cost: ctx.jitCost }
  }

  it('Global.some[Q](1) unifies Q := SInt and returns Some(1) at cost 19', () => {
    const { value, cost } = runV3('dc6a09dd010402' + qVar)
    expect(value).toEqual({ kind: 'Option', elem: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } })
    expect(cost).toBe(19)
  })

  it('Global.some[T](1) unifies T := SInt and returns Some(1) at cost 19', () => {
    const { value, cost } = runV3('dc6a09dd010402' + tVar)
    expect(value).toEqual({ kind: 'Option', elem: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } })
    expect(cost).toBe(19)
  })

  it('Global.serialize(Global.some[Q](1)) serializes Option[Int] as [1, 2] at cost 42', () => {
    const { value, cost } = runV3('dc6a03dd01dc6a09dd010402' + qVar)
    expect(value.kind).toBe('Coll')
    if (value.kind === 'Coll') {
      expect(value.items).toEqual([{ kind: 'Byte', value: 1 }, { kind: 'Byte', value: 2 }])
    }
    expect(cost).toBe(42)
  })

  it('Global.some[Option[Q]](Global.none[Int]) unifies Q := SInt and accepts at cost 28', () => {
    const { value, cost } = runV3('dc6a09dd01db6a0add04' + optQ)
    expect(value).toEqual({
      kind: 'Option',
      elem: { tag: 'SOption', elem: { tag: 'SInt' } },
      value: { kind: 'Option', elem: { tag: 'SInt' }, value: null },
    })
    expect(cost).toBe(28)
  })

  it('Global.some[Coll[Q]](Coll[Int]()) unifies Q := SInt and accepts at cost 19', () => {
    const { value, cost } = runV3('dc6a09dd011000' + collQ)
    expect(value.kind).toBe('Option')
    if (value.kind === 'Option') {
      expect(value.elem).toEqual({ tag: 'SColl', elem: { tag: 'SInt' } })
      expect(value.value?.kind).toBe('Coll')
    }
    expect(cost).toBe(19)
  })

  it('Global.some[Q](OptionGet(optMapR)) rejects when argument static type is unspecialized STypeVar(R)', () => {
    expect(() => runV3('dc6a09dd01' + optGetR + qVar)).toThrowError(EvalError)
  })

  it('Global.some[Int](OptionGet(optMapR)) accepts with explicit concrete SInt at cost 102', () => {
    const { value, cost } = runV3('dc6a09dd01' + optGetR + '04')
    expect(value).toEqual({ kind: 'Option', elem: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } })
    expect(cost).toBe(102)
  })

  it('If(false, 1, Global).some[Q](1) rejects because non-Global receiver prevents unification', () => {
    // If(false, 1, Global) = 95 01 00 04 02 dd
    expect(() => runV3('dc6a099501000402dd010402' + qVar)).toThrowError(EvalError)
  })

  it('Global.some[Coll[T]](Coll[Int]()) unifies nested self-named T := SInt and accepts at cost 19', () => {
    const { value, cost } = runV3('dc6a09dd0110000c670154')
    expect(value.kind).toBe('Option')
    if (value.kind === 'Option') {
      expect(value.elem).toEqual({ tag: 'SColl', elem: { tag: 'SInt' } })
    }
    expect(cost).toBe(19)
  })

  it('Global.fromBigEndianBytes[SFunc([Int], Int, [T])] rejects in extraDescriptors BEFORE evaluating args or charging FixedCost(10)', () => {
    // SFunc(args=[Int], result=Int, tpeParams=[T]) = 70 01 04 04 01 67 01 54
    // Before MethodCall.tpe's second substitution, specMethod.stype.tRange still holds tpeParams=[T],
    // so SMethod.extraDescriptors fails stypeToRType at cost 4 (dispatcher) + 5 (Global) = 9,
    // without evaluating the Coll(1.toByte) arg (+5) or charging FixedCost(10).
    const tree = parseTree(hexToBytes(v3TreeHex('dc6a05dd010e01017001040401670154')), { activatedVersion: 3 })
    const ctx = makeContext({ treeVersion: 3 })
    expect(() => evaluateWith(tree, ctx)).toThrowError(EvalError)
    expect(ctx.jitCost).toBe(9)
  })

  it('Global.deserializeTo[SFunc([Int], Int, [T])](Coll(0)) uses mc.tpe (post-2nd-subst) and charges PerItemCost before DataSerializer fails', () => {
    // mc.tpe applies {T -> SFunc([Int], Int, [T])} a second time, stripping T from root SFunc.tpeParams,
    // so stypeToRType passes, arg evaluates (+5), PerItemCost(100, 32, 32, 1) charges +132 -> 146,
    // and then parseSValue rejects SFunc (DataSerializer rule 1009).
    const tree = parseTree(hexToBytes(v3TreeHex('dc6a04dd010e01007001040401670154')), { activatedVersion: 3 })
    const ctx = makeContext({ treeVersion: 3 })
    expect(() => evaluateWith(tree, ctx)).toThrowError(EvalError)
    expect(ctx.jitCost).toBe(146)
  })
})
