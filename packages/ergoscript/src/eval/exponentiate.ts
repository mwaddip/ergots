/**
 * Exponentiate eval arm — Fixed(900).
 *
 * JVM sources (sigma-state 6.0.7): `trees.scala:1028-1046`,
 * `methods.scala:647-654`, `CGroupElement.scala:27-28`, and
 * `Platform.scala:105-111`.
 *
 * Scalar multiplication on secp256k1 consumes the existing BigInt, including
 * a wide value produced below tree version 3. `expPoint` reduces the scalar
 * modulo the group order and short-circuits on the identity base point
 * (returning 33 zero bytes) before delegating to `@noble/curves`.
 *
 * Ergots charges Fixed(900) before evaluating the two children; the success
 * total matches `trees.scala:1038`.
 */

import type { Exponentiate, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { evalExpr } from './eval'
import { expPoint } from '../crypto/secp256k1'

export function evalExponentiate(
  e: Exponentiate,
  env: Env,
  ctx: EvalContext,
): SValue {
  ctx.addCost(900) // Pattern A: charge BEFORE eval-children
  const leftV = evalExpr(e.left, env, ctx)
  const rightV = evalExpr(e.right, env, ctx)
  if (leftV.kind !== 'GroupElement') {
    throw new EvalError(
      `Exponentiate: expected GroupElement base, got '${leftV.kind}'`,
      'group-op-input-not-group-element',
    )
  }
  if (rightV.kind !== 'BigInt') {
    throw new EvalError(
      `Exponentiate: expected BigInt exponent, got '${rightV.kind}'`,
      'predef-input-not-bigint',
    )
  }
  // decode → identity-base guard → pointMul → encode, shared with
  // SGroupElement.expUnsigned (7:6) since v6 P7a. See crypto/secp256k1.ts.
  return { kind: 'GroupElement', value: expPoint(leftV.value, rightV.value) }
}
