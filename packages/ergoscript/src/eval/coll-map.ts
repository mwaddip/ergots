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
 * Cost (Mixed pattern — outer `PerItemCost` + per-iter):
 *   Outer, AFTER input/mapper eval, BEFORE the loop:
 *     `addPerItemCost(20, 1, 10, inputColl.length)` — JVM
 *     `MapCollection.eval` `transformers.scala:44`: `addSeqCostNoOp(
 *       MapCollection.costKind, inputV.length)`; `costKind = PerItemCost(20,
 *       1, 10)` (`transformers.scala:52-53`).
 *   Per-iter, inside the closure, BEFORE body eval:
 *     `addCost(5)` — JVM `FuncValue.eval` `values.scala:1076`:
 *     `addFixedCost(AddToEnvironmentDesc_CostKind, ...)` = 5.
 *
 * Eval order (Mixed pattern):
 *   1. Eval input  → must be Coll (throws `'coll-input-not-coll'`).
 *   2. Eval mapper → must be Lambda (throws `'lambda-not-callable'`).
 *   3. Elem-type check: input.elem vs the mapper's declared arg type when
 *      the MIR mapper node is a FuncValue (throws `'coll-elem-tpe-mismatch'`;
 *      a shape mirror of the JVM's `FuncValue.eval`
 *      `Value.checkType(arg0._2, vArg)` which runs `isValueOfType`
 *      `SType.scala:187-213`). Skipped when the MIR mapper is no FuncValue.
 *   4. Outer cost: `addPerItemCost(20, 1, 10, n)`.
 *   5. Per item: `addCost(5)`, `env.extend(argId, item)`, eval body, read
 *      the body's `tpe` (JVM `values.scala:1080` `checkType(body, res)`:
 *      `isValueOfType` is a SHAPE check that any `Coll[_]` fits an
 *      `SCollectionType`, any `Tuple2[_,_]` a pair `STuple`, etc.
 *      `SType.scala:198-205`). Collect the result.
 *   6. Return `mapped(inputColl, outElem, outItems)` — the module does the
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
 *   We derive `outElem` from `exprTpe(e.mapper, ctx.treeVersion ?? 0)` on
 *   every MIR mapper shape whose static type is an `SFunc`. For a mapper
 *   whose `exprTpe` is `SAny` (unresolved method return types), the static
 *   range is unknown; we take the first result's runtime type for the
 *   result's `elem`, and the receiver's `elem` for an empty output — the
 *   store then runs through `arrayClassOf(outElem)` with that fallback.
 */

import type { Closure, Map, SType, SValue } from '../mir/types'
import { NOTYPE_JVM } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { evalExpr } from './eval'
import { extractFuncValue } from './_coll-helpers'
import { assertArgTypeResolved } from './_lambda'
import { assertCheckedNode, assertCheckedValue } from './_check-type'
import { exprTpe } from '../mir/expr-tpe'
import { sTypeEqualsModuloSAny, hasSAny } from '../mir/stype-helpers'
import { sValueType } from './svalue-type'
import { dataItemType, mapped, empty } from './_coll'
import type { CollValue } from './_coll'

// Outer cost: add_per_item_jit_cost(base=20, per_chunk=1, chunk_size=10, n)
// Sigma-rust ref: coll_map.rs:72
const COLL_MAP_OUTER_BASE = 20
const COLL_MAP_OUTER_PER_CHUNK = 1
const COLL_MAP_OUTER_CHUNK_SIZE = 10

// Per-iter cost: add_jit_cost(5) per element before body eval
// Sigma-rust ref: coll_map.rs:31
const COLL_MAP_PER_ITER = 5

/**
 * Evaluate a `Map` node. Mixed pattern: outer after children, per-iter in loop.
 *
 * @throws EvalError `'coll-input-not-coll'` if input does not eval to a Coll.
 * @throws EvalError `'lambda-not-callable'` if mapper does not eval to a callable Lambda.
 * @throws EvalError `'coll-elem-tpe-mismatch'` if input's elem type doesn't match mapper's declared arg type.
 * @throws EvalError `'coll-class-cast'` / `'coll-array-store'` if a mapped item's class fails the result array's store (through `mapped`).
 * @throws EvalError `'cost-limit-exceeded'` if any cost charge exceeds the limit.
 */
export function evalMap(e: Map, env: Env, ctx: EvalContext): SValue {
  // 1. Eval input and mapper — Pattern B ordering (eval children first, outer cost after).
  const inputVal = evalExpr(e.input, env, ctx)
  const mapperVal = evalExpr(e.mapper, env, ctx)
  if (inputVal.kind !== 'Coll') {
    throw new EvalError(`expected Coll SValue, got ${inputVal.kind}`, 'coll-input-not-coll')
  }
  const closure = extractFuncValue(mapperVal)

  // 3b. Elem-type check: input.elem must match `dataItemType(argTpe)` (the
  // item type `CoreDataSerializer.deserializeColl` gives for the declared
  // argument type, `:176-182`; `SColl(SAny)` for a tuple argument of another
  // arity than two, `:179-180`). A shape mirror of the JVM's `FuncValue.eval`
  // `Value.checkType(arg0._2, vArg)` = `isValueOfType`, `SType.scala:187-213`,
  // which rejects a wrong kind at each application. The TS MIR has no
  // `mapper_sfunc` field; we derive the expected input type from the mapper
  // Expr when it is a FuncValue node (e.mapper.args[0].tpe). When the mapper
  // is not a FuncValue node (ValUse, If, etc.), skip — `extractFuncValue`
  // above already enforces callable-at-runtime, and the per-item application
  // charges arg-bind via addCost(5).
  //
  // SAny tolerance (modulo-SAny): when the RUNTIME input collection's elem is
  // SAny we admit, as the JVM's per-application class check reads the runtime
  // value's class and passes (`reference_sany_type_checks_skip_not_fail`).
  if (e.mapper.tag === 'FuncValue' && e.mapper.args.length > 0) {
    const mapperInputTpe = e.mapper.args[0]!.tpe
    const dataExpected = dataItemType(mapperInputTpe)
    if (
      !sTypeEqualsModuloSAny(inputVal.elem, mapperInputTpe)
      && !sTypeEqualsModuloSAny(inputVal.elem, dataExpected)
    ) {
      throw new EvalError(
        `Map: input elem type ${JSON.stringify(inputVal.elem)} does not match mapper declared arg type ${JSON.stringify(mapperInputTpe)} (data reader's item type ${JSON.stringify(dataExpected)})`,
        'coll-elem-tpe-mismatch'
      )
    }
  }
  // Derive outElemTpe from `exprTpe(e.mapper, v)` on every mapper whose
  // static type is an SFunc (not just a FuncValue MIR node). JVM
  // `MapCollection.eval` reads `mapper.tpe.tRange` with no gate on the MIR
  // shape (`transformers.scala:43`): for an If of two lambdas the type is
  // the true branch's lambda type (`If.tpe = trueBranch.tpe`), so the range
  // is known at every well-typed shape.
  const mapperTpe = exprTpe(e.mapper, ctx.treeVersion ?? 0)
  return evalMappedCollection(inputVal, closure, mapperTpe.tag === 'SFunc' ? mapperTpe.result : null, ctx)
}

/**
 * Mirrors `Evaluation.stypeToRType(mapper.tpe.tRange)` (`transformers.scala:40-45`,
 * `methods.scala:862-866`, `Evaluation.scala:18-56`): recursively rejects any type
 * variable (`STypeVar`), `NoType` (`NOTYPE_JVM`), or non-unary / polymorphic `SFunc`
 * before charging `MapCollection`'s per-item cost.
 */
function assertMapRangeSupported(tpe: SType): void {
  if (tpe === NOTYPE_JVM) {
    throw new EvalError('Map: stypeToRType refuses NoType (Evaluation.scala:54-55)', 'unsupported-value-type')
  }
  switch (tpe.tag) {
    case 'STypeVar':
      throw new EvalError(
        `Map: stypeToRType refuses unresolved type variable '${tpe.name}' (Evaluation.scala:54-55)`,
        'unsupported-value-type',
      )
    case 'SColl':
    case 'SOption':
      assertMapRangeSupported(tpe.elem)
      return
    case 'STuple':
      for (const item of tpe.items) assertMapRangeSupported(item)
      return
    case 'SFunc':
      if (tpe.args.length !== 1 || (tpe.tpeParams !== undefined && tpe.tpeParams.length > 0)) {
        throw new EvalError(
          `Map: stypeToRType refuses non-unary or polymorphic SFunc (Evaluation.scala:54-55)`,
          'unsupported-value-type',
        )
      }
      assertMapRangeSupported(tpe.args[0]!)
      assertMapRangeSupported(tpe.result)
      return
    default:
      return
  }
}

/** Shared collection map body (methods.scala:862-866, transformers.scala:38-53). */
export function evalMappedCollection(
  inputColl: CollValue,
  closure: Closure,
  outElemTpe: SType | null,
  ctx: EvalContext,
): SValue {
  if (outElemTpe !== null) {
    assertMapRangeSupported(outElemTpe)
  }
  // 4. Outer cost: add_per_item_jit_cost(20, 1, 10, n) — BEFORE the loop.
  // Sigma-rust coll_map.rs:72: ctx.add_per_item_jit_cost(20, 1, 10, normalized_input_vals.len())?;
  ctx.addPerItemCost(
    COLL_MAP_OUTER_BASE,
    COLL_MAP_OUTER_PER_CHUNK,
    COLL_MAP_OUTER_CHUNK_SIZE,
    inputColl.items.length
  )

  const argId = closure.argIds[0]!

  // 5. Loop: per-iter cost + env-extend + body eval + body-tpe read.
  // Mirrors JVM `FuncValue.eval` `values.scala:1069-1086`: for each item
  // bind the arg (charging 5 for `AddToEnvironmentDesc`), evaluate the body,
  // then `Value.checkType(body, res)` = `isValueOfType` — a SHAPE check that
  // any `Coll[_]` fits an `SCollectionType`, any `Tuple2[_,_]` fits a pair
  // `STuple`, etc. (`SType.scala:198-205`). The JVM's per-element RANGE
  // check is shape-only: a `Coll[Long]` passes a lambda whose range is
  // `Coll[Coll[Int]]`, and an empty `Coll[GroupElement]` passes one whose
  // range is `Coll[Coll[Box]]` (SANTA `Coll.reference_store_ops` rows #20,
  // #37). The JVM's rejection of a misfit is the per-item array store in
  // `MapCollection.eval` (`transformers.scala:45`), which the module's
  // `mapped` call below makes.
  const outItems: SValue[] = []
  for (const item of inputColl.items) {
    // Reject applying a lambda whose arg type is an unresolved type var (the JVM's
    // "Unknown type T" throw at stypeToRType, Evaluation.scala:54-55). Per-element,
    // so an empty input never binds.
    assertArgTypeResolved(closure.argTpes[0]!)
    // FuncValue.eval (values.scala:1074): Value.checkType reads the arg's declared type and the
    // value's class against the item, before the AddToEnvironmentDesc 5 is charged and before
    // the body is evaluated. Per-element ⇒ an empty input never checks. See eval/_check-type.ts.
    assertCheckedValue(closure.argTpes[0]!, item, ctx.treeVersion ?? 0)
    // Per-iter cost: 5 for `AddToEnvironmentDesc` (JVM values.scala:1076).
    ctx.addCost(COLL_MAP_PER_ITER)
    const bodyEnv = closure.capturedEnv.extend(argId, item)
    const itemRes = evalExpr(closure.body, bodyEnv, ctx)
    // Lambda body (`data/shared/src/main/scala/sigma/ast/values.scala:1080`:
    // `Value.checkType(body, res)`): the body's declared type and the value's class, after each
    // application. See eval/_check-type.ts.
    assertCheckedNode(closure.body, itemRes, ctx)
    outItems.push(itemRes)
  }

  // 6. Determine the output's elem type for the result Coll, and the store
  // runs at it in `mapped` (which the module turns into the correct class
  // via `arrayClassOf(outElem)`).
  //
  // Prefer the static outElemTpe (= `exprTpe(mapper).result` = JVM
  // `mapper.tpe.tRange`, `transformers.scala:38-46`, `values.scala:1050-1064`).
  // If that is wholly concrete (no SAny at any depth), use it. Otherwise
  // recover the concrete elem from the first runtime item; for an empty output
  // with an unknown mapper range, keep ergots' own unresolved SAny.
  const staticConcrete = outElemTpe !== null && !hasSAny(outElemTpe)
  const outElem: SType =
    staticConcrete
      ? outElemTpe!
      : outItems.length > 0
        ? sValueType(outItems[0]!)
        : (outElemTpe ?? { tag: 'SAny' })

  // Where the mapper's static range type is not concrete (either `exprTpe`
  // is not `SFunc`, or it is `SFunc` but the range holds `SAny` at any
  // depth) and the output is empty, the result is the empty collection of
  // unknown class. The JVM has the real range at this call and gives the
  // result its array; ergots cannot name it. A class made from the
  // receiver's item type is a guess like any other, so this arm takes the
  // one fact that `outElemTpe` encoded (`staticConcrete`) rather than a
  // second test on `outElem`.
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

