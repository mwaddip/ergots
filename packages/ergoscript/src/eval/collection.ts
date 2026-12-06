/**
 * Collection arm — handles both `kind: 'Exprs'` and `kind: 'BoolConstants'`.
 *
 * Mirrors JVM `ConcreteCollection.eval` (sigma-state 6.0.7 `ast/values.scala:887-898`):
 *   1. Charge `ConcreteCollection.costKind` (Fixed(20)).
 *   2. Resolve `tElement.classTag` (`arrayClassOf(e.elemTpe)`) to allocate the target array.
 *   3. For each item in order: evaluate the item, run `Value.checkType(item, itemV)`, and store
 *      into the typed array (`is(i) = itemV`, raising `'coll-class-cast'` on a primitive unbox
 *      mismatch or `'coll-array-store'` on a reference array-store mismatch).
 *   4. Wrap the array via `Colls.fromArray(is)`.
 */

import type { Collection, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { evalExpr } from './eval'
import { assertCheckedNode } from './_check-type'
import { arrayClassOf, fromArray, storeIntoArray } from './_coll'

export function evalCollection(e: Collection, env: Env, ctx: EvalContext): SValue {
  ctx.addCost(20)
  if (e.kind === 'BoolConstants') {
    // Each boolean constant is a BooleanConstant = FixedCost(5) on the JVM
    // (Constant.costKind, sigma `values.scala`). The `Exprs` arm below already
    // pays this via each Const eval; the packed BoolConstants form converts bits
    // directly without per-element eval, so charge 5*n here to match the JVM and
    // the Exprs arm (total = 20 + 5n). sigma-rust collection.rs, commit ee4c3c3f.
    ctx.addCost(5 * e.items.length)
    // ConcreteCollection.eval (values.scala:887-898) calls Colls.fromArray at
    // an abstract element type, so fromArray's `@specialized` picks the plain
    // subclass; a pair element type routes through fromBoxedPairs to a
    // PairOfCols with plain sides.
    return fromArray(
      { tag: 'SBoolean' },
      e.items.map((b) => ({ kind: 'Boolean', value: b }) as SValue),
      false,
    )
  }
  // kind === 'Exprs': values.scala:890 allocates Array.ofDim(len)(tElement.classTag)
  // via Evaluation.stypeToRType before evaluating items; each item is checkType-verified
  // (:894) and stored into the typed array (:895) before the next item runs.
  const arrayClass = arrayClassOf(e.elemTpe)
  const items: SValue[] = []
  for (const item of e.items) {
    const v = evalExpr(item, env, ctx)
    assertCheckedNode(item, v, ctx)
    items.push(storeIntoArray(arrayClass, v))
  }
  return fromArray(e.elemTpe, items, false)
}
