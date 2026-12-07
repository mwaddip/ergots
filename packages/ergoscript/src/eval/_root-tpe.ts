/**
 * Full JVM `methods.scala` static return-type recovery for `reduceWith`'s
 * `toValidScriptType` (`Interpreter.scala:148-156, 598-602`).
 *
 * `exprTpe` falls back to ergots' own unresolved `SAny` for methods absent from
 * `METHOD_SIGNATURES`. After `DeserializeRegister` substitutes an untyped
 * default, `toValidScriptTypeJITC` must know the substituted root's exact JVM
 * type (`SBoolean` -> wrap in `BoolToSigmaProp`, `SSigmaProp` -> pass through,
 * anything else -> reject before evaluation) so `If(false, DR(..., default), ...)`
 * cannot accept both `Boolean` and `SigmaProp` results where the JVM accepts
 * only one (`trees.scala:32-51, 1351`).
 */

import type { Expr, MethodCall, PropertyCall, SType } from '../mir/types'
import { exprTpe, recordedArithUpcast } from '../mir/expr-tpe'
import { ExprTpeError } from '../mir/expr-tpe-error'
import { methodSignature, specializeMethodRange } from '../mir/method-signatures'
import { hasSAny, hasTypeVar } from '../mir/stype-helpers'

const EMPTY_VAL_SCOPE: ReadonlyMap<number, SType> = new Map()

/**
 * Parse-time JVM static types for `MethodCall`, `PropertyCall`, and `ValUse` nodes
 * whose `exprTpe` carried ergots' own `SAny` before `substituteDeserialize` ran.
 *
 * JVM `MethodCall.tpe` is a constructor `val` fixed from `SMethod.specializeFor` at
 * parse (`values.scala:1355`, `MethodCallSerializer.scala:96`, `SMethod.scala:193-199`)
 * and preserved unchanged across Kiama's `dup`; `ValUse.tpe` is likewise a constructor
 * field set from the `ValDef`'s parse-time type (`ValDefSerializer.scala:48`,
 * `ValUseSerializer.scala:19`). Recording these types before substitution and copying
 * call entries through `mapChildren` keeps `rootStaticType` from re-unifying over
 * substituted children.
 */
const preSubstTypes = new WeakMap<Expr, SType>()

/** Copy a call's recorded pre-substitution JVM type to its rebuilt copy (`mapChildren`). */
export function copyPreSubstType<C extends MethodCall | PropertyCall>(before: C, rebuilt: C): void {
  const t = preSubstTypes.get(before)
  if (t !== undefined) preSubstTypes.set(rebuilt, t)
}

/** Read `exprTpe` without throwing `ExprTpeError` during the pre-substitution walk (`values.scala:1355`). */
function safeExprTpe(exp: Expr, tv: number): SType | null {
  try {
    return exprTpe(exp, tv)
  } catch (err) {
    if (err instanceof ExprTpeError) return null
    throw err
  }
}

/**
 * Specialize a `MethodCall` or `PropertyCall` return type via JVM `SMethod.specializeFor`
 * (`SMethod.scala:193-199`, `MethodCallSerializer.scala:96`). If an operand still carries
 * ergots' own unresolved `SAny` and unification leaves a free `STypeVar`, return `base`
 * instead of leaking a type variable into `toValidScriptType`.
 */
function computeCallStaticType(
  exp: MethodCall | PropertyCall,
  valScope: ReadonlyMap<number, SType>,
  base: SType,
  resolveChild: (child: Expr, scope: ReadonlyMap<number, SType>) => SType,
): SType {
  const sig = methodSignature(exp.typeId, exp.methodId)
  if (sig === undefined) return base
  const rec = resolveChild(exp.obj, valScope)
  const argTpes = exp.tag === 'MethodCall'
    ? exp.args.map((a) => resolveChild(a, valScope))
    : []
  const resolved = specializeMethodRange(sig, rec, argTpes, exp.explicitTypeArgs)
  if ((hasSAny(rec) || argTpes.some(hasSAny)) && hasTypeVar(resolved)) {
    return base
  }
  return resolved
}

/** Resolve a child's pre-substitution JVM type without surfacing `ExprTpeError` on dead subtrees. */
function safeResolveForRecord(exp: Expr, tv: number, valScope: ReadonlyMap<number, SType>): SType {
  try {
    return rootStaticType(exp, tv, valScope)
  } catch (err) {
    if (err instanceof ExprTpeError) return { tag: 'SAny' }
    throw err
  }
}

/**
 * Walk `root` before `substituteDeserialize` and record the parse-time JVM static type
 * of every `MethodCall`, `PropertyCall`, and `ValUse` whose `exprTpe` contains ergots'
 * own `SAny`. Swallows `ExprTpeError` so malformed dead subtrees still surface only at
 * the JVM's own rebuild or evaluation site.
 */
export function recordPreSubstTypes(
  root: Expr,
  tv: number,
  valScope: ReadonlyMap<number, SType> = EMPTY_VAL_SCOPE,
): void {
  const visit = (exp: Expr, scope: ReadonlyMap<number, SType>): void => {
    switch (exp.tag) {
      case 'Const':
      case 'ConstPlaceholder':
      case 'Context':
      case 'Global':
      case 'GlobalVars':
      case 'LastBlockUtxoRootHash':
      case 'GetVar':
      case 'TaggedVariable':
      case 'DeserializeContext':
        return
      case 'ValUse': {
        if (hasSAny(exp.tpe)) {
          const bound = scope.get(exp.valId)
          if (bound !== undefined) preSubstTypes.set(exp, bound)
        }
        return
      }
      case 'And':
      case 'Or':
      case 'LogicalNot':
      case 'Negation':
      case 'BitInversion':
      case 'OptionGet':
      case 'OptionIsDefined':
      case 'ExtractAmount':
      case 'ExtractBytes':
      case 'ExtractBytesWithNoRef':
      case 'ExtractScriptBytes':
      case 'ExtractCreationInfo':
      case 'ExtractId':
      case 'ExtractRegisterAs':
      case 'SizeOf':
      case 'BoolToSigmaProp':
      case 'CreateProveDlog':
      case 'SigmaPropBytes':
      case 'SigmaPropIsProven':
      case 'DecodePoint':
      case 'CalcBlake2b256':
      case 'CalcSha256':
      case 'LongToByteArray':
      case 'ByteArrayToLong':
      case 'ByteArrayToBigInt':
      case 'XorOf':
      case 'SelectField':
      case 'Upcast':
      case 'Downcast':
      case 'ZkProofBlock':
      case 'ModQ':
        visit(exp.input, scope)
        return
      case 'BinOp':
      case 'Xor':
      case 'MultiplyGroup':
      case 'Exponentiate':
      case 'ModQArith':
        visit(exp.left, scope)
        visit(exp.right, scope)
        return
      case 'Append':
        visit(exp.input, scope)
        visit(exp.col2, scope)
        return
      case 'Atleast':
        visit(exp.bound, scope)
        visit(exp.input, scope)
        return
      case 'OptionGetOrElse':
        visit(exp.input, scope)
        visit(exp.default, scope)
        return
      case 'Map':
        visit(exp.input, scope)
        visit(exp.mapper, scope)
        return
      case 'Filter':
      case 'Exists':
      case 'ForAll':
        visit(exp.input, scope)
        visit(exp.condition, scope)
        return
      case 'If':
        visit(exp.condition, scope)
        visit(exp.trueBranch, scope)
        visit(exp.falseBranch, scope)
        return
      case 'Slice':
        visit(exp.input, scope)
        visit(exp.from, scope)
        visit(exp.until, scope)
        return
      case 'Fold':
        visit(exp.input, scope)
        visit(exp.zero, scope)
        visit(exp.foldOp, scope)
        return
      case 'TreeLookup':
        visit(exp.tree, scope)
        visit(exp.key, scope)
        visit(exp.proof, scope)
        return
      case 'SubstConstants':
        visit(exp.scriptBytes, scope)
        visit(exp.positions, scope)
        visit(exp.newValues, scope)
        return
      case 'CreateProveDhTuple':
        visit(exp.g, scope)
        visit(exp.h, scope)
        visit(exp.u, scope)
        visit(exp.v, scope)
        return
      case 'CreateAvlTree':
        visit(exp.flags, scope)
        visit(exp.digest, scope)
        visit(exp.keyLength, scope)
        visit(exp.valueLength, scope)
        return
      case 'Collection':
        if (exp.kind === 'BoolConstants') return
        for (const item of exp.items) visit(item, scope)
        return
      case 'Tuple':
      case 'SigmaAnd':
      case 'SigmaOr':
        for (const item of exp.items) visit(item, scope)
        return
      case 'FuncValue': {
        let next = scope
        if (exp.args.length > 0) {
          const m = new Map(scope)
          for (const arg of exp.args) m.set(arg.id, arg.tpe)
          next = m
        }
        visit(exp.body, next)
        return
      }
      case 'Apply':
        visit(exp.func, scope)
        for (const arg of exp.args) visit(arg, scope)
        return
      case 'MethodCall': {
        visit(exp.obj, scope)
        for (const arg of exp.args) visit(arg, scope)
        const base = safeExprTpe(exp, tv)
        if (base !== null && hasSAny(base)) {
          const resolved = computeCallStaticType(exp, scope, base, (c, s) => safeResolveForRecord(c, tv, s))
          preSubstTypes.set(exp, resolved)
        }
        return
      }
      case 'PropertyCall': {
        visit(exp.obj, scope)
        const base = safeExprTpe(exp, tv)
        if (base !== null && hasSAny(base)) {
          const resolved = computeCallStaticType(exp, scope, base, (c, s) => safeResolveForRecord(c, tv, s))
          preSubstTypes.set(exp, resolved)
        }
        return
      }
      case 'BlockValue': {
        let next = scope
        if (exp.items.length > 0) {
          const m = new Map(scope)
          for (const item of exp.items) {
            if (item.tag === 'ValDef') {
              visit(item.rhs, m)
              m.set(item.id, safeResolveForRecord(item.rhs, tv, m))
            } else {
              visit(item, m)
            }
          }
          next = m
        }
        visit(exp.result, next)
        return
      }
      case 'ValDef':
        visit(exp.rhs, scope)
        return
      case 'ByIndex':
        visit(exp.input, scope)
        visit(exp.index, scope)
        if (exp.default !== null) visit(exp.default, scope)
        return
      case 'DeserializeRegister':
        if (exp.default !== null) visit(exp.default, scope)
        return
      default: {
        const _exhaustive: never = exp
        return _exhaustive
      }
    }
  }
  visit(root, valScope)
}

/**
 * Resolve `exp`'s JVM static type for `toValidScriptType`, returning parse-time
 * recorded types for `MethodCall`, `PropertyCall`, and `ValUse` nodes and
 * consulting `METHOD_SIGNATURES` for newly decoded scripts whose `exprTpe`
 * carries ergots' own `SAny`.
 * Preserves unbound `STypeVar`s (as `SMethod.specializeFor` does) instead of
 * collapsing them to own `SAny`.
 */
export function rootStaticType(
  exp: Expr,
  tv: number,
  valScope: ReadonlyMap<number, SType> = EMPTY_VAL_SCOPE,
): SType {
  const base = exprTpe(exp, tv)
  if (!hasSAny(base)) return base
  switch (exp.tag) {
    case 'ValUse': {
      const pre = preSubstTypes.get(exp)
      if (pre !== undefined) return pre
      const bound = valScope.get(exp.valId)
      return bound !== undefined ? bound : base
    }
    case 'MethodCall':
    case 'PropertyCall': {
      const pre = preSubstTypes.get(exp)
      if (pre !== undefined) return pre
      return computeCallStaticType(exp, valScope, base, (c, s) => rootStaticType(c, tv, s))
    }
    case 'BinOp': {
      if (exp.op.kind === 'Arith') {
        if (tv < 3) {
          const rec = recordedArithUpcast(exp)
          if (rec?.side === 'left') return rec.target
        }
        return rootStaticType(exp.left, tv, valScope)
      }
      return base
    }
    case 'If':
      return rootStaticType(exp.trueBranch, tv, valScope)
    case 'BlockValue': {
      let scope = valScope
      if (exp.items.length > 0) {
        const next = new Map(valScope)
        for (const item of exp.items) {
          if (item.tag === 'ValDef') {
            next.set(item.id, rootStaticType(item.rhs, tv, next))
          }
        }
        scope = next
      }
      return rootStaticType(exp.result, tv, scope)
    }
    case 'Apply': {
      const fn = rootStaticType(exp.func, tv, valScope)
      return fn.tag === 'SFunc' ? fn.result : base
    }
    case 'FuncValue': {
      let scope = valScope
      if (exp.args.length > 0) {
        const next = new Map(valScope)
        for (const arg of exp.args) next.set(arg.id, arg.tpe)
        scope = next
      }
      return {
        tag: 'SFunc',
        args: exp.args.map((a) => a.tpe),
        result: rootStaticType(exp.body, tv, scope),
        tpeParams: [],
      }
    }
    case 'OptionGet':
    case 'OptionGetOrElse': {
      const inner = rootStaticType(exp.input, tv, valScope)
      return inner.tag === 'SOption' ? inner.elem : base
    }
    case 'ByIndex': {
      const inner = rootStaticType(exp.input, tv, valScope)
      return inner.tag === 'SColl' ? inner.elem : base
    }
    case 'SelectField': {
      const inner = rootStaticType(exp.input, tv, valScope)
      if (inner.tag === 'STuple') {
        const item = inner.items[exp.fieldIndex - 1]
        if (item !== undefined) return item
      }
      return base
    }
    case 'Tuple':
      return { tag: 'STuple', items: exp.items.map((it) => rootStaticType(it, tv, valScope)) }
    case 'Filter':
    case 'Slice':
    case 'Append':
      return rootStaticType(exp.input, tv, valScope)
    case 'Map': {
      const fn = rootStaticType(exp.mapper, tv, valScope)
      return fn.tag === 'SFunc' ? { tag: 'SColl', elem: fn.result } : base
    }
    case 'Fold':
      return rootStaticType(exp.zero, tv, valScope)
    default:
      return base
  }
}
