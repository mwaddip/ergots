/**
 * Map evaluator arm.
 *
 * Applies a lambda to each element of a collection, returning a new
 * collection of the same length with transformed elements. The result's
 * class and array-store rule are the collection module's (see `mapped`
 * in `src/coll/ops.ts`, mirroring JVM `CollOverArray.map`
 * `CollsOverArrays.scala:28-31` and `PairOfCols.map` `:317-324` at 6.0.7):
 * each item is stored through the range type's `ArrayBuilder` (plain
 * receiver) or through a direct aastore (pairs receiver), and a failure is
 * `EvalError('coll-class-cast')` or `EvalError('coll-array-store')`.
 *
 * Cost (Mixed pattern: outer `PerItemCost` + per-iter):
 *   Outer, AFTER input/mapper eval, BEFORE the loop:
 *     `addPerItemCost(20, 1, 10, inputColl.length)` (JVM
 *     `MapCollection.eval` `transformers.scala:44`: `addSeqCostNoOp(
 *       MapCollection.costKind, inputV.length)`; `costKind = PerItemCost(20,
 *       1, 10)` at `transformers.scala:52-53`).
 *   Per-iter, inside the closure, BEFORE body eval:
 *     `addCost(5)` (JVM `FuncValue.eval` `values.scala:1076`:
 *     `addFixedCost(AddToEnvironmentDesc_CostKind, ...)` = 5).
 *
 * Eval order (Mixed pattern; shared with 12:3 `Coll.map` via `evalMappedCollection`):
 *   1. Eval input  → must be Coll (throws `'coll-input-not-coll'`).
 *   2. Eval mapper → must be Lambda (throws `'lambda-not-callable'`).
 *   3. `assertRuntimeType(outElemTpe)` (JVM `Evaluation.stypeToRType(mapper.tpe.tRange)`,
 *      `transformers.scala:43`, `methods.scala:862-866`); refusal `'unsupported-value-type'`,
 *      before any outer cost is charged.
 *   4. Outer cost: `addPerItemCost(20, 1, 10, n)`.
 *   5. Per item: `assertCheckedValue(argTpe, item, treeVersion)` (JVM
 *      `FuncValue.eval`'s `Value.checkType(arg0._2, vArg)`, `values.scala:1074`,
 *      `SType.scala:187-213`), `addCost(5)`, `env.extend(argId, item)`, eval body,
 *      `assertCheckedNode(body, res)` (JVM `values.scala:1080` `checkType(body, res)`:
 *      `isValueOfType` is a SHAPE check that any `Coll[_]` fits an
 *      `SCollectionType`, any `Tuple2[_,_]` a pair `STuple`, etc.
 *      `SType.scala:198-205`). Collect the result.
 *   5. Return `mapped(inputColl, outElem, outItems)` — the module does the
 *      store check per receiver shape and range class; each refusal is the
 *      JVM's `ClassCastException` (`'coll-class-cast'`) or
 *      `ArrayStoreException` (`'coll-array-store'`).
 *
 * Env-extend convention: TS Env is immutable. For each item we call
 *   env.extend(closure.argIds[0], item) to create a new scope — no
 *   save/restore needed; the previous scope is the still-live parent
 *   binding.
 *
 * Output elem type (JVM `MapCollection.eval` `transformers.scala:43`:
 *   `tResItem = Evaluation.stypeToRType(mapper.tpe.tRange)`; the store runs
 *   at that type. `MapCollection.tpe` is `SCollection(mapper.tpe.tRange)`
 *   `:38`, so the range comes from the mapper's type as the JVM reads it —
 *   for a mapper that is an `If` of two lambdas, `If.tpe = trueBranch.tpe`
 *   gives the first lambda's `SFunc` type (`values.scala:1066-1083` of
 *   `If.eval` reads this in order).
 *
 *   We derive `outElem` from `evalStaticExprType(e.mapper, ctx.treeVersion ?? 0)`
 *   on every MIR mapper shape whose static type is an `SFunc` (and 12:3 `Coll.map`
 *   passes its specialised range into `evalMappedCollection`). For a mapper
 *   whose static range still carries ergots' own `SAny` (unresolved operand),
 *   we take the first result's runtime type for the result's `elem`, and the
 *   receiver's `elem` for an empty output — the store then runs through
 *   `arrayClassOf(outElem)` with that fallback.
 */

import type { Map, SType, SValue } from '../mir/types'
import type { Env } from './env'
import { EvalError, type EvalContext } from './eval-context'
import { evalExpr } from './eval'
import { extractFuncValue } from './_coll-helpers'
import { invokeUnaryClosure } from './_lambda'
import { evalStaticExprType } from './_eval-call-tpe'
import { hasSAny } from '../mir/stype-helpers'
import { sValueType } from './svalue-type'
import { assertRuntimeType, mapped, empty } from './_coll'

// Outer cost: add_per_item_jit_cost(base=20, per_chunk=1, chunk_size=10, n)
// Sigma-rust ref: coll_map.rs:72
const COLL_MAP_OUTER_BASE = 20
const COLL_MAP_OUTER_PER_CHUNK = 1
const COLL_MAP_OUTER_CHUNK_SIZE = 10

/**
 * Evaluate a `Map` node. Mixed pattern: outer after children, per-iter in loop.
 *
 * @throws EvalError `'coll-input-not-coll'` if input does not eval to a Coll.
 * @throws EvalError `'lambda-not-callable'` if mapper does not eval to a callable Lambda.
 * @throws EvalError `'checked-value-class'` / `'unsupported-value-type'` on per-element argument check failure.
 * @throws EvalError `'coll-class-cast'` / `'coll-array-store'` if a mapped item's class fails the result array's store (through `mapped`).
 * @throws EvalError `'cost-limit-exceeded'` if any cost charge exceeds the limit.
 */
export function evalMap(e: Map, env: Env, ctx: EvalContext): SValue {
  const inputVal = evalExpr(e.input, env, ctx)
  const mapperVal = evalExpr(e.mapper, env, ctx)
  // Derive outElemTpe from the expression's static type for every mapper whose
  // static type is an SFunc (not just a FuncValue MIR node). JVM
  // `MapCollection.eval` reads `mapper.tpe.tRange` with no gate on the MIR
  // shape (`transformers.scala:43`): for an If of two lambdas the type is
  // the true branch's lambda type (`If.tpe = trueBranch.tpe`), so the range
  // is known at every well-typed shape. `evalStaticExprType` preserves
  // unresolved method type variables so `assertRuntimeType` rejects them.
  const mapperTpe = evalStaticExprType(e.mapper, ctx.treeVersion ?? 0)
  const outElemTpe: SType | null = mapperTpe.tag === 'SFunc' ? mapperTpe.result : null
  return evalMappedCollection(inputVal, mapperVal, outElemTpe, ctx)
}

/**
 * Shared map execution for `MapCollection` (`transformers.scala:38-46`, where `outElemTpe` is
 * `mapper.tpe.tRange`) and `Coll.map` 12:3 (`methods.scala:862-866`, where `outElemTpe` is
 * `mc.tpe.elemType` from `SMethod.specializeFor`).
 */
export function evalMappedCollection(
  inputVal: SValue,
  mapperVal: SValue,
  outElemTpe: SType | null,
  ctx: EvalContext,
): SValue {
  // 2. Guard: input must be Coll.
  if (inputVal.kind !== 'Coll') {
    throw new EvalError(`expected Coll SValue, got ${inputVal.kind}`, 'coll-input-not-coll')
  }
  const inputColl = inputVal

  // 3. Guard: mapper must be a callable Lambda with at least one arg.
  const closure = extractFuncValue(mapperVal)

  // 3a. Convert output element type via `Evaluation.stypeToRType` BEFORE charging
  // MapCollection's per-item cost (`transformers.scala:40-45`, `methods.scala:862-866`).
  if (outElemTpe !== null) {
    assertRuntimeType(outElemTpe)
  }

  // 4. Outer cost: PerItemCost(20, 1, 10) on inputColl.items.length, BEFORE the loop
  // (`transformers.scala:44`, `methods.scala:865`).
  ctx.addPerItemCost(
    COLL_MAP_OUTER_BASE,
    COLL_MAP_OUTER_PER_CHUNK,
    COLL_MAP_OUTER_CHUNK_SIZE,
    inputColl.items.length
  )

  const outItems: SValue[] = []
  for (const item of inputColl.items) {
    outItems.push(invokeUnaryClosure(closure, item, ctx))
  }

  // 6. Determine the output's elem type for the result Coll, and the store
  // runs at it in `mapped` (which the module turns into the correct class
  // via `arrayClassOf(outElem)`).
  //
  // Prefer the static outElemTpe (= `evalStaticExprType(mapper).result` = JVM
  // `mapper.tpe.tRange`, `transformers.scala:38-46`, `values.scala:1050-1064`, or
  // the specialised 12:3 range). If that carries no ergots-own `SAny` placeholder
  // at any depth (`!hasSAny(outElemTpe)`), use it. Otherwise recover the concrete
  // elem from the first runtime item; for an empty output with an unknown mapper
  // range, keep ergots' own unresolved SAny.
  const staticConcrete = outElemTpe !== null && !hasSAny(outElemTpe)
  const outElem: SType =
    staticConcrete
      ? outElemTpe!
      : outItems.length > 0
        ? sValueType(outItems[0]!)
        : (outElemTpe ?? { tag: 'SAny' })

  // Where the static output element type is not concrete (either
  // `evalStaticExprType` did not resolve an `SFunc` range / 12:3 range, or
  // `outElemTpe` holds ergots-own `SAny` at any depth) and the output is empty,
  // the result is the empty collection of unknown class. The JVM has the real
  // range at this call and gives the result its array; ergots cannot name it. A
  // class made from the receiver's item type is a guess like any other, so this
  // arm takes the one fact that `outElemTpe` encoded (`staticConcrete`) rather
  // than a second test on `outElem`.
  if (outItems.length === 0 && !staticConcrete) {
    return empty(outElem)
  }
  // `MapCollection.eval` (transformers.scala:40-46) calls
  // `inputV.map(mapperV)(tResItem)` at the mapper's declared range type —
  // the collection module's `mapped` does the per-item store at
  // `arrayClassOf(tRange)` by the JVM's rules:
  //   array-shape receiver → `CollOverArray.map` through
  //   `ArrayBuilder.ofXXX.+=` (CollsOverArrays.scala:28-31); plain result,
  //   pair routing on a pair range.
  //   pairs-shape receiver → `PairOfCols.map` writes `new Array[V](n);
  //   res(i) = f(..)` directly, a plain `CollOverArray` (`:317-324`).
  return mapped(inputColl, outElem, outItems)
}

