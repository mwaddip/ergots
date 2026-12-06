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
import type { BinOp, SValue, ArithOp } from '../../mir/types'
import { SANY_JVM, NOTYPE_JVM } from '../../mir/types'
import { isOwnSAny } from '../../mir/jvm-types'
import type { Env } from '../env'
import type { EvalContext } from '../eval-context'
import { EvalError } from '../eval-context'
import { evalExpr } from '../eval'
import { exprTpe } from '../../mir/expr-tpe'
import {
  applyImplicitNumericUpcast,
  isNumeric,
  planPreV3ImplicitUpcast,
  staticNumericKind,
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
 * The JVM's `ArithOp.eval` evaluates the left operand, then the right operand,
 * then calls `companion.eval(this, tpe.typeCode, x, y)` with `tpe = left.tpe`
 * (`data/shared/src/main/scala/sigma/ast/trees.scala:722-728`, `:707`).
 * `ArithOpCompanion.eval` (`:733-736`) does `ArithOp.impls(typeCode)` FIRST,
 * before `addCost`, and `impls` (`:861-869`) has entries for `SByte` (1),
 * `SShort` (2), `SInt` (3), `SLong` (4), `SBigInt` (6) and `SUnsignedBigInt`
 * (9) only. An arith node (`Plus`, `Minus`, `Multiply`, `Divide`, `Modulo`,
 * `Min`, `Max`) whose LEFT operand's static type is the JVM's `SAny`
 * (code 97) or `NoType` (code 0) has no implementation: the lookup refuses
 * before any cost of the node is added.
 *
 * ergots reads the left operand's static type with `exprTpe` and looks it up
 * in `staticNumericKind` (the six `ArithOp.impls` entries: `SByte`, `SShort`,
 * `SInt`, `SLong`, `SBigInt`, `SUnsignedBigInt`, `trees.scala:861-869`). Only
 * ergots' own unresolved `SAny` (`isOwnSAny`, a fresh `{ tag: 'SAny' }` object
 * arising only for caller-built calls outside the 199-pair catalog) returns
 * `null` and falls back to runtime `lv.kind`. Every other non-numeric static
 * left type — `SANY_JVM`, `NOTYPE_JVM`, `SBoolean`, `SColl`, `STypeVar`, etc.
 * — throws `EvalError('bin-op-not-numeric')` before `addCost`, matching the
 * JVM's `ArithOp.impls(left.tpe.typeCode)` `KeyNotFoundException`
 * (`trees.scala:722-736`).
 */
function resolveArithStaticLeftKind(e: BinOp, treeVersion: number): SValue['kind'] | null {
  const leftTpe = exprTpe(e.left, treeVersion)
  if (isOwnSAny(leftTpe)) return null
  const kind = staticNumericKind(leftTpe)
  if (kind === null) {
    const label =
      leftTpe === NOTYPE_JVM
        ? 'NoType (code 0)'
        : leftTpe === SANY_JVM
          ? 'SAny (code 97)'
          : leftTpe.tag === 'STypeVar'
            ? `STypeVar(${leftTpe.name}) (code 103)`
            : leftTpe.tag
    throw new EvalError(
      `BinOp.Arith: ArithOp.impls (trees.scala:861-869) has no entry for the left operand's static type ${label}; the lookup refuses before addCost (trees.scala:734-736)`,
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
  const treeVersion = ctx.treeVersion ?? 0
  const upcastPlan = planPreV3ImplicitUpcast(e, treeVersion)

  // Step 1: eval left operand (`trees.scala:722`), applying the pre-v3 implicit
  // Upcast node before evaluating the right operand when the JVM deserializer
  // wrapped `e.left` (`SigmaBuilder.scala:674-683,707-712,757-763`).
  let lv = evalExpr(e.left, env, ctx)
  if (upcastPlan.kind === 'upcast-left') {
    lv = applyImplicitNumericUpcast(lv, upcastPlan.target, ctx)
  }

  // Step 2: eval right operand (`trees.scala:723`). The JVM evaluates both
  // operands before `companion.eval` runs the `ArithOp.impls` lookup and
  // `addCost` (`trees.scala:722-728`, `:733-736`), so a refusing right
  // surfaces its own refusal before the static-type lookup below.
  let rv = evalExpr(e.right, env, ctx)
  if (upcastPlan.kind === 'upcast-right') {
    rv = applyImplicitNumericUpcast(rv, upcastPlan.target, ctx)
  }

  // Step 3: the `ArithOp.impls` lookup — static-type dispatch on the LEFT
  // operand (or the wider static target when pre-v3 applyUpcast wrapped an
  // operand), refusing any non-numeric static left type (except ergots' own
  // unresolved SAny) before the node's cost is added, whatever the left's
  // runtime kind (UBI included).
  let expectedLeft: SValue['kind'] | null
  if (upcastPlan.kind === 'upcast-left' || upcastPlan.kind === 'upcast-right') {
    expectedLeft = upcastPlan.target
  } else {
    expectedLeft = resolveArithStaticLeftKind(e, treeVersion)
  }

  // Step 4a: UBI is not in `isNumeric` (`eval/bin-op/_numeric.ts`), so an
  // UBI left value routes locally. Both operands must be UBI; the cost is
  // the non-BigInt tier (`trees.scala:734-736` charges on the impl's
  // `argTpe`, and `UnsignedBigInt` sits at `impls(9)` with the Byte/Short/
  // Int/Long cost).
  if (lv.kind === 'UnsignedBigInt') {
    ctx.addCost(arithCost(op, /*isBigInt*/ false)) // 15 / 15 / 5 by op
    if (
      rv.kind !== 'UnsignedBigInt' ||
      (expectedLeft !== null && expectedLeft !== 'UnsignedBigInt')
    ) {
      throw new EvalError(
        `BinOp.Arith.${op}: UnsignedBigInt operand requires an UnsignedBigInt other operand, got '${rv.kind}'`,
        'bin-op-kind-mismatch',
      )
    }
    return { kind: 'UnsignedBigInt', value: evalUBIArith(op, lv.value, rv.value) }
  }

  // Step 4b: validate both operands are numeric.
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

  // Step 4c: derive is_bigint from the effective static left type when known
  // (else lv), charge cost (`trees.scala:735` `addCost(costKind, impl.argTpe)`),
  // then check runtime kinds against `left.tpe` (`trees.scala:722-736`).
  const isBI = expectedLeft !== null ? expectedLeft === 'BigInt' : lv.kind === 'BigInt'
  ctx.addCost(arithCost(op, isBI))

  let kind: NumericKind = lv.kind
  if (upcastPlan.kind === 'own-sany-fallback') {
    // Ergots' own uncatalogued SAny stand-in below v3: fall back to runtime-kind
    // coercion because the JVM static type of at least one operand is unknown.
    if (lv.kind !== rv.kind) {
      kind = widerKind(lv.kind, rv.kind)
      ctx.addCost(upcastCost(kind))
      ctx.addCost(arithCost(op, kind === 'BigInt') - arithCost(op, isBI))
    }
  } else if (expectedLeft !== null) {
    if (lv.kind !== expectedLeft || rv.kind !== expectedLeft) {
      throw new EvalError(
        `BinOp.Arith.${op}: runtime kinds (${lv.kind}, ${rv.kind}) do not match static type ${expectedLeft}`,
        'bin-op-kind-mismatch',
      )
    }
    kind = lv.kind
  } else if (lv.kind !== rv.kind) {
    throw new EvalError(
      `BinOp.Arith.${op}: operand kind mismatch — left is '${lv.kind}', right is '${rv.kind}'`,
      'bin-op-kind-mismatch',
    )
  }

  const a = valueToBigInt(lv)
  const b = valueToBigInt(rv)
  // BigInt division and modulo construct CBigInt directly (CBigInt.scala:45-47);
  // fixed-width kinds check every result.
  const checkDivisionResult = kind !== 'BigInt' || treeVersion >= 3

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
