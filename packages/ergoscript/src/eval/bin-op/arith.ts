/**
 * BinOp.Arith family — Plus, Minus, Multiply, Divide, Max, Min, Modulo.
 *
 * JVM dispatch and costs: trees.scala:722-736,746-848,861-869.
 * Fixed-width Divide wraps MIN / -1 to MIN at operand width (`ExactIntegral.scala:22,36-144`).
 * BigInt addition, subtraction and multiplication check the result in every
 * tree version (CBigInt.scala:39-43). BigInt division and modulo use the
 * constructor's tree-version gate (CBigInt.scala:18-20,45-47). Min and max
 * select an operand via ExactOrdering (trees.scala:823-839, BigIntegerOps.scala:127).
 *
 * Cost is per-op AND per-type (is_bigint derived from left operand). Charged
 * after both operands are evaluated and after the `ArithOp.impls` lookup on
 * the left operand's static type (`ArithOp.eval` evaluates left then right
 * then calls `companion.eval`, which does `impls(tpe.typeCode)` before
 * `addCost` at `data/shared/src/main/scala/sigma/ast/trees.scala:722-728, :734-736`).
 *
 * JIT costs (trees.scala:746-848):
 *   Plus/Minus:              15 (non-bigint) / 20 (bigint)
 *   Multiply/Divide/Modulo:  15 (non-bigint) / 25 (bigint)
 *   Max/Min:                  5 (non-bigint) / 10 (bigint)
 *
 * Calculations use JS bigint internally. `bigIntToValue` converts Byte, Short
 * and Int results back to numbers.
 */
import type { BinOp, SType, SValue, ArithOp } from '../../mir/types'
import { isOwnSAny } from '../../mir/jvm-types'
import type { Env } from '../env'
import type { EvalContext } from '../eval-context'
import { EvalError } from '../eval-context'
import { evalExpr } from '../eval'
import { arithUpcastOf, exprTpe, recordedArithUpcast, type ArithUpcast } from '../../mir/expr-tpe'
import { ExprTpeError } from '../../mir/expr-tpe-error'
import {
  applyImplicitNumericUpcast,
  isNumeric,
  valueToBigInt,
  bigIntToValue,
  checkRange,
  maskToKind,
  widerKind,
  upcastCost,
  type NumericKind,
} from './_numeric'
import { evalUBIArith } from './_ubi-binop'

// ---------------------------------------------------------------------------
// Cost table (trees.scala:746-848).
// ---------------------------------------------------------------------------

function arithCost(op: ArithOp, isBigInt: boolean): number {
  switch (op) {
    case 'Plus':
    case 'Minus':
      return isBigInt ? 20 : 15
    case 'Multiply':
    case 'Divide':
    case 'Modulo':
      return isBigInt ? 25 : 15
    case 'Max':
    case 'Min':
      return isBigInt ? 10 : 5
  }
}

// ---------------------------------------------------------------------------
// The arith static dispatch — the ArithOp.impls lookup on the LEFT operand.
// ---------------------------------------------------------------------------

/**
 * Static-type dispatch for `ArithOp.eval` (`data/shared/src/main/scala/sigma/ast/trees.scala:707, 722-736, 861-869`).
 *
 * `ArithOp.eval` evaluates `left`, then `right`, then calls `companion.eval(this, tpe.typeCode, x, y)`
 * with `tpe = left.tpe`, where `ArithOp.impls(typeCode)` has entries only for `SByte` (1), `SShort` (2),
 * `SInt` (3), `SLong` (4), `SBigInt` (6), and `SUnsignedBigInt` (9).
 *
 * 1. Any concrete non-numeric static left type (including `SANY_JVM`, `NOTYPE_JVM`, and `STypeVar`) is
 *    refused before `addCost` with `'bin-op-not-numeric'`.
 * 2. Dispatch follows the static numeric kind of `left.tpe`; a runtime value whose class disagrees
 *    rejects after `addCost` (`'bin-op-kind-mismatch'` for width/UBI mismatch, `'bin-op-not-numeric'`
 *    for non-numeric runtime values) at every tree version.
 * 3. Ergots' own unresolved `SAny` (caller-built MIR outside the 199-pair catalog) falls back to
 *    runtime-kind dispatch.
 * 4. Below tree v3, when the parse-time builder record (`recordArithUpcast`, `SigmaBuilder.scala:674-683`)
 *    wraps `left`, `evalArithOp` evaluates `left`, charges the `Upcast` cost (`trees.scala:402-405`),
 *    and validates `target.upcast` (`SType.scala:419-530`) before evaluating `right`; when it wraps
 *    `right`, both operands evaluate and the right `Upcast` runs before `impls(left.tpe)` and `addCost`.
 * 5. A runtime `UnsignedBigInt` on a signed-numeric upcast slot throws `'bin-op-not-numeric'`, and on a
 *    concrete signed-numeric static slot throws `'bin-op-kind-mismatch'`.
 */
function staticArithKind(tpe: SType): NumericKind | 'UnsignedBigInt' | null {
  switch (tpe.tag) {
    case 'SByte': return 'Byte'
    case 'SShort': return 'Short'
    case 'SInt': return 'Int'
    case 'SLong': return 'Long'
    case 'SBigInt': return 'BigInt'
    case 'SUnsignedBigInt': return 'UnsignedBigInt'
    default: return null
  }
}

/** Map a pre-v3 `Upcast` target `SNumericType` to its signed `NumericKind` (`SigmaBuilder.scala:676-679`). */
function signedNumericKind(tpe: SType): NumericKind {
  switch (tpe.tag) {
    case 'SByte': return 'Byte'
    case 'SShort': return 'Short'
    case 'SInt': return 'Int'
    case 'SLong': return 'Long'
    case 'SBigInt': return 'BigInt'
    default:
      throw new Error(`evalArithOp: unexpected pre-v3 upcast target ${tpe.tag}`)
  }
}

/** Fallback pre-v3 `applyUpcast` plan (`SigmaBuilder.scala:674-683`) for unrecorded API-built nodes. */
function fallbackPreV3ArithUpcast(e: BinOp, treeVersion: number): ArithUpcast {
  try {
    return arithUpcastOf(exprTpe(e.left, treeVersion), exprTpe(e.right, treeVersion))
  } catch (err) {
    // ArithOp.eval only reads left.tpe (trees.scala:707, 722-736); never introduce an
    // eval-time ExprTpeError from e.right on an API-built node. Re-throw any unexpected error.
    if (err instanceof ExprTpeError) return { side: 'unknown' }
    throw err
  }
}

function resolveArithStaticLeftKind(e: BinOp, treeVersion: number): NumericKind | 'UnsignedBigInt' | null {
  const leftTpe = exprTpe(e.left, treeVersion)
  if (isOwnSAny(leftTpe)) return null
  const kind = staticArithKind(leftTpe)
  if (kind === null) {
    throw new EvalError(
      `BinOp.Arith: ArithOp.impls (trees.scala:861-869) has no entry for the left operand's static type ${leftTpe.tag}; the lookup refuses before addCost (trees.scala:734-736)`,
      'bin-op-not-numeric',
    )
  }
  return kind
}

// ---------------------------------------------------------------------------
// Main evaluator.
// ---------------------------------------------------------------------------

/** sigma-state v6.0.7 trees.scala:722-736,791-802 and ExactIntegral.scala:18-31,36-144. */
export function evalArithOp(e: BinOp, env: Env, ctx: EvalContext): SValue {
  // Guard: dispatch in bin-op.ts ensures this, but be explicit for debuggability.
  if (e.op.kind !== 'Arith') throw new Error('evalArithOp: wrong kind')
  const op: ArithOp = e.op.op
  const tv = ctx.treeVersion ?? 0
  // Below v3, use the parse-time builder decision (`recordArithUpcast`), falling back
  // to live operand types only for unrecorded API-built nodes.
  const recorded = tv < 3 ? recordedArithUpcast(e) : undefined

  // Step 1 & 2: eval left, then right (`trees.scala:722-723`).
  // When the pre-v3 builder wrapped `left` in `Upcast(left, T)`, JVM `left.evalTo`
  // runs `Upcast.eval` (cost + `T.upcast`, `trees.scala:402-405`) before `right.evalTo`,
  // and `ArithOp.tpe` is `T` (`trees.scala:707`), so `impls(T)` runs with no separate
  // read of the unwrapped left operand's type.
  let lv: SValue
  let rv: SValue
  let kind: NumericKind

  if (recorded?.side === 'left') {
    const target = signedNumericKind(recorded.target)
    lv = applyImplicitNumericUpcast(evalExpr(e.left, env, ctx), target, ctx)
    rv = evalExpr(e.right, env, ctx)
    ctx.addCost(arithCost(op, target === 'BigInt'))
    if (!isNumeric(rv.kind)) {
      throw new EvalError(
        `BinOp.Arith.${op}: non-numeric right operand kind '${rv.kind}'`,
        'bin-op-not-numeric',
      )
    }
    if (rv.kind !== target) {
      throw new EvalError(
        `BinOp.Arith.${op}: right runtime kind '${rv.kind}' does not match pre-v3 upcast target ${target}`,
        'bin-op-kind-mismatch',
      )
    }
    kind = target
  } else if (recorded?.side === 'right') {
    const target = signedNumericKind(recorded.target)
    lv = evalExpr(e.left, env, ctx)
    rv = applyImplicitNumericUpcast(evalExpr(e.right, env, ctx), target, ctx)
    // `ArithOp.tpe = left.tpe` (`trees.scala:707`) re-reads the current (possibly
    // substituted) left operand; `impls` lookup runs before `addCost` (`:734-736`).
    const leftStatic = resolveArithStaticLeftKind(e, tv)
    if (leftStatic === 'UnsignedBigInt') {
      ctx.addCost(arithCost(op, false))
      throw new EvalError(
        `BinOp.Arith.${op}: right upcast target ${target} does not match UnsignedBigInt left static type`,
        'bin-op-kind-mismatch',
      )
    }
    if (leftStatic !== null) {
      ctx.addCost(arithCost(op, leftStatic === 'BigInt'))
      if (!isNumeric(lv.kind)) {
        throw new EvalError(
          `BinOp.Arith.${op}: non-numeric left operand kind '${lv.kind}'`,
          'bin-op-not-numeric',
        )
      }
      if (lv.kind !== leftStatic || target !== leftStatic) {
        throw new EvalError(
          `BinOp.Arith.${op}: runtime kinds (${lv.kind}, ${target}) do not match static left type ${leftStatic}`,
          'bin-op-kind-mismatch',
        )
      }
      kind = leftStatic
    } else {
      if (!isNumeric(lv.kind)) {
        throw new EvalError(
          `BinOp.Arith.${op}: non-numeric left operand kind '${lv.kind}'`,
          'bin-op-not-numeric',
        )
      }
      ctx.addCost(arithCost(op, lv.kind === 'BigInt'))
      if (lv.kind !== target) {
        throw new EvalError(
          `BinOp.Arith.${op}: left runtime kind '${lv.kind}' does not match right upcast target ${target}`,
          'bin-op-kind-mismatch',
        )
      }
      kind = target
    }
  } else {
    lv = evalExpr(e.left, env, ctx)
    rv = evalExpr(e.right, env, ctx)

    // For unrecorded API-built nodes below v3, infer the pre-v3 builder plan now
    // (after both operands evaluate so right-side failures surface first).
    const plan: ArithUpcast = tv >= 3
      ? { side: 'none' }
      : (recorded ?? fallbackPreV3ArithUpcast(e, tv))

    if (plan.side === 'left' || plan.side === 'right') {
      const target = signedNumericKind(plan.target)
      if (plan.side === 'left') {
        lv = applyImplicitNumericUpcast(lv, target, ctx)
      } else {
        rv = applyImplicitNumericUpcast(rv, target, ctx)
      }
      const otherVal = plan.side === 'left' ? rv : lv
      ctx.addCost(arithCost(op, target === 'BigInt'))
      if (!isNumeric(otherVal.kind)) {
        throw new EvalError(
          `BinOp.Arith.${op}: non-numeric operand kind '${otherVal.kind}'`,
          'bin-op-not-numeric',
        )
      }
      if (otherVal.kind !== target) {
        throw new EvalError(
          `BinOp.Arith.${op}: runtime kinds (${lv.kind}, ${rv.kind}) do not match pre-v3 upcast target ${target}`,
          'bin-op-kind-mismatch',
        )
      }
      kind = target
    } else {
      // Step 3: `ArithOp.impls` lookup on the LEFT operand (`trees.scala:722-736, 861-869`),
      // refusing any non-numeric concrete static left type before the node's cost is added.
      const leftStatic = resolveArithStaticLeftKind(e, tv)

      // Step 4a: UBI routes locally (not in `isNumeric`).
      if (lv.kind === 'UnsignedBigInt') {
        ctx.addCost(arithCost(op, leftStatic === 'BigInt'))
        if (rv.kind !== 'UnsignedBigInt' || (leftStatic !== null && leftStatic !== 'UnsignedBigInt')) {
          throw new EvalError(
            `BinOp.Arith.${op}: UnsignedBigInt operand requires an UnsignedBigInt other operand, got '${rv.kind}'`,
            'bin-op-kind-mismatch',
          )
        }
        return { kind: 'UnsignedBigInt', value: evalUBIArith(op, lv.value, rv.value) }
      }
      if (leftStatic === 'UnsignedBigInt') {
        ctx.addCost(arithCost(op, false))
        throw new EvalError(
          `BinOp.Arith.${op}: runtime kinds (${lv.kind}, ${rv.kind}) do not match static type UnsignedBigInt`,
          'bin-op-kind-mismatch',
        )
      }

      // Step 4b & 4c: when `leftStatic` is a concrete signed numeric type on the
      // no-upcast path, `ArithOpCompanion.eval` charges `arithCost` before calling
      // `impl.i.op(x, y)` (`trees.scala:733-736`), so charge before rejecting
      // non-numeric or mismatched runtime values.
      if (plan.side === 'none' && leftStatic !== null) {
        ctx.addCost(arithCost(op, leftStatic === 'BigInt'))
        if (!isNumeric(lv.kind)) {
          throw new EvalError(
            `BinOp.Arith.${op}: non-numeric left operand kind '${lv.kind}'`,
            'bin-op-not-numeric',
          )
        }
        if (!isNumeric(rv.kind)) {
          throw new EvalError(
            `BinOp.Arith.${op}: non-numeric right operand kind '${rv.kind}'`,
            'bin-op-not-numeric',
          )
        }
        if (lv.kind !== leftStatic || rv.kind !== leftStatic) {
          throw new EvalError(
            `BinOp.Arith.${op}: runtime kinds (${lv.kind}, ${rv.kind}) do not match static type ${leftStatic}`,
            'bin-op-kind-mismatch',
          )
        }
        kind = leftStatic
      } else {
        // Validate both operands are numeric on own-`SAny` fallback paths.
        if (!isNumeric(lv.kind)) {
          throw new EvalError(
            `BinOp.Arith.${op}: non-numeric left operand kind '${lv.kind}'`,
            'bin-op-not-numeric',
          )
        }
        if (!isNumeric(rv.kind)) {
          throw new EvalError(
            `BinOp.Arith.${op}: non-numeric right operand kind '${rv.kind}'`,
            'bin-op-not-numeric',
          )
        }
        if (plan.side === 'none') {
          ctx.addCost(arithCost(op, lv.kind === 'BigInt'))
          if (lv.kind !== rv.kind) {
            throw new EvalError(
              `BinOp.Arith.${op}: runtime kinds (${lv.kind}, ${rv.kind}) do not match static type ${lv.kind}`,
              'bin-op-kind-mismatch',
            )
          }
          kind = lv.kind
        } else {
          // `plan.side === 'unknown'` (residual 1: own-`SAny` operand below v3).
          const isBI = lv.kind === 'BigInt'
          ctx.addCost(arithCost(op, isBI))
          if (lv.kind !== rv.kind) {
            kind = widerKind(lv.kind, rv.kind)
            ctx.addCost(upcastCost(kind))
            ctx.addCost(arithCost(op, kind === 'BigInt') - arithCost(op, isBI))
          } else {
            kind = lv.kind
          }
        }
      }
    }
  }

  const a = valueToBigInt(lv)
  const b = valueToBigInt(rv)
  // BigInt division and modulo construct CBigInt directly (CBigInt.scala:45-47);
  // fixed-width kinds check every result.
  const checkDivisionResult = kind !== 'BigInt' || tv >= 3

  let result: bigint
  switch (op) {
    case 'Plus':
      result = a + b
      checkRange(result, kind, 'arith-overflow')
      break

    case 'Minus':
      result = a - b
      checkRange(result, kind, 'arith-overflow')
      break

    case 'Multiply':
      result = a * b
      checkRange(result, kind, 'arith-overflow')
      break

    case 'Divide':
      if (b === 0n) {
        throw new EvalError(
          `BinOp.Arith.Divide: divide by zero`,
          'arith-divide-by-zero',
        )
      }
      // ExactIntegral.quot delegates to Scala Integral, whose fixed-width
      // quotient wraps MIN / -1 to MIN. BigInt checks [-2^255, 2^255 - 1]
      // from tree version 3 (CBigInt.scala:18-20,39-55).
      result = a / b
      if (kind === 'BigInt') {
        if (checkDivisionResult) checkRange(result, kind, 'arith-overflow')
      } else {
        result = maskToKind(result, kind)
      }
      break

    case 'Modulo':
      if (b === 0n) {
        throw new EvalError(
          `BinOp.Arith.Modulo: modulo by zero`,
          'arith-divide-by-zero',
        )
      }
      // BigInteger.mod requires a positive modulus and returns a nonnegative
      // value (BigIntegerOps.scala:83-97). Fixed-width types use signed remainder.
      if (kind === 'BigInt') {
        if (b < 0n) {
          throw new EvalError(
            `BinOp.Arith.Modulo: BigInt modulo with negative divisor (Scala BigInt semantics: rejected)`,
            'arith-divide-by-zero',
          )
        }
        const rem = a % b
        result = rem < 0n ? rem + b : rem
      } else {
        result = a % b
      }
      if (checkDivisionResult) checkRange(result, kind, 'arith-overflow')
      break

    case 'Max':
      result = a > b ? a : b
      break

    case 'Min':
      result = a < b ? a : b
      break

    default: {
      const _exhaust: never = op
      throw new Error(`evalArithOp: unreachable ArithOp ${JSON.stringify(_exhaust)}`)
    }
  }

  return bigIntToValue(kind, result)
}
