/**
 * SColl.flatMap method handler (`methods.scala:982-1011`, id 15, V0+).
 *
 * Cost: Pattern B, `addPerItemCost(60, 10, 8, n)` (`CErgoTreeEvaluator.scala:399-421`,
 * `methods.scala:1000-1010`), charged after collection construction on the output length.
 * Each lambda invocation charges 5 for binding its argument.
 *
 * Notes (documented in facts/ergoscript-eval.md):
 *   (a) Output elem = specialized `FLAT_MAP_SIGNATURE` range (`evalStaticExprType`
 *       for receiver and mapper; own-`SAny` body lifted to `SColl(own SAny)` so `IV`
 *       unification still runs against known parameter types). `assertRuntimeType(outElem)`
 *       runs before the loop (`methods.scala:1006`, `Evaluation.scala:18-56`).
 *   (b) Lambda argument checking runs per element inside each lambda invocation via
 *       `assertCheckedValue(argTpe, item, treeVersion)` (`values.scala:1074`,
 *       `SType.scala:187-213`), skipping empty inputs.
 */

import type { MethodCall, SType, SValue } from '../mir/types'
import { EvalError } from './eval-context'
import type { EvalContext } from './eval-context'
import type { Env } from './env'
import { evalExpr } from './eval'
import { extractCollItems, extractFuncValue } from './_coll-helpers'
import { assertArgTypeResolved } from './_lambda'
import { assertCheckedNode, assertCheckedValue } from './_check-type'
import { exprTpe } from '../mir/expr-tpe'
import { isOwnSAny } from '../mir/jvm-types'
import { specializeMethodRange } from '../mir/method-signatures'
import { hasSAny } from '../mir/stype-helpers'
import { assertRuntimeType, flatMapped, empty, type CollValue } from './_coll'
import { FLAT_MAP_SIGNATURE, canSpecializeMapper, evalStaticExprType } from './_eval-call-tpe'

// FlatMapMethod_CostKind: PerItemCost(60, 10, 8) (methods.scala:980, 1000-1010; CErgoTreeEvaluator.scala:399-421).
const FLATMAP_OUTER_BASE = 60
const FLATMAP_OUTER_PER_CHUNK = 10
const FLATMAP_OUTER_CHUNK_SIZE = 8

/**
 * Evaluate a `SColl.flatMap` method call (`methods.scala:1000-1010`).
 *
 * @throws EvalError `'coll-input-not-coll'` if obj does not evaluate to Coll.
 * @throws EvalError `'lambda-not-callable'` if the method or lambda arity is invalid.
 * @throws EvalError `'checked-value-class'` / `'unsupported-value-type'` on per-element argument or concrete body check failure, or if `assertRuntimeType(outElem)` refuses the specialised range (`Evaluation.stypeToRType`, `methods.scala:1006`).
 * @throws EvalError `'lambda-result-type-mismatch'` on the fallback path when the
 *         mapper's static range is neither `SColl` nor ergots' own unresolved
 *         `SAny` (the JVM's `SAny` and `NoType` take this throw), or when an
 *         own-`SAny` invocation returns a non-collection; the specialised-range
 *         check is an unreachable invariant guard.
 * @throws EvalError `'coll-length-limit-exceeded'` if construction exceeds the limit.
 * @throws EvalError `'cost-limit-exceeded'` if the outer cost charge trips it.
 */
export function evalSCollFlatMap(
  obj: SValue,
  args: SValue[],
  ctx: EvalContext,
  _explicitTypeArgs?: Record<string, SType>,
  mc?: MethodCall,
  // Retained for call-site signature symmetry with the dispatcher (extra.env);
  // lambda bodies evaluate in `closure.capturedEnv` and static types follow
  // parse-order `ValUse` bindings rather than runtime `Env`.
  _env?: Env
): SValue {
  // 1. Receiver shape check (JVM methods.scala:1000-1002).
  const inputColl = extractCollItems(obj)

  // 2. Argument check: exactly 1 lambda arg (JVM methods.scala:1002-1004).
  if (args.length !== 1) {
    throw new EvalError(
      `SColl.flatMap expects 1 lambda arg; got ${args.length}`,
      'lambda-not-callable'
    )
  }
  const closure = extractFuncValue(args[0]!)

  // 3. Lambda arity check (JVM values.scala:1066-1076). extractFuncValue
  //    enforces argIds.length >= 1; flatMap further enforces == 1.
  if (closure.argIds.length !== 1) {
    throw new EvalError(
      `SColl.flatMap: lambda must take exactly 1 arg, got ${closure.argIds.length}`,
      'lambda-not-callable'
    )
  }

  // 4. Determine output element type from the specialised call type (`mc.tpe.elemType`,
  //    JVM `methods.scala:1004-1006`, `SMethod.scala:177-199`) and convert via
  //    `assertRuntimeType` BEFORE the loop (same order as `coll-map.ts`).
  //    Recover the receiver's JVM static type via `evalStaticExprType`, and when the mapper
  //    is an `SFunc` whose result is ergots' own unresolved `SAny`, lift that result to
  //    `SColl[own SAny]` for unification so `IV` still checks against the receiver element
  //    type (rejecting mismatches via `assertRuntimeType(OV)` before the loop and cost
  //    charge) while `OV` binds to own `SAny`. Direct unit calls without `mc` fall back to
  //    the closure body's static type.
  const version = ctx.treeVersion ?? 0
  let outElem: SType
  if (mc !== undefined) {
    const lambdaExpr = mc.args[0]!
    const effectiveReceiverTpe = evalStaticExprType(mc.obj, version)
    const mapperTpe = evalStaticExprType(lambdaExpr, version)
    if (!hasSAny(effectiveReceiverTpe) && canSpecializeMapper(mapperTpe)) {
      const unifyMapperTpe: SType =
        mapperTpe.tag === 'SFunc' && isOwnSAny(mapperTpe.result)
          ? { ...mapperTpe, result: { tag: 'SColl', elem: mapperTpe.result } }
          : mapperTpe
      const specialized = specializeMethodRange(
        FLAT_MAP_SIGNATURE,
        effectiveReceiverTpe,
        [unifyMapperTpe],
        mc.explicitTypeArgs,
      )
      // Invariant guard: FLAT_MAP_SIGNATURE.tRange is always SColl(OV).
      if (specialized.tag !== 'SColl') {
        throw new EvalError(
          `SColl.flatMap: specialised range must be Coll; got ${JSON.stringify(specialized)}`,
          'lambda-result-type-mismatch'
        )
      }
      outElem = specialized.elem
      assertRuntimeType(outElem)
    } else {
      const bodyTpe = mapperTpe.tag === 'SFunc' ? mapperTpe.result : exprTpe(closure.body, version)
      if (bodyTpe.tag === 'SColl') {
        outElem = bodyTpe.elem
        assertRuntimeType(outElem)
      } else if (isOwnSAny(bodyTpe)) {
        outElem = bodyTpe
      } else {
        throw new EvalError(
          `SColl.flatMap: lambda body must return Coll; got ${JSON.stringify(bodyTpe)}`,
          'lambda-result-type-mismatch'
        )
      }
    }
  } else {
    const bodyTpe = exprTpe(closure.body, version)
    if (bodyTpe.tag === 'SColl') {
      outElem = bodyTpe.elem
      assertRuntimeType(outElem)
    } else if (isOwnSAny(bodyTpe)) {
      outElem = bodyTpe
    } else {
      throw new EvalError(
        `SColl.flatMap: lambda body must return Coll; got ${JSON.stringify(bodyTpe)}`,
        'lambda-result-type-mismatch'
      )
    }
  }

  // 5. Loop: per-item env-extend + body eval + per-part collect (`methods.scala:1000-1010`).
  //    Each per-element body result is one PART (handed to `flatMapped`): the
  //    collection module reads each part's length and class to decide what
  //    the JVM's `ArrayBuilder.++=` would store (`CollsOverArrays.scala:70-73`
  //    and `:410-411`; `ArrayBuilder.ofUnit` drops; `ofRef.+=` aastore; an
  //    empty part stores nothing whatever its class — SANTA rows #37, #38).
  //    The body's shape (`kind === 'Coll'`) is checked here, matching the
  //    JVM's `FuncValue.eval` `checkType(body, res)` = `isValueOfType` which
  //    for an SColl declared range checks `x.isInstanceOf[Coll[_]]`
  //    (`core/shared/src/main/scala/sigma/ast/values.scala:1080`,
  //    `core/shared/src/main/scala/sigma/ast/SType.scala:187-213`).
  const argId = closure.argIds[0]!
  const parts: CollValue[] = []
  for (const item of inputColl.items) {
    // Reject applying a lambda whose arg type is an unresolved type var (the JVM's
    // "Unknown type T" throw at stypeToRType, Evaluation.scala:54-55). Per-element,
    // so an empty input never binds and never throws.
    assertArgTypeResolved(closure.argTpes[0]!)
    // FuncValue.eval (values.scala:1074): Value.checkType reads the arg's declared type and the
    // value's class against the item, before the AddToEnvironmentDesc 5 is charged and before
    // the body is evaluated. Per-element ⇒ an empty input never checks. See eval/_check-type.ts.
    assertCheckedValue(closure.argTpes[0]!, item, ctx.treeVersion ?? 0)
    // Per-element lambda-arg binding cost: 5 (ADD_TO_ENV_COST). JVM applies the
    // FuncValue once per element, each application charging AddToEnvironmentDesc
    // = 5 to bind the arg before the body eval (`values.scala:1047`). Binding
    // inline here without it under-charged 5/element vs JVM.
    ctx.addCost(5)
    const bodyEnv = closure.capturedEnv.extend(argId, item)
    const itemRes = evalExpr(closure.body, bodyEnv, ctx)
    // Lambda body (values.scala:1080): Value.checkType reads the body's declared type and the
    // value's class after each application. See eval/_check-type.ts.
    assertCheckedNode(closure.body, itemRes, ctx)
    if (itemRes.kind !== 'Coll') {
      throw new EvalError(
        `SColl.flatMap: lambda body returned non-Coll; got '${itemRes.kind}'`,
        'lambda-result-type-mismatch'
      )
    }
    if (hasSAny(outElem)) {
      // First-iter refinement for ergots' own unresolved SAny placeholder only
      // (JVM SANY_JVM keeps its Object array class).
      outElem = itemRes.elem
    }
    parts.push(itemRes)
  }

  // `SColl.flatMap` (methods.scala:1000-1008) calls `inputV.flatMap(mapperV)` at
  // `mc.tpe` (the call's declared range). On both receiver shapes
  // (`CollOverArray.flatMap` CollsOverArrays.scala:70-73, `PairOfCols.flatMap`
  // :410-411) the body goes through `builder.fromArray(toArray.flatMap(...))`
  // at abstract B — the module stores each part's items through the range
  // array's `ArrayBuilder` and returns the plain collection (pair routing
  // through `fromArray` on a pair range).
  //
  // An empty-input case where `outElem` stays `SAny` (the body's exprTpe
  // types as ergots' own `SAny`): the JVM has the real range at this call
  // and gives the result its array; ergots cannot name it, and the result
  // carries the unknown class. Every reader by class takes it by the
  // empty-of-the-receiver's-class rule.
  if (obj.kind !== 'Coll') throw new Error('unreachable: extractCollItems would have thrown')
  const result = parts.length === 0 && hasSAny(outElem)
    ? empty(outElem)
    : flatMapped(obj, outElem, parts)

  // The evaluator charges for res.length only after the constructor succeeds
  // (methods.scala:1004-1008; CErgoTreeEvaluator.scala:399-420).
  ctx.addPerItemCost(FLATMAP_OUTER_BASE, FLATMAP_OUTER_PER_CHUNK, FLATMAP_OUTER_CHUNK_SIZE, result.items.length)
  return result
}
