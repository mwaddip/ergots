/**
 * `SigmaPropBytes` evaluator arm — serializes a SigmaProp to its byte form.
 *
 * Cost: addPerItemCost(35, 6, 1, numNodes) where numNodes = the SigmaBoolean's
 * node count — charged AFTER eval-children (JVM `transformers.scala:337-343`).
 * sigma-rust (`sigma_prop_bytes.rs:15`) hardcodes n=1, under-charging multi-node
 * propositions vs JVM — a divergence routed to sigma-rust (santa §B1). JVM canonical.
 *
 * The prop_bytes serialization wraps the SigmaBoolean as `Const(SSigmaProp, ...)`
 * in a v0 ErgoTree with **no** constant-segregation (header byte 0x00), matching
 * sigma-rust's `SigmaProp::prop_bytes()`. Uses `sigmaPropBytesOf` from
 * `sigma/prop-bytes.ts` (distinct from the fiat-shamir `propBytes` which uses
 * constant-segregation=true for challenge computation — different bytes).
 *
 * Error codes:
 *   'sigma-prop-bytes-input-not-sigma-prop' — input evaluates to non-SigmaProp
 *   'cost-limit-exceeded'                   — cost exceeds jitCostLimit
 *   'coll-length-limit-exceeded'            — serialized propBytes exceeds MaxArrayLength (100,000)
 */

import type { SigmaBoolean, SigmaPropBytes, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { evalExpr } from './eval'
import { sigmaPropBytesOf } from '../sigma/prop-bytes'
import { WriterLimitError } from '../wire/_bounded-writer'
import { byteColl, MAX_ARRAY_LENGTH } from './_coll'

/** Charges for the proposition before building its byte collection (transformers.scala:337-350, CSigmaProp.scala:21-30). */
export function evalSigmaPropBytes(e: SigmaPropBytes, env: Env, ctx: EvalContext): SValue {
  const inputV = evalExpr(e.input, env, ctx)
  if (inputV.kind !== 'SigmaProp') {
    throw new EvalError(
      `SigmaPropBytes expects a SigmaProp input; got '${inputV.kind}'`,
      'sigma-prop-bytes-input-not-sigma-prop'
    )
  }
  // JVM `SigmaPropBytes.eval` (transformers.scala:337-343) charges
  // addSeqCost(PerItemCost(35,6,1), numNodes) where numNodes = the SigmaBoolean's
  // node count, AFTER evaluating the input. sigma-rust + our prior code hardcoded
  // n=1 (sigma_prop_bytes.rs:15) — correct only for single-node leaves; it
  // under-charges every multi-node proposition. Routed to sigma-rust in santa §B1.
  ctx.addPerItemCost(35, 6, 1, sigmaBooleanNodeCount(inputV.value))
  // JVM `SigmaPropBytes.eval`
  // (`data/shared/src/main/scala/sigma/ast/transformers.scala:332-343`)
  // returns `inputV.propBytes` → `CSigmaProp.propBytes`
  // (`core/shared/src/main/scala/sigma/data/CSigmaProp.scala:21-30`), which
  // ends `Colls.fromArray(w.toBytes)` on an `Array[Byte]` under the
  // concrete `Byte` type — specialised, and bounded by `MaxArrayLength` (100,000).
  let bytes: Uint8Array
  try {
    bytes = sigmaPropBytesOf(inputV.value, MAX_ARRAY_LENGTH)
  } catch (err) {
    if (err instanceof WriterLimitError) {
      throw new EvalError(
        `SigmaPropBytes: serialized propBytes length exceeds MaxArrayLength (${MAX_ARRAY_LENGTH})`,
        'coll-length-limit-exceeded',
        { cause: err }
      )
    }
    throw err
  }
  return byteColl(bytes, true)
}

const nodeCountMemo = new WeakMap<SigmaBoolean, number>()

/**
 * SigmaBoolean node count — JVM `numNodes` (transformers.scala:339). A leaf's
 * size is its group-element count (ProveDlog 1; ProveDhTuple 4 — its g,h,u,v);
 * TrivialProp = 1; conjectures (Cand/Cor/Cthreshold) = 1 + Σ(children). Confirmed
 * against the JVM-blessed `SigmaProp.propBytes` conformance vector
 * (dlog 111 / DHTuple 129 / CAND 141 / CTHRESHOLD 213 / COR 321).
 *
 * Memoized by node identity so shared DAGs produced via ValDef compute the exact
 * same expanded tree node count in linear time instead of exponential traversal.
 */
function sigmaBooleanNodeCount(sb: SigmaBoolean): number {
  const cached = nodeCountMemo.get(sb)
  if (cached !== undefined) return cached
  let count: number
  switch (sb.tag) {
    case 'TrivialProp':
    case 'ProveDlog':
      count = 1
      break
    case 'ProveDhTuple':
      count = 4
      break
    case 'Cand':
    case 'Cor':
    case 'Cthreshold': {
      let sum = 1
      for (const c of sb.items) sum += sigmaBooleanNodeCount(c)
      count = sum
      break
    }
  }
  nodeCountMemo.set(sb, count)
  return count
}
