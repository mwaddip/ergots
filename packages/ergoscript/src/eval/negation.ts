/**
 * Negation arm — unary numeric negate (`-x`) on numeric SValues.
 *
 * Mirrors JVM `Negation.eval` (sigma-state 6.0.7 `ast/trees.scala:885-890`):
 *   1. Evaluate `input`.
 *   2. Look up the numeric implementation from `input.tpe` (`ArithOp.impls(input.tpe.typeCode)`).
 *   3. Charge `Negation.costKind` (Fixed(30)).
 *   4. Cast `input` to that static numeric type (`i.negate(inputV)`), refusing any runtime width
 *      that disagrees with the static type in either direction (`Negation.mixed_width`).
 *
 * `Negate(MIN_K)`: Byte/Short/Int/Long WRAP two's-complement (`-MIN_K === MIN_K`, no error);
 * BigInt is 256-bit checked and raises `'arith-overflow'` on `-(2^255)`. `SUnsignedBigInt`
 * resolves in `ArithOp.impls` (:868) and rejects in `negate` after the cost charge.
 */

import type { Negation, SType, SValue } from '../mir/types'
import { isOwnSAny } from '../mir/jvm-types'
import { exprTpe } from '../mir/expr-tpe'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { evalExpr } from './eval'
import {
  bigIntToValue,
  checkRange,
  isNumeric,
  maskToKind,
  valueToBigInt,
  type NumericKind,
} from './bin-op/_numeric'

const NEGATION_COST = 30

/** Signed numeric entries of JVM `ArithOp.impls` (`trees.scala:861-867`). */
function staticSignedNumericKind(tpe: SType): NumericKind | null {
  switch (tpe.tag) {
    case 'SByte': return 'Byte'
    case 'SShort': return 'Short'
    case 'SInt': return 'Int'
    case 'SLong': return 'Long'
    case 'SBigInt': return 'BigInt'
    default: return null
  }
}

export function evalNegation(e: Negation, env: Env, ctx: EvalContext): SValue {
  const input = evalExpr(e.input, env, ctx)
  const staticTpe = exprTpe(e.input, ctx.treeVersion ?? 0)

  if (staticTpe.tag === 'SUnsignedBigInt') {
    // ArithOp.impls(SUnsignedBigInt) succeeds (trees.scala:868), then addCost(30), then
    // UnsignedBigIntIsExactIntegral.negate hits `???` (scala.NotImplementedError, UnsignedBigIntegerOps.scala:48).
    ctx.addCost(NEGATION_COST)
    throw new EvalError(
      `Negation: operand static type '${staticTpe.tag}' is not signed numeric`,
      'bin-op-not-numeric'
    )
  }

  let expectedKind: NumericKind
  if (isOwnSAny(staticTpe)) {
    // Ergots' own unresolved SAny stand-in falls back to runtime kind.
    if (!isNumeric(input.kind)) {
      throw new EvalError(
        `Negation: operand kind must be numeric, got '${input.kind}'`,
        'bin-op-not-numeric'
      )
    }
    expectedKind = input.kind
  } else {
    const resolved = staticSignedNumericKind(staticTpe)
    if (resolved === null) {
      throw new EvalError(
        `Negation: operand static type must be numeric, got '${staticTpe.tag}'`,
        'bin-op-not-numeric'
      )
    }
    expectedKind = resolved
  }

  ctx.addCost(NEGATION_COST)

  if (input.kind !== expectedKind) {
    throw new EvalError(
      `Negation: runtime operand kind '${input.kind}' does not match static type '${staticTpe.tag}'`,
      'bin-op-not-numeric'
    )
  }

  const negated = -valueToBigInt(input)
  if (expectedKind === 'BigInt') {
    checkRange(negated, expectedKind, 'arith-overflow')
    return bigIntToValue(expectedKind, negated)
  }
  return bigIntToValue(expectedKind, maskToKind(negated, expectedKind))
}
