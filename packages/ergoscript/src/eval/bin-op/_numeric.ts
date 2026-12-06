/**
 * Shared numeric helpers for BinOp family arms (Relation, Arith) and
 * top-level numeric-poly arms (Negation, Upcast, Downcast). (The Bit family and
 * BitInversion arms used them until they became eval rejects, spec 2026-09-30 §9.)
 *
 * Defines the closed set of numeric SValue kinds (Byte/Short/Int/Long/BigInt),
 * a type-guard for narrowing, bidirectional conversion to/from bigint for
 * kind-uniform arithmetic, signed-range bounds + a kind-aware range check,
 * and a two's-complement mask-to-signed-range helper.
 *
 * `checkRange` was previously private to `bin-op/arith.ts` and `maskToKind`
 * (formerly `maskSigned`) was previously private to `bin-op/bit.ts`. Both
 * were promoted here in phase 2d slice A so top-level numeric-poly arms
 * (Negation/BitInversion/Downcast) can re-use them without reaching across
 * into sub-arm modules. `checkRange` gained a third parameter (error code
 * string) so 2c callers continue passing `'arith-overflow'` while the new
 * Downcast arm passes `'downcast-overflow'`.
 */
import type { BinOp, Expr, SType, SValue } from '../../mir/types'
import { isOwnSAny } from '../../mir/jvm-types'
import { exprTpe, recordedRelationUpcast } from '../../mir/expr-tpe'
import { ExprTpeError } from '../../mir/expr-tpe-error'
import type { EvalContext } from '../eval-context'
import { EvalError } from '../eval-context'

export const NUMERIC_KINDS = ['Byte', 'Short', 'Int', 'Long', 'BigInt'] as const
export type NumericKind = (typeof NUMERIC_KINDS)[number]

export function isNumeric(kind: SValue['kind']): kind is NumericKind {
  return (NUMERIC_KINDS as readonly string[]).includes(kind)
}

export function valueToBigInt(v: SValue): bigint {
  switch (v.kind) {
    case 'Byte':
    case 'Short':
    case 'Int':
      return BigInt(v.value)
    case 'Long':
    case 'BigInt':
      return v.value
    default:
      // Defensive — should be unreachable when caller has applied isNumeric.
      throw new EvalError(
        `valueToBigInt: non-numeric operand kind ${v.kind}`,
        'bin-op-not-numeric'
      )
  }
}

export function bigIntToValue(kind: NumericKind, n: bigint): SValue {
  switch (kind) {
    case 'Byte':   return { kind: 'Byte',   value: Number(n) }
    case 'Short':  return { kind: 'Short',  value: Number(n) }
    case 'Int':    return { kind: 'Int',    value: Number(n) }
    case 'Long':   return { kind: 'Long',   value: n }
    case 'BigInt': return { kind: 'BigInt', value: n }
  }
}

// ---------------------------------------------------------------------------
// Mismatched-numeric coercion helpers (eval-time upcast).
//
// The JVM deserializer auto-upcasts the narrower operand of a mismatched-
// numeric BinOp to the wider type, but only for pre-V3 ErgoTree versions
// (DeserializationSigmaBuilder.applyUpcast, SigmaBuilder.scala:750-756). These
// helpers let the arith / relation arms mirror that at eval-time (keeping the
// tree RAW so byte-roundtrip holds). See
// docs/specs/2026-06-01-ergoscript-mismatched-numeric-coercion-design.md.
// ---------------------------------------------------------------------------

/** Numeric width rank (Byte < Short < Int < Long < BigInt), matching JVM
 *  SNumericType ordering used by `applyUpcast`'s `t1 max t2` and `Upcast` widening check. */
export const NUMERIC_WIDTH: Record<NumericKind, number> = {
  Byte: 0,
  Short: 1,
  Int: 2,
  Long: 3,
  BigInt: 4,
}

/** The wider of two numeric kinds (= JVM `t1 max t2`). */
export function widerKind(a: NumericKind, b: NumericKind): NumericKind {
  return NUMERIC_WIDTH[a] >= NUMERIC_WIDTH[b] ? a : b
}

/** Upcast JIT cost literals. sigma-rust eval/upcast.rs:80 (inline literals):
 *  `ctx.add_jit_cost(if self.tpe == SType::SBigInt { 30 } else { 10 })`.
 *  Single source for both `eval/upcast.ts` and the coercion arms here. */
export const UPCAST_COST_BIGINT_TARGET = 30
export const UPCAST_COST_OTHER_TARGET = 10

/** Upcast JIT cost by target kind: 30 for a BigInt target, else 10. */
export function upcastCost(target: NumericKind): number {
  return target === 'BigInt' ? UPCAST_COST_BIGINT_TARGET : UPCAST_COST_OTHER_TARGET
}

/** Map any concrete numeric SType (signed or SUnsignedBigInt) to its runtime SValue kind, or null. */
export function staticNumericKind(t: SType): SValue['kind'] | null {
  switch (t.tag) {
    case 'SByte': return 'Byte'
    case 'SShort': return 'Short'
    case 'SInt': return 'Int'
    case 'SLong': return 'Long'
    case 'SBigInt': return 'BigInt'
    case 'SUnsignedBigInt': return 'UnsignedBigInt'
    default: return null
  }
}

/** Map a concrete signed SNumericType to its runtime NumericKind, or null. */
export function staticSignedNumericKind(t: SType): NumericKind | null {
  switch (t.tag) {
    case 'SByte': return 'Byte'
    case 'SShort': return 'Short'
    case 'SInt': return 'Int'
    case 'SLong': return 'Long'
    case 'SBigInt': return 'BigInt'
    default: return null
  }
}

/** Map a NumericKind back to its SType singleton. */
export function numericKindToSType(k: NumericKind): SType {
  switch (k) {
    case 'Byte': return { tag: 'SByte' }
    case 'Short': return { tag: 'SShort' }
    case 'Int': return { tag: 'SInt' }
    case 'Long': return { tag: 'SLong' }
    case 'BigInt': return { tag: 'SBigInt' }
  }
}

function tryExprTpe(e: Expr, treeVersion: number): SType | null {
  try {
    return exprTpe(e, treeVersion)
  } catch (err) {
    if (err instanceof ExprTpeError) return null
    throw err
  }
}

export type PreV3UpcastPlan =
  | { kind: 'upcast-left'; target: NumericKind; targetType: SType }
  | { kind: 'upcast-right'; target: NumericKind; targetType: SType }
  | { kind: 'own-sany-fallback' }
  | { kind: 'none' }

/**
 * Determine whether JVM `DeserializationSigmaBuilder.applyUpcast`
 * (`SigmaBuilder.scala:674-683,757-763`) wrapped the narrower operand of a
 * binary operation in an `Upcast` node at deserialize time.
 *
 * Below ErgoTree v3, two DIFFERENT concrete signed `SNumericType`s wrap the
 * narrower-typed operand in `Upcast(_, t1 max t2)`. For a relation whose parse
 * recorded `recordedRelationUpcast(e)` (`wire/check-build.ts:160-163`, preserved
 * across `Deserialize*` rewrites by `_substitute-deserialize.ts:356-357`), that
 * recorded choice takes precedence so a post-substitution own-`SAny` or equal-width
 * operand still executes the inserted `Upcast` and pays its cost. If either static
 * type is ergots' own uncatalogued `SAny` stand-in with no recorded choice, fall
 * back to runtime-kind coercion. From v3 (or when static types are equal /
 * non-numeric, including JVM `SAny`), no implicit `Upcast` is inserted.
 */
export function planPreV3ImplicitUpcast(
  e: BinOp,
  treeVersion: number,
): PreV3UpcastPlan {
  if (treeVersion >= 3) return { kind: 'none' }
  const recorded = recordedRelationUpcast(e)
  const leftTpe = tryExprTpe(e.left, treeVersion)
  const rightTpe = tryExprTpe(e.right, treeVersion)
  if (recorded === 'left') {
    const rn = rightTpe !== null ? staticSignedNumericKind(rightTpe) : null
    if (rn !== null) return { kind: 'upcast-left', target: rn, targetType: numericKindToSType(rn) }
    if (rightTpe === null || isOwnSAny(rightTpe)) return { kind: 'own-sany-fallback' }
  } else if (recorded === 'right') {
    const ln = leftTpe !== null ? staticSignedNumericKind(leftTpe) : null
    if (ln !== null) return { kind: 'upcast-right', target: ln, targetType: numericKindToSType(ln) }
    if (leftTpe === null || isOwnSAny(leftTpe)) return { kind: 'own-sany-fallback' }
  } else if (recorded === 'unknown') {
    return { kind: 'own-sany-fallback' }
  }
  if (leftTpe === null || rightTpe === null) return { kind: 'none' }
  if (isOwnSAny(leftTpe) || isOwnSAny(rightTpe)) return { kind: 'own-sany-fallback' }
  const ln = staticSignedNumericKind(leftTpe)
  const rn = staticSignedNumericKind(rightTpe)
  if (ln !== null && rn !== null && ln !== rn) {
    const target = widerKind(ln, rn)
    const targetType = numericKindToSType(target)
    return ln !== target
      ? { kind: 'upcast-left', target, targetType }
      : { kind: 'upcast-right', target, targetType }
  }
  return { kind: 'none' }
}

/**
 * Shared signed-numeric widening core used by both explicit `evalUpcast`
 * (`eval/upcast.ts`) and implicit pre-v3 `applyImplicitNumericUpcast`
 * (`trees.scala:402-407`, `SType.scala:402-514`). Callers charge `upcastCost`
 * first; this helper checks runtime numeric kind, rejects narrowing widths,
 * enforces the v3 gate on `BigInt -> BigInt`, and widens to `target`.
 */
export function upcastSignedNumeric(
  v: SValue,
  target: NumericKind,
  ctx: EvalContext,
): SValue {
  if (!isNumeric(v.kind)) {
    throw new EvalError(
      `Upcast: operand kind must be numeric, got '${v.kind}'`,
      'bin-op-not-numeric',
    )
  }
  if (NUMERIC_WIDTH[target] < NUMERIC_WIDTH[v.kind]) {
    throw new EvalError(
      `Upcast: cannot upcast ${v.kind} to narrower type ${target}`,
      'bin-op-not-numeric',
    )
  }
  if (v.kind === 'BigInt' && target === 'BigInt' && (ctx.treeVersion ?? 0) < 3) {
    throw new EvalError(
      `Upcast: BigInt -> BigInt no-op requires tree version >= V3, got ${ctx.treeVersion ?? 0}`,
      'tree-version-too-low',
    )
  }
  return bigIntToValue(target, valueToBigInt(v))
}

/**
 * Evaluate the implicit `Upcast(operand, target)` inserted by
 * `DeserializationSigmaBuilder.applyUpcast` (`trees.scala:402-407`,
 * `SType.scala:402-514`): always charges the Upcast node cost, then delegates
 * to `upcastSignedNumeric`.
 */
export function applyImplicitNumericUpcast(
  v: SValue,
  target: NumericKind,
  ctx: EvalContext,
): SValue {
  ctx.addCost(upcastCost(target))
  return upcastSignedNumeric(v, target, ctx)
}

// ---------------------------------------------------------------------------
// Signed range bounds per numeric kind.
//   Byte:   [-2^7,   2^7  - 1]
//   Short:  [-2^15,  2^15 - 1]
//   Int:    [-2^31,  2^31 - 1]
//   Long:   [-2^63,  2^63 - 1]
//   BigInt: [-2^255, 2^255 - 1]
// is_bigint matches only SValue kind 'BigInt'; there is no separate
// UnsignedBigInt SValue kind (v5 scope; SUnsignedBigInt is v6-only).
// ---------------------------------------------------------------------------

const SIGNED_MIN: Record<NumericKind, bigint> = {
  Byte:   -(1n << 7n),
  Short:  -(1n << 15n),
  Int:    -(1n << 31n),
  Long:   -(1n << 63n),
  BigInt: -(1n << 255n),
}

const SIGNED_MAX: Record<NumericKind, bigint> = {
  Byte:   (1n << 7n) - 1n,
  Short:  (1n << 15n) - 1n,
  Int:    (1n << 31n) - 1n,
  Long:   (1n << 63n) - 1n,
  BigInt: (1n << 255n) - 1n,
}

/** Bit-width per numeric kind. Used by `maskToKind`. */
const BIT_WIDTH: Record<NumericKind, bigint> = {
  Byte: 8n,
  Short: 16n,
  Int: 32n,
  Long: 64n,
  BigInt: 256n,
}

// ---------------------------------------------------------------------------
// Range check (throws `EvalError(errorCode)` on out-of-range).
// ---------------------------------------------------------------------------

/**
 * Throw `EvalError(errorCode)` if `value` lies outside `kind`'s signed range.
 * Callers control the error code so the same range-check serves both
 * arith overflow (`'arith-overflow'`) and downcast narrowing
 * (`'downcast-overflow'`).
 *
 * Sigma-rust refs:
 *   ergotree-interpreter/src/eval/bin_op.rs (Arith family — checked_add/sub/mul/div/rem)
 *   ergotree-interpreter/src/eval/downcast.rs (Downcast — ArithmeticException)
 */
export function checkRange(value: bigint, kind: NumericKind, errorCode: string): void {
  if (value < SIGNED_MIN[kind] || value > SIGNED_MAX[kind]) {
    throw new EvalError(
      `checkRange: value ${value} overflows ${kind} (range [${SIGNED_MIN[kind]}, ${SIGNED_MAX[kind]}])`,
      errorCode,
    )
  }
}

// ---------------------------------------------------------------------------
// Mask to signed two's-complement range for the given numeric kind.
// ---------------------------------------------------------------------------

/**
 * Mask `value` to `kind`'s signed range via two's-complement narrow.
 * - Mask to `BIT_WIDTH[kind]` bits (drop anything above).
 * - If the high bit is set, interpret as negative (subtract 2^width).
 *
 * Used by the Negation arm and the fixed-width Divide arm.
 *
 * Sigma-rust ref: ergotree-interpreter/src/eval/bin_op.rs (Bit family) and
 *                 ergotree-interpreter/src/eval/bit_inversion.rs.
 */
export function maskToKind(value: bigint, kind: NumericKind): bigint {
  const width = BIT_WIDTH[kind]
  const mask = (1n << width) - 1n
  const masked = ((value % (1n << width)) + (1n << width)) % (1n << width)
  const high = 1n << (width - 1n)
  return (masked & mask) >= high ? (masked & mask) - (1n << width) : masked & mask
}
