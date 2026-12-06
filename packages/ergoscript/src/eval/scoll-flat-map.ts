/**
 * SColl.flatMap (methods.scala:982-1010). Each invocation charges for binding
 * the lambda argument. The output-length charge follows collection construction
 * (CErgoTreeEvaluator.scala:399-420).
 */

import type { MethodCall, SType, SValue } from '../mir/types'
import { NOTYPE_JVM, SANY_JVM } from '../mir/types'
import { EvalError } from './eval-context'
import type { EvalContext } from './eval-context'
import type { Env } from './env'
import { evalExpr } from './eval'
import { extractCollItems, extractFuncValue } from './_coll-helpers'
import { assertArgTypeResolved } from './_lambda'
import { assertCheckedNode, assertCheckedValue } from './_check-type'
import { exprTpe } from '../mir/expr-tpe'
import { sTypeEquals, hasSAny } from '../mir/stype-helpers'
import { dataItemType, flatMapped, empty, type CollValue } from './_coll'

// FlatMapMethod_CostKind (methods.scala:980).
const FLATMAP_OUTER_BASE = 60
const FLATMAP_OUTER_PER_CHUNK = 10
const FLATMAP_OUTER_CHUNK_SIZE = 8

/**
 * Evaluate a `SColl.flatMap` method call (methods.scala:1000-1010).
 *
 * @throws EvalError `'coll-input-not-coll'` if obj does not evaluate to Coll.
 * @throws EvalError `'lambda-not-callable'` if the method or lambda arity is invalid.
 * @throws EvalError `'coll-elem-tpe-mismatch'` if mc.args[0] is FuncValue and
 *         its arg tpe differs from input.elem (skipped for non-FuncValue lambdas).
 * @throws EvalError `'checked-value-class'` if a concrete-typed body yields a mismatched runtime value;
 *         `'lambda-result-type-mismatch'` if `exprTpe(closure.body, ctx.treeVersion ?? 0)`
 *         is neither `SColl` nor `SAny`, or an own-`SAny` itemRes is not Coll, or sub-coll
 *         elem mismatch (when outElem is concrete post-refinement).
 * @throws EvalError `'coll-length-limit-exceeded'` if construction exceeds the limit.
 * @throws EvalError `'cost-limit-exceeded'` if the outer cost charge trips it.
 */
export function evalSCollFlatMap(
  obj: SValue,
  args: SValue[],
  ctx: EvalContext,
  _explicitTypeArgs: Record<string, SType>,
  mc: MethodCall,
  // Retained for call-site signature symmetry with the dispatcher (extra.env);
  // unused since v6 P6 made lambda bodies eval in the closure's CAPTURED env
  // (lexical scoping) rather than this apply-site env.
  _env: Env
): SValue {
  // 1. Receiver shape check (sigma-rust scoll.rs:109-117).
  const inputColl = extractCollItems(obj)

  // 2. Argument check: exactly 1 lambda arg (sigma-rust scoll.rs:60-71).
  if (args.length !== 1) {
    throw new EvalError(
      `SColl.flatMap expects 1 lambda arg; got ${args.length}`,
      'lambda-not-callable'
    )
  }
  const closure = extractFuncValue(args[0]!)

  // 3. Lambda arity check (sigma-rust scoll.rs:72-77). extractFuncValue
  //    enforces argIds.length >= 1; flatMap further enforces == 1.
  if (closure.argIds.length !== 1) {
    throw new EvalError(
      `SColl.flatMap: lambda must take exactly 1 arg, got ${closure.argIds.length}`,
      'lambda-not-callable'
    )
  }

  // 4. Elem-type check.
  //    Static check via mc.args[0] when it's a FuncValue MIR node; skipped
  //    for ValUse-source lambdas because the runtime Closure SValue does not
  //    carry argTpes (mir/types.ts:149-156). Mirrors coll-map.ts.
  //    The compare target is `dataItemType(argTpe)` — the item type the data
  //    reader gives (`CoreDataSerializer.scala:176-182`), which is
  //    `SColl(SAny)` for a tuple argument of another arity than two
  //    (`:179-180`): a data `Coll[(A, B, C)]` has `elem: SColl(SAny)` and is
  //    admitted here, with the per-application check refusing non-empty
  //    inputs through the lambda's `assertCheckedValue`.
  const lambdaExpr = mc.args[0]!
  if (lambdaExpr.tag === 'FuncValue' && lambdaExpr.args.length > 0) {
    const lambdaInputTpe = lambdaExpr.args[0]!.tpe
    const dataExpected = dataItemType(lambdaInputTpe)
    if (
      !sTypeEquals(inputColl.elem, lambdaInputTpe)
      && !sTypeEquals(inputColl.elem, dataExpected)
    ) {
      throw new EvalError(
        `SColl.flatMap: input elem type ${JSON.stringify(inputColl.elem)} does not match lambda arg type ${JSON.stringify(lambdaInputTpe)} (data reader's item type ${JSON.stringify(dataExpected)})`,
        'coll-elem-tpe-mismatch'
      )
    }
  }

  // 5. Determine initial output elem type. Three branches:
  //    - SColl body type → use bodyTpe.elem (concrete path; JVM
  //      `methods.scala:1005` reads `mc.tpe.asInstanceOf[SCollection[_]].elemType`)
  //    - SAny body type  → set outElem = SAny pre-loop; refine from the first part
  //    - other body type → defensive throw: `flatMap`'s declared range is
  //      `Coll[B]`; the JVM parses a non-Coll body and fails at evaluation
  //      when reading `stypeToRType` (`Evaluation.scala:54-55`).
  const bodyTpe = exprTpe(closure.body, ctx.treeVersion ?? 0)
  let outElem: SType
  if (bodyTpe.tag === 'SColl') {
    outElem = bodyTpe.elem
  } else if (bodyTpe.tag === 'SAny') {
    outElem = { tag: 'SAny' }
  } else {
    throw new EvalError(
      `SColl.flatMap: lambda body must return Coll; got ${JSON.stringify(bodyTpe)}`,
      'lambda-result-type-mismatch'
    )
  }

  // 6. Loop: per-item env-extend + body eval + per-part collect.
  //    sigma-rust scoll.rs:127-135 — collect::<Result<Vec<Value>, _>>() then from_vec_vec.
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
    if (outElem.tag === 'SAny' && outElem !== SANY_JVM && outElem !== NOTYPE_JVM) {
      // First-iter refinement: adopt the runtime Coll's elem type.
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
