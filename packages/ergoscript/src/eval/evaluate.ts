/**
 * Public evaluator entry points.
 *
 * `evaluate(tree, opts?)` is the ergonomic happy path — constructs an
 * EvalContext from `opts` (defaulting `constants` to `tree.constants` if
 * not overridden) and dispatches on the tree body. `evaluateWith(tree,
 * ctx)` takes a pre-built EvalContext, useful for tests and tooling that
 * need to inspect `ctx.jitCost` after evaluation completes.
 *
 * `reduceWith(tree, ctx)` is the reduction a spend is charged for, the JVM's
 * `Interpreter.fullReduction`: for a tree with a Deserialize node it makes the
 * interpreter's charges, runs `toValidScriptTypeJITC` (wrapping a Boolean root in
 * `BoolToSigmaProp` and rejecting any non-Boolean/non-SigmaProp concrete root with
 * `'deserialize-tpe-mismatch'`), evaluates the body, and requires a `SigmaProp` result.
 */

import type { ErgoTree, ParsedErgoTree, Expr, SType, SValue } from '../mir/types'
import { isUnparsedTree } from '../mir/types'
import { isOwnSAny } from '../mir/jvm-types'
import { exprTpe } from '../mir/expr-tpe'
import { ExprTpeError } from '../mir/expr-tpe-error'
import { treeByteLength } from '../wire/ergo-tree'
import { activatedScriptVersion, knownActivatedVersion } from './_activated-version'
import { recordPreSubstTypes, rootStaticType } from './_root-tpe'
import { Env } from './env'
import { evalExpr } from './eval'
import { makeContext, EvalError } from './eval-context'
import type { EvalContext, EvalOpts } from './eval-context'
import { assertRuntimeType } from './_coll'
import {
  SUBSTITUTION_JIT_COST_PER_BYTE,
  substituteConstants,
  substituteDeserialize,
  treeHasDeserialize,
} from './_substitute-deserialize'

/**
 * Which of the JVM's two entry points a dispatch stands for: `'evaluate'` is the evaluator
 * (`CErgoTreeEvaluator.eval`, CErgoTreeEvaluator.scala:556-590), and `'reduce'` the interpreter's reduction
 * (`Interpreter.fullReduction`, Interpreter.scala:203-229). It is an argument of {@link dispatchTreeBody}, and no
 * part of it is kept on the context.
 */
type DispatchMode = 'evaluate' | 'reduce'

/**
 * `SigmaPropConstant` fast path for `reduceWith`: mirrors JVM
 * `Interpreter.fullReduction`'s first case (`Interpreter.scala:210-217`,
 * `Eval_SigmaPropConstant.costKind.cost.toBlockCost` = 5 block cost = 50 JitCost).
 *
 * Applies only to `reduceWith` on trees without a Deserialize node: a root that
 * is `Const(SSigmaProp, _)` or a `ConstPlaceholder` resolving to a `SigmaProp`
 * charges a flat 50 JitCost and returns before `validateSelfExtension`.
 * `evaluate` and `evaluateWith` mirror `CErgoTreeEvaluator.eval`, evaluating
 * `Const` at 5 JitCost and `ConstPlaceholder` at 1 JitCost.
 *
 * Returns the SigmaProp SValue if the fast path applies (after charging 50
 * JitCost on `ctx`), or `null` if normal evaluation is required.
 */
function tryTrivialReduce(tree: ParsedErgoTree, ctx: EvalContext): SValue | null {
  const body = tree.body
  if (body.tag === 'Const' && body.tpe.tag === 'SSigmaProp') {
    // Non-segregated case: Const(SSigmaProp, ...) at the tree root.
    ctx.addCost(50)
    return body.value
  }
  if (body.tag === 'ConstPlaceholder' && body.tpe.tag === 'SSigmaProp') {
    // Segregated case: ConstPlaceholder(SSigmaProp) at the tree root,
    // resolving via ctx.constants.
    const constants = ctx.constants
    if (constants !== undefined && body.id < constants.length) {
      const resolved = constants[body.id]
      if (resolved !== undefined && resolved.kind === 'SigmaProp') {
        ctx.addCost(50)
        return resolved
      }
    }
  }
  return null
}

/**
 * An UnparsedErgoTree (size-flagged body that failed to parse — e.g. a reserved
 * opcode preserved verbatim) is permanently unevaluable: both references reject
 * the spend at reduction. Throw before any context/cost work, mirroring that the
 * proposition cannot be reduced.
 */
function rejectIfUnparsed(tree: ErgoTree): asserts tree is ParsedErgoTree {
  if (isUnparsedTree(tree)) {
    throw new EvalError(
      `cannot evaluate an unparsed (soft-fork) ErgoTree: ${tree.error.message}`,
      'unparsed-ergotree',
    )
  }
}

export function evaluate(tree: ErgoTree, opts: EvalOpts = {}): SValue {
  rejectIfUnparsed(tree)
  const ctx = makeContext({
    ...opts,
    constants: opts.constants ?? tree.constants,
    treeVersion: opts.treeVersion ?? tree.header.version,
  })
  return dispatchTreeBody(tree, ctx, 'evaluate')
}

export function evaluateWith(tree: ErgoTree, ctx: EvalContext): SValue {
  // Caller-supplied ctx is honored as given, except that an unset treeVersion
  // becomes the tree's header version (dispatchTreeBody). If they want
  // tree.constants resolution they must set it themselves before calling.
  rejectIfUnparsed(tree)
  return dispatchTreeBody(tree, ctx, 'evaluate')
}

/**
 * The reduction a spend is charged for: the JVM's `Interpreter.fullReduction` (sigma-state 6.0.7,
 * Interpreter.scala:203-229), which `Interpreter.verify` runs for each input. The context is honored as
 * {@link evaluateWith} honors it, and `ctx.jitCost` holds the cost afterwards: `ctx.jitCost` at entry stands for the
 * JVM's `initCost * 10`, and `ctx.jitCostLimit` for its `costLimit * 10`.
 *
 * A tree without a Deserialize node takes `fullReduction`'s first two cases
 * (`Interpreter.scala:211-223`): a root `SigmaProp` constant (or placeholder
 * resolving to one) charges the flat 50 JitCost (5 block cost) and skips
 * `validateSelfExtension`; any other tree evaluates via `evalExpr` as
 * `evaluateWith` does. For a tree with a Deserialize node
 * (`reductionWithDeserialize`, :240-268) the interpreter also charges:
 *  - the tree's bytes: 20 JitCost for each, checked against the limit at every activation and added from
 *    activated version 3 (`chargeTreeBytes`);
 *  - each decode that completes: the same for each byte of the decoded array (`substituteDeserialize`);
 * then runs `toValidScriptTypeJITC` (resolving the substituted root's JVM static type via
 * `rootStaticType`, wrapping an `SBoolean` root in `BoolToSigmaProp` at +15, passing `SSigmaProp`,
 * rejecting other concrete root types before evaluation with `'deserialize-tpe-mismatch'`, and
 * refusing to wrap a root whose pre-substitution `exprTpe` was ergots' own `SAny` solely because
 * an uncatalogued method returned a non-`SSigmaProp` type that rule 1001 would reject at parse),
 * evaluates the resulting body (so a SigmaProp constant costs a constant's 5), and requires a
 * `SigmaProp` result.
 * `ctx.preHeader` or `ctx.activatedScriptVersion` gives the activated version and is required for such a tree.
 */
export function reduceWith(tree: ErgoTree, ctx: EvalContext): SValue {
  rejectIfUnparsed(tree)
  return dispatchTreeBody(tree, ctx, 'reduce')
}

/**
 * The interpreter's charge for the bytes of a tree it substitutes in (`reductionWithDeserialize`,
 * Interpreter.scala:246-260). `addCostChecked` compares the charge with the limit at every activation (:247). The
 * substitution then starts from the charged context only once V6 is activated (:255-259): below activated version 3
 * the charge is checked and dropped.
 */
function chargeTreeBytes(tree: ParsedErgoTree, ctx: EvalContext): void {
  const charge = SUBSTITUTION_JIT_COST_PER_BYTE * treeByteLength(tree)
  if (activatedScriptVersion(ctx, 'reduceWith') >= 3) {
    ctx.addCost(charge)
    return
  }
  if (ctx.jitCostLimit !== undefined && ctx.jitCost + charge > ctx.jitCostLimit) {
    throw new EvalError(`JIT cost limit (${ctx.jitCostLimit}) exceeded`, 'cost-limit-exceeded')
  }
}

/**
 * Internal tree-body dispatch for `'evaluate'` (`CErgoTreeEvaluator.eval`,
 * `CErgoTreeEvaluator.scala:556-590`) and `'reduce'` (`Interpreter.fullReduction`,
 * `Interpreter.scala:203-268`).
 *
 * When `treeHasDeserialize(tree)` is true:
 *  - segregated trees run `substituteConstants` before `substituteDeserialize`
 *    so placeholders reaching `evalExpr` charge `Const` (5 JitCost) rather than
 *    `ConstantPlaceholder` (1 JitCost), matching `ErgoTree.proposition`.
 *  - `'reduce'` runs `chargeTreeBytes`, `substituteDeserialize(..., true)`,
 *    `toValidScriptType`, `validateSelfExtension`, `evalExpr`, and requires a
 *    `SigmaProp` result.
 *  - `'evaluate'` runs `substituteDeserialize(..., false)`,
 *    `validateSelfExtension`, and `evalExpr` directly (`Const(SSigmaProp)`
 *    charges 5 JitCost).
 *
 * When `treeHasDeserialize(tree)` is false:
 *  - `'reduce'` checks `tryTrivialReduce` first (`Interpreter.scala:210-217`,
 *    flat 50 JitCost / 5 block cost, skipping `validateSelfExtension`), and
 *    otherwise runs `validateSelfExtension` and `evalExpr`.
 *  - `'evaluate'` runs `validateSelfExtension` and `evalExpr` directly,
 *    charging `Const` (5 JitCost) or lazy `ConstPlaceholder` (1 JitCost) via
 *    `ctx.constants`.
 */
function dispatchTreeBody(tree: ParsedErgoTree, ctx: EvalContext, mode: DispatchMode): SValue {
  // A tree above the activated script version refuses here: the JVM's fullReduction enters
  // VersionContext.withVersions(context.activatedScriptVersion, ergoTree.version) (Interpreter.scala:207),
  // whose constructor throws IllegalArgumentException when treeVersion > activated and activated >= 2
  // (sigma/VersionContext.scala:20), before any substitution or arm runs. The parsed tree's own header
  // version decides the check, whatever the caller held; and a treeVersion a caller set to a value above
  // the activated version is itself a context the JVM cannot build, so it rejects too. A context that
  // knows no activated version (no field and no pre-header) parses outside any version context, the JVM's
  // default (1, 1), and makes no check.
  const activatedKnown = knownActivatedVersion(ctx)
  if (activatedKnown !== undefined && activatedKnown >= 2) {
    if (tree.header.version > activatedKnown) {
      throw new EvalError(
        `tree version ${tree.header.version} is above the activated script version ${activatedKnown}`,
        'tree-version-above-activated',
      )
    }
    const callerTreeVersion = ctx.treeVersion
    if (callerTreeVersion !== undefined && callerTreeVersion > activatedKnown) {
      throw new EvalError(
        `tree version ${callerTreeVersion} is above the activated script version ${activatedKnown}`,
        'tree-version-above-activated',
      )
    }
  }
  // One version per evaluation: the JVM reduces a tree under its own version (VersionContext.withVersions(activated,
  // ergoTree.version), Interpreter.scala:203-238), so the substitution, exprTpe and every arm read that one version,
  // and an arm's `ctx.treeVersion ?? 0` never meets an unset one. A version the caller set is kept.
  if (ctx.treeVersion === undefined) ctx.treeVersion = tree.header.version
  // The relations' check2 (SameType, OnlyNumeric) is made at parse, as the JVM's builder makes it
  // when each node is built (wire/check-build.ts); a relation rebuilt around a substituted script is
  // not checked by check2 again, as Kiama's dup bypasses the builder (the rebuild re-checks only the
  // Upcast a pre-v3 builder put over its narrower operand). The v3 MethodCall arity assert is made at
  // parse too, as the JVM's serializer makes it (wire/mir/method-call.ts, MethodCallSerializer.scala:52-55),
  // a decoded script's included; the evaluator makes neither. So is the version of every type: each is
  // read at the version in force at its read (wire/parse-stype.ts), a decoded script's at the spent
  // tree's, and a v6 type below v3 fails there, as in the JVM.
  if (treeHasDeserialize(tree)) {
    const constSubstituted = tree.header.constantSegregation
      ? substituteConstants(tree.body, tree.constants, tree.constantTypes, ctx.treeVersion)
      : tree.body
    if (mode === 'reduce') {
      // reductionWithDeserialize (Interpreter.scala:240-268): the tree charge, the substitution with its decode
      // charges, toValidScriptTypeJITC (:155, :598-602), then reduceToCryptoJITC evaluates the proposition (:171-186).
      chargeTreeBytes(tree, ctx)
      recordPreSubstTypes(constSubstituted, ctx.treeVersion)
      const beforeOwnSAny = isRootOwnSAny(constSubstituted, ctx.treeVersion)
      const beforeOwnSAnyResolved = beforeOwnSAny
        ? safeRootStaticType(constSubstituted, ctx.treeVersion)
        : null
      const substituted = substituteDeserialize(constSubstituted, tree, ctx, true)
      const prop = toValidScriptType(substituted, ctx.treeVersion, beforeOwnSAnyResolved)
      validateSelfExtension(ctx)
      const result = evalExpr(prop, Env.empty(), ctx)
      if (result.kind !== 'SigmaProp') {
        // Throws EvalError('deserialize-tpe-mismatch') inside @ergots/ergoscript (matching the
        // pre-evaluation root-type check below and substitution conformance tests); non-deserialize
        // roots are checked by @ergots/transaction's validateStateful as TxValidationError('non-sigmaprop-result').
        throw new EvalError(
          `Invalid result type of ${result.kind}: expected SigmaProp when evaluating substituted proposition`,
          'deserialize-tpe-mismatch',
        )
      }
      return result
    }
    const rewrittenBody = substituteDeserialize(constSubstituted, tree, ctx, false)
    validateSelfExtension(ctx)
    return evalExpr(rewrittenBody, Env.empty(), ctx)
  }
  if (mode === 'reduce') {
    const trivial = tryTrivialReduce(tree, ctx)
    if (trivial !== null) return trivial
  }
  validateSelfExtension(ctx)
  return evalExpr(tree.body, Env.empty(), ctx)
}

/**
 * Mirrors `ErgoLikeContext.toSigmaContext` (ErgoLikeContext.scala:140-162), invoked only when
 * `CErgoTreeEvaluator.eval` constructs the sigma context (`CErgoTreeEvaluator.scala:563`), never
 * on the `SigmaPropConstant` short-circuit (`Interpreter.scala:210-217`), and after tree-byte
 * charging and substitution on `hasDeserialize` trees (`Interpreter.scala:240-268`).
 *
 * Converts every self-extension entry's `SType` via `stypeToRType` (:158-161) and checks that
 * every key fits the signed-Byte array index `[0, 127]` (:140-147, :162). Wire parsing already
 * rejects keys >= 0x80 (`ContextExtension.scala:58-60`, `parseContextExtension` in
 * `packages/transaction/src/wire/input.ts`), so the key-range check covers contexts built through
 * the API. Per-input extensions (`ctx.inputExtensions`) are read via `Map[Byte].get` in
 * `getVarFromInput`.
 */
function validateSelfExtension(ctx: EvalContext): void {
  if (ctx.extension === undefined) return
  for (const entry of ctx.extension.values.values()) {
    assertRuntimeType(entry.tpe)
    void entry.value
  }
  // `ctx.extension.values` is a Map — iterate `.keys()` (numbers). NB:
  // `Object.keys(aMap)` is [], which would silently disable this guard.
  for (const k of ctx.extension.values.keys()) {
    if (!Number.isInteger(k) || k < 0 || k > 127) {
      throw new EvalError(
        `context extension key ${k} out of range [0, 127] — the JVM keys the self extension by signed Byte; a wire byte >= 0x80 is negative and crashes toSigmaContext`,
        'context-extension-key-out-of-range'
      )
    }
  }
}

/** Detect whether rule 1001 (`ErgoTreeSerializer.scala:173-175`) saw ergots' own `SAny` on the root. */
function isRootOwnSAny(exp: Expr, treeVersion: number): boolean {
  try {
    return isOwnSAny(exprTpe(exp, treeVersion))
  } catch (err) {
    // Pre-substitution check only detects rule-1001 own-SAny leaks; any ExprTpeError
    // after substitution still propagates from toValidScriptType's rootStaticType call.
    if (err instanceof ExprTpeError) return false
    throw err
  }
}

/** Resolve the pre-substitution root's JVM type for the rule-1001 guard (`ErgoTreeSerializer.scala:173-175`). */
function safeRootStaticType(exp: Expr, treeVersion: number): SType | null {
  try {
    return rootStaticType(exp, treeVersion)
  } catch (err) {
    // Pre-substitution helper only; post-substitution rootStaticType propagates ExprTpeError.
    if (err instanceof ExprTpeError) return null
    throw err
  }
}

/**
 * Mirrors `Interpreter.toValidScriptTypeJITC` (Interpreter.scala:155, 598-602) and
 * `Value.toSigmaProp` (values.scala:61-65): resolves the substituted root's JVM static type
 * via `rootStaticType` (recovering `methods.scala` return types for methods absent from
 * `METHOD_SIGNATURES`), wraps an `SBoolean` root in `BoolToSigmaProp`, passes `SSigmaProp`
 * unchanged, and rejects any other concrete root type before evaluation.
 *
 * When parse-time rule 1001 saw ergots' own `SAny` only because an uncatalogued method returned
 * a concrete non-`SSigmaProp` type (e.g. `SOption.isDefined` 36:2 -> `SBoolean`), refuses to
 * wrap so spend reduction does not turn a rule-1001 parse rejection (`ErgoTreeSerializer.scala:173-175`)
 * into an accepted proposition.
 */
function toValidScriptType(
  exp: Expr,
  treeVersion: number,
  beforeOwnSAnyResolved: SType | null,
): Expr {
  if (
    beforeOwnSAnyResolved !== null &&
    beforeOwnSAnyResolved.tag !== 'SSigmaProp' &&
    !isOwnSAny(beforeOwnSAnyResolved)
  ) {
    throw new EvalError(
      `Pre-substitution root has JVM static type ${beforeOwnSAnyResolved.tag}, not SigmaProp (rule 1001)`,
      'deserialize-tpe-mismatch',
    )
  }
  const t = rootStaticType(exp, treeVersion)
  if (t.tag === 'SBoolean') {
    return { tag: 'BoolToSigmaProp', input: exp }
  }
  if (t.tag === 'SSigmaProp' || isOwnSAny(t)) return exp
  throw new EvalError(
    `Context-dependent pre-processing should produce tree of type Boolean or SigmaProp, got ${t.tag}`,
    'deserialize-tpe-mismatch',
  )
}
