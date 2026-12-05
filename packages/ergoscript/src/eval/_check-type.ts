/**
 * The JVM's `Value.checkType(node, evalResult)` (`values.scala:251-254`) runs
 * `SType.isValueOfType(evalResult, node.tpe)` after evaluating a child at each
 * `checkType` site, and `Value.typeError`s when it returns false. `isValueOfType`
 * (`SType.scala:187-213`) has two kinds of outcome whose refusal ergots mirrors:
 *
 *   - **The type throws, whatever the value is.** `sys.error` fires on the arm
 *     for a non-pair `STuple` (`items.length != 2`, `:200-202`,
 *     "Unsupported tuple type"), a non-unary `SFunc` (`tDom.length != 1`,
 *     `:203-205`, "Unsupported function type"), and the `case _` arm
 *     (`:212`, "Unknown type"), which catches the JVM's `SAny`, `NoType`,
 *     `SString`, and `SUnsignedBigInt` below tree version 3
 *     (`SType.scala:194`, `isV3OrLaterErgoTreeVersion`).
 *     The JVM's runtime represents only `Tuple2` and `Function1` and has no
 *     wildcard class, so a value of such a declared type is unrepresentable;
 *     a tree whose `checkType` site reads one rejects without looking at the
 *     value. `assertCheckedType(tpe, treeVersion)` mirrors this:
 *     `'unsupported-value-type'`.
 *
 *   - **The value's class is not the type's.** `isValueOfType` returns false,
 *     and `Value.checkType` passes the operand and its value to
 *     `Value.typeError`. `assertCheckedValue(tpe, value, treeVersion)` checks
 *     every concrete `SType.isValueOfType` arm (`SType.scala:187-213`:
 *     primitives, object types, containers, pair `STuple`, unary `SFunc`),
 *     throwing `'checked-value-class'` on mismatch after
 *     `assertCheckedType(tpe, treeVersion)`.
 *
 * `SANY_JVM` and `NOTYPE_JVM` (`mir/types.ts`) are told by object identity:
 * ergots' own `SAny` (a fresh `{ tag: 'SAny' }` object arising only for
 * caller-built calls outside the 199-pair catalog) is refused by no rule
 * here — runtime values behind such a type stay concrete and pass every
 * static check (memory `reference_sany_type_checks_skip_not_fail`).
 *
 * TOP-LEVEL ONLY — this mirrors the JVM's single `isValueOfType` call per
 * site (it does NOT recurse into `STuple` items / `SColl` elem / `SOption`
 * elem). Nesting is covered because every value-flow seam that surfaces a
 * sub-value runs its own `checkType` call, and those sites each call this
 * helper.
 *
 * `readCheckedType(node, ctx)` is the type read each JVM `checkType` site
 * makes first (`val tpe = node.tpe`), before `isValueOfType` reads the type's
 * tag. The read is `exprTpe(node, v)`, at the evaluation's version; its
 * `ExprTpeError` propagates — a class-cast default that a `Deserialize`
 * substitution put in untyped is the case where this throws, even where the
 * value is fine (`facts/ergoscript-eval.md`, "The Deserialize substitution",
 * item 5).
 *
 * Source: JVM `SType.scala:187-213`, `values.scala:251-254`.
 */

import type { Expr, SType, SValue } from '../mir/types'
import { SANY_JVM, NOTYPE_JVM } from '../mir/types'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { exprTpe } from '../mir/expr-tpe'

/**
 * Throw `EvalError('unsupported-value-type')` if `isValueOfType` throws for
 * `tpe` whatever the value is (`SType.scala:187-213`):
 *   - an unresolved `STypeVar` (`:212`, `case _` "Unknown type"),
 *   - a non-pair `STuple` (`items.length !== 2`, `:200-202`),
 *   - a non-unary `SFunc` (`args.length !== 1`, `:203-205`),
 *   - the JVM's `SAny` (`SANY_JVM`) or `NoType` (`NOTYPE_JVM`), told by
 *     identity, which the `case _` arm catches (`:212`),
 *   - `SString`, which has no arm and falls to the `case _` throw
 *     (`SType.scala:212`, `RuntimeException: Unknown type SString`),
 *   - `SUnsignedBigInt` below tree version 3 (`:194`, gated on
 *     `isV3OrLaterErgoTreeVersion`, falling through to `:212` below v3).
 *
 * Otherwise a no-op. Non-recursive (top-level check only).
 */
export function assertCheckedType(
  tpe: SType,
  treeVersion: number,
): asserts tpe is Exclude<SType, { tag: 'SString' }> {
  if (tpe.tag === 'STypeVar') {
    throw new EvalError(`isValueOfType cannot check the unresolved type ${tpe.name}`, 'unsupported-value-type')
  }
  if (tpe === SANY_JVM || tpe === NOTYPE_JVM) {
    throw new EvalError(
      `isValueOfType has no value for the JVM's ${tpe === NOTYPE_JVM ? 'NoType' : 'SAny'} (SType.scala:212)`,
      'unsupported-value-type'
    )
  }
  if (tpe.tag === 'SUnsignedBigInt' && treeVersion < 3) {
    throw new EvalError(
      `isValueOfType has no SUnsignedBigInt arm below tree version 3 (SType.scala:194, :212)`,
      'unsupported-value-type'
    )
  }
  if (tpe.tag === 'STuple' && tpe.items.length !== 2) {
    throw new EvalError(
      `Unsupported tuple type: arity ${tpe.items.length} (the JVM represents only pairs; SType.scala:200-202)`,
      'unsupported-value-type'
    )
  }
  if (tpe.tag === 'SFunc' && tpe.args.length !== 1) {
    throw new EvalError(
      `Unsupported function type: arity ${tpe.args.length} (the JVM represents only Function1; SType.scala:203-205)`,
      'unsupported-value-type'
    )
  }
  if (tpe.tag === 'SString') {
    throw new EvalError(
      `isValueOfType has no arm for SString; its case _ throws "Unknown type SString" (SType.scala:212)`,
      'unsupported-value-type'
    )
  }
}

/**
 * The type-driven throws `assertCheckedType` makes (`'unsupported-value-type'`),
 * followed by every concrete runtime class check in `SType.isValueOfType`
 * (`SType.scala:187-213`): a value whose runtime class disagrees with the
 * declared concrete type refuses as `EvalError('checked-value-class')`
 * (`values.scala:251-255`, which calls `Value.typeError`). Ergots' own
 * unresolved `SAny` passes through; `STypeVar` also passes through (the JVM
 * throws `Unknown type` at `SType.scala:212`, residual 7 in
 * `facts/ergoscript-eval.md`).
 */
export function assertCheckedValue(tpe: SType, value: SValue, treeVersion: number): void {
  assertCheckedType(tpe, treeVersion)
  // Every concrete JVM `SType.isValueOfType` arm (SType.scala:187-213).
  // Ergots' own unresolved `SAny` passes through; `STypeVar` also passes
  // through (the JVM throws `Unknown type` at `SType.scala:212`, residual 7 in
  // `facts/ergoscript-eval.md`).
  // JVM `SANY_JVM` / `NOTYPE_JVM` / `SString` / non-pair `STuple` / non-unary
  // `SFunc` / pre-v3 `SUnsignedBigInt` threw above.
  let matches: boolean
  switch (tpe.tag) {
    case 'SAny':
    case 'STypeVar':
      return
    case 'SBoolean': matches = value.kind === 'Boolean'; break
    case 'SByte': matches = value.kind === 'Byte'; break
    case 'SShort': matches = value.kind === 'Short'; break
    case 'SInt': matches = value.kind === 'Int'; break
    case 'SLong': matches = value.kind === 'Long'; break
    case 'SBigInt': matches = value.kind === 'BigInt'; break
    case 'SUnsignedBigInt': matches = value.kind === 'UnsignedBigInt'; break
    case 'SGroupElement': matches = value.kind === 'GroupElement'; break
    case 'SSigmaProp': matches = value.kind === 'SigmaProp'; break
    case 'SBox': matches = value.kind === 'Box'; break
    case 'SColl': matches = value.kind === 'Coll'; break
    case 'SOption': matches = value.kind === 'Option'; break
    case 'STuple': matches = value.kind === 'Tuple' && value.items.length === 2; break
    case 'SFunc': matches = value.kind === 'Lambda' && value.closure.argIds.length === 1; break
    case 'SContext': matches = value.kind === 'Context'; break
    case 'SAvlTree': matches = value.kind === 'AvlTree'; break
    case 'SGlobal': matches = value.kind === 'Global'; break
    case 'SHeader': matches = value.kind === 'Header'; break
    case 'SPreHeader': matches = value.kind === 'PreHeader'; break
    case 'SUnit': matches = value.kind === 'Unit'; break
    default: {
      const _exhaustive: never = tpe
      throw new EvalError(
        `isValueOfType has no arm for ${String((_exhaustive as { tag?: unknown }).tag)} (SType.scala:212)`,
        'unsupported-value-type'
      )
    }
  }
  if (!matches) {
    throw new EvalError(
      `checkType: value of kind '${value.kind}' does not match declared type ${tpe.tag} (SType.scala:187-213)`,
      'checked-value-class'
    )
  }
}

/**
 * The type read of the JVM's `Value.checkType(node, value)` (values.scala:251-254): `node.tpe`, at the evaluation's
 * version. Its `ExprTpeError` propagates. Call it where the JVM's `checkType` runs, right after `node` is evaluated.
 */
export function readCheckedType(node: Expr, ctx: EvalContext): SType {
  return exprTpe(node, ctx.treeVersion ?? 0)
}

/**
 * The JVM's `Value.checkType(node, value)` (`values.scala:251-255`) wired to
 * the pair: `readCheckedType(node, ctx)` first (propagating any `ExprTpeError`
 * of the type read), then `assertCheckedValue(tpe, value, treeVersion)`. Every
 * `checkType` site calls this right after it evaluates `node`.
 */
export function assertCheckedNode(node: Expr, value: SValue, ctx: EvalContext): void {
  const tpe = readCheckedType(node, ctx)
  assertCheckedValue(tpe, value, ctx.treeVersion ?? 0)
}
