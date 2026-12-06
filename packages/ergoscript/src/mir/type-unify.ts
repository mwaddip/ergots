/**
 * Type-variable unification + substitution over {@link SType}.
 *
 * A direct port of the JVM sigma-state `ast` package object
 * (`core/shared/src/main/scala/sigma/ast/package.scala:17-81`): `unifyTypes`
 * (one-directional matching of a PATTERN type against a CONCRETE type),
 * `unifyTypeLists` (pairwise unify + consistent merge), and `applySubst`
 * (substitute bound vars throughout a type). The method return-type resolver
 * (`mir/method-signatures.ts`) drives these to bind a generic method's `tRange`
 * from its call-site operands — exactly as the JVM `MethodCallSerializer`
 * does at deserialize time (`getSpecializedMethodFor` → `SMethod.specializeFor`).
 *
 * Layering: imports only `mir/types` + `mir/stype-helpers` (both IR-layer); no
 * `eval/` dependency, mirroring the JVM split (type machinery in the IR crate).
 *
 * Spec: docs/specs/2026-06-02-ergoscript-v6-p0-typevar-substitution-engine-design.md
 */

import type { SType } from './types'
import { ExprTpeError } from './expr-tpe-error'
import { SANY_JVM } from './types'
import { isPrimitive } from './stype-helpers'
import { scriptTypeEquals } from './jvm-types'

/** A substitution of type-variable NAMES to concrete types (JVM `STypeSubst`). */
export type STypeSubst = Map<string, SType>

/**
 * One-directional match: `t1` is the pattern (may contain `STypeVar`), `t2` the
 * concrete type. Returns the binding map (possibly empty) on success, or `null`
 * on failure. Mirrors JVM `unifyTypes` (package.scala:39-64); our `SType` union
 * has no `STypeApply`, so that case is absent.
 */
export function unifyTypes(t1: SType, t2: SType): STypeSubst | null {
  if (t1.tag === 'STypeVar') {
    if (t2.tag === 'STypeVar') return t1.name === t2.name ? new Map() : null
    return new Map([[t1.name, t2]])
  }
  if (t1.tag === 'SAny') return new Map()
  if (t1.tag === 'SColl') {
    if (t2.tag === 'SColl') return unifyTypes(t1.elem, t2.elem)
    // package.scala:46-47: `case (e1: SCollectionType[_], _: STuple) => unifyTypes(e1.elemType, SAny)`,
    // the JVM's own SAny (STuple's elemType), a known type the parse-time checks compare as such; not
    // ergots' own unresolved SAny, which they would pass (residual 1).
    if (t2.tag === 'STuple') return unifyTypes(t1.elem, SANY_JVM)
    return null
  }
  if (t1.tag === 'SOption') {
    return t2.tag === 'SOption' ? unifyTypes(t1.elem, t2.elem) : null
  }
  if (t1.tag === 'STuple') {
    return t2.tag === 'STuple' && t1.items.length === t2.items.length
      ? unifyTypeLists(t1.items, t2.items)
      : null
  }
  if (t1.tag === 'SFunc') {
    return t2.tag === 'SFunc' && t1.args.length === t2.args.length
      ? unifyTypeLists([...t1.args, t1.result], [...t2.args, t2.result])
      : null
  }
  // JVM: "necessary for implicit conversion in Coll(bool, prop, bool)".
  if (t1.tag === 'SBoolean' && t2.tag === 'SSigmaProp') return new Map()
  // JVM `case (SPrimType(e1), SPrimType(e2)) if e1 == e2`. `SPrimType.unapply`
  // (SType.scala:338) is `allPredefTypes.find(_ == t)` — a MEMBERSHIP lookup, not
  // an `extends SPrimType` trait check. `v5PredefTypes` (SType.scala:106-109)
  // includes SBox/SAvlTree/SContext/SGlobal/SHeader/SPreHeader/SString alongside
  // the numerics — the exact set `isPrimitive`'s PRIMITIVE_TAGS holds. So a
  // same-tag predef pair like (SBox, SBox) unifies to empty here, matching JVM
  // (NOT over-broad: tag equality on a zero-payload type ⇒ both sides are that
  // predef type ⇒ JVM's `SPrimType.unapply` succeeds on both with e1 == e2).
  if (isPrimitive(t1) && t1.tag === t2.tag) return new Map()
  return null
}

/**
 * Pairwise-unify two lists up to the shorter length (matching JVM `.zipped`,
 * `package.scala:17-33`), merging per-pair substitutions. A type var bound to
 * two distinct types (including `SANY_JVM` vs `NOTYPE_JVM` via
 * `scriptTypeEquals`) is a conflict → `null`.
 */
export function unifyTypeLists(
  items1: readonly SType[],
  items2: readonly SType[]
): STypeSubst | null {
  const len = Math.min(items1.length, items2.length)
  const merged: STypeSubst = new Map()
  for (let i = 0; i < len; i++) {
    const s = unifyTypes(items1[i]!, items2[i]!)
    if (s === null) return null
    for (const [name, t] of s) {
      const prev = merged.get(name)
      if (prev !== undefined && !scriptTypeEquals(prev, t)) return null
      merged.set(name, t)
    }
  }
  return merged
}

/**
 * Substitute every `STypeVar` present in `subst` throughout `tpe`.
 *
 * The two branches are consensus-visible. A root `SFunc` is rebuilt explicitly
 * and drops substituted parameters. Every other root goes through the JVM's
 * generic bottom-up Kiama rewrite, including `STypeParam.ident` fields nested
 * inside an `SFunc`. Replacing such an identifier with a non-`STypeVar` cannot
 * rebuild `STypeParam` and throws. Mirrors sigma-state v6.0.7
 * `core/shared/src/main/scala/sigma/ast/package.scala:72-81`.
 */
export function applySubst(tpe: SType, subst: STypeSubst): SType {
  if (tpe.tag === 'SFunc') {
    return {
      tag: 'SFunc',
      args: tpe.args.map((t) => applySubst(t, subst)),
      result: applySubst(tpe.result, subst),
      tpeParams: tpe.tpeParams.filter((p) => !subst.has(p.name)),
    }
  }
  return rewriteSubstBottomUp(tpe, subst)
}

/**
 * JVM `rewrite(everywherebu(substRule))(tpe)` for the non-`SFunc` branch of
 * `applySubst`. `STypeParam` is represented by each `SFunc.tpeParams` entry in
 * this MIR, so its rebuilt identifier must still be an `STypeVar`.
 */
function rewriteSubstBottomUp(tpe: SType, subst: STypeSubst): SType {
  switch (tpe.tag) {
    case 'STypeVar':
      return subst.get(tpe.name) ?? tpe
    case 'SColl':
      return { tag: 'SColl', elem: rewriteSubstBottomUp(tpe.elem, subst) }
    case 'SOption':
      return { tag: 'SOption', elem: rewriteSubstBottomUp(tpe.elem, subst) }
    case 'STuple':
      return {
        tag: 'STuple',
        items: tpe.items.map((item) => rewriteSubstBottomUp(item, subst)),
      }
    case 'SFunc':
      return {
        tag: 'SFunc',
        args: tpe.args.map((arg) => rewriteSubstBottomUp(arg, subst)),
        result: rewriteSubstBottomUp(tpe.result, subst),
        tpeParams: tpe.tpeParams.map((param) => {
          const replacement = subst.get(param.name)
          if (replacement === undefined) return param
          if (replacement.tag !== 'STypeVar') {
            throw new ExprTpeError(
              `applySubst cannot rebuild STypeParam(${param.name}) from ${replacement.tag}`,
              'type-subst-invalid-tpe-param'
            )
          }
          return { name: replacement.name }
        }),
      }
    default:
      return tpe
  }
}
