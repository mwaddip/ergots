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
import type { Env } from '../env'
import type { EvalContext } from '../eval-context'
import { EvalError } from '../eval-context'
import { evalExpr } from '../eval'
import { exprTpe } from '../../mir/expr-tpe'
import {
  isNumeric,
  valueToBigInt,
  bigIntToValue,
  checkRange,
  maskToKind,
  widerKind,
  upcastCost,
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
 * ergots reads the left operand's static type with `exprTpe` and refuses when
 * it is the object `SANY_JVM` or `NOTYPE_JVM` by identity. ergots' own `SAny`
 * (a fresh `{ tag: 'SAny' }` object the method typing builds, residual 1 of
 * `facts/ergoscript-wire.md`) is a different object and passes: runtime values
 * behind such a type stay concrete and the dispatch proceeds by `isNumeric`
 * on `lv.kind`. The identity check is the same posture as `_check-type.ts`.
 *
 * This is not a `checkType` site — the JVM's refusal here is through the
 * `impls` map lookup, not through `isValueOfType` — so the arm does NOT call
 * `assertCheckedNode` / `assertCheckedValue`. The code is
 * `'bin-op-not-numeric'`, whose contract sentence in `facts/ergoscript-eval.md`
 * reads "an arithmetic node whose LEFT operand's static type is the JVM's
 * `SAny` or `NoType` — the `ArithOp.impls` lookup has no entry for type code
 * 97 or 0".
 */
function assertArithImplForLeftType(e: BinOp, treeVersion: number): void {
  const leftTpe = exprTpe(e.left, treeVersion)
  if (leftTpe.tag === 'STypeVar') {
    throw new EvalError(`BinOp.Arith: no implementation for type variable ${leftTpe.name}`, 'bin-op-not-numeric')
  }
  if (leftTpe === SANY_JVM || leftTpe === NOTYPE_JVM) {
    throw new EvalError(
      `BinOp.Arith: ArithOp.impls (trees.scala:861-869) has no entry for the left operand's static type ${leftTpe === NOTYPE_JVM ? 'NoType (code 0)' : 'SAny (code 97)'}; the lookup refuses before addCost (trees.scala:734-736)`,
      'bin-op-not-numeric',
    )
  }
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

  // Step 1: eval left operand (`trees.scala:722`).
  const lv = evalExpr(e.left, env, ctx)

  // Step 2: eval right operand (`trees.scala:723`). The JVM evaluates both
  // operands before `companion.eval` runs the `ArithOp.impls` lookup and
  // `addCost` (`trees.scala:722-728`, `:733-736`), so a refusing right
  // surfaces its own refusal before the static-type lookup below.
  const rv = evalExpr(e.right, env, ctx)

  // Step 3: the `ArithOp.impls` lookup — static-type dispatch on the LEFT
  // operand, refusing a left typed as the JVM's `SAny` or `NoType` before
  // the node's cost is added, whatever the left's runtime kind (UBI
  // included). See `assertArithImplForLeftType` above.
  assertArithImplForLeftType(e, treeVersion)

  // Step 4a: UBI is not in `isNumeric` (`eval/bin-op/_numeric.ts`), so an
  // UBI left value routes locally. Both operands must be UBI; the cost is
  // the non-BigInt tier (`trees.scala:734-736` charges on the impl's
  // `argTpe`, and `UnsignedBigInt` sits at `impls(9)` with the Byte/Short/
  // Int/Long cost).
  if (lv.kind === 'UnsignedBigInt') {
    ctx.addCost(arithCost(op, /*isBigInt*/ false)) // 15 / 15 / 5 by op
    if (rv.kind !== 'UnsignedBigInt') {
      throw new EvalError(
        `BinOp.Arith.${op}: UnsignedBigInt operand requires an UnsignedBigInt other operand, got '${rv.kind}'`,
        'bin-op-kind-mismatch',
      )
    }
    return { kind: 'UnsignedBigInt', value: evalUBIArith(op, lv.value, rv.value) }
  }

  // Step 4b: validate left is numeric (defensive on the runtime kind; the
  // JVM's dispatch on `left.tpe` ran above and admitted an unlisted static
  // type only through ergots' own `SAny`, residual 1 of
  // `facts/ergoscript-wire.md`, where the runtime kind is the ground truth).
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

  // Step 4c: derive is_bigint from lv, charge cost (`trees.scala:735`
  // `addCost(costKind, impl.argTpe)`, after the impls lookup).
  const isBI = lv.kind === 'BigInt'
  ctx.addCost(arithCost(op, isBI))

  // Operand kinds differ. The JVM deserializer auto-upcasts the narrower
  // numeric operand to the wider so the op runs at the wider type — but ONLY
  // for pre-V3 ErgoTree versions (DeserializationSigmaBuilder.applyUpcast,
  // SigmaBuilder.scala:750-756, gated by ergoTreeVersion < 3). For V3+ the tree
  // stays raw and the mismatch is rejected (arithOp has no SameType check, so
  // JVM fails at eval — matching our throw). Both operands are already known
  // numeric (checked above), so a differing kind here is mismatched-numeric.
  let kind = lv.kind
  if (lv.kind !== rv.kind) {
    if (treeVersion >= 3) {
      throw new EvalError(
        `BinOp.Arith.${op}: operand kind mismatch — left is '${lv.kind}', right is '${rv.kind}'`,
        'bin-op-kind-mismatch',
      )
    }
    // pre-V3: mirror the inserted Upcast(narrower → wider). Tree stays RAW;
    // coerce at eval. Charge the one Upcast node (10/30 by target), plus the
    // arith-rate delta — Step 2 charged at lv.kind's rate, but the op now runs
    // at the wider kind. Delta is 0 unless the wider is BigInt and lv was not
    // (Plus/Minus 15→20, Mult/Div/Mod 15→25, Max/Min 5→10).
    kind = widerKind(lv.kind, rv.kind)
    ctx.addCost(upcastCost(kind))
    ctx.addCost(arithCost(op, kind === 'BigInt') - arithCost(op, lv.kind === 'BigInt'))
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
