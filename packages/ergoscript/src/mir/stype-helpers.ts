/**
 * Structural helpers over {@link SType}: primitive detection and
 * deep structural equality. Pure functions, no side effects.
 */

import type { SType, STypeVar } from './types'
import { NOTYPE_JVM, SANY_JVM } from './types'

const PRIMITIVE_TAGS: ReadonlySet<SType['tag']> = new Set<SType['tag']>([
  'SBoolean',
  'SByte',
  'SShort',
  'SInt',
  'SLong',
  'SBigInt',
  'SUnsignedBigInt',
  'SGroupElement',
  'SSigmaProp',
  'SBox',
  'SAvlTree',
  'SUnit',
  'SAny',
  'SHeader',
  'SPreHeader',
  'SContext',
  'SGlobal',
  'SString'
])

/**
 * `true` when `t` is a primitive (zero-payload) `SType` — every variant
 * except the four composites (`SColl`, `STuple`, `SOption`, `SFunc`) and
 * `STypeVar`.
 *
 * Matches sigma-rust's `SType::is_prim`. `SUnsignedBigInt` is included (a v6
 * embeddable primitive).
 */
export function isPrimitive(t: SType): boolean {
  return PRIMITIVE_TAGS.has(t.tag)
}

/**
 * Deep structural equality on `SType`. Two types are equal iff their tags
 * match and (recursively) all payload fields match — collection elements,
 * tuple items in order, function args + result + type-parameter names.
 *
 * Type-parameter equality on `SFunc` compares `name` only (matching
 * `STypeVar`'s identity in sigma-rust's `STypeVar::PartialEq`).
 */
export function sTypeEquals(a: SType, b: SType): boolean {
  if (a === b) return true
  if (a.tag !== b.tag) return false
  switch (a.tag) {
    case 'SColl':
      return sTypeEquals(a.elem, (b as { tag: 'SColl'; elem: SType }).elem)
    case 'SOption':
      return sTypeEquals(a.elem, (b as { tag: 'SOption'; elem: SType }).elem)
    case 'STuple': {
      const bi = (b as { tag: 'STuple'; items: SType[] }).items
      if (a.items.length !== bi.length) return false
      // Lengths match -> bi[i] is defined for all i in range.
      return a.items.every((item, i) => sTypeEquals(item, bi[i]!))
    }
    case 'SFunc': {
      const bf = b as {
        tag: 'SFunc'
        args: SType[]
        result: SType
        tpeParams: STypeVar[]
      }
      if (a.args.length !== bf.args.length) return false
      // Lengths match -> bf.args[i] is defined for all i in range.
      if (!a.args.every((arg, i) => sTypeEquals(arg, bf.args[i]!))) return false
      if (!sTypeEquals(a.result, bf.result)) return false
      if (a.tpeParams.length !== bf.tpeParams.length) return false
      // Lengths match -> bf.tpeParams[i] is defined for all i in range.
      return a.tpeParams.every((tp, i) => tp.name === bf.tpeParams[i]!.name)
    }
    case 'STypeVar':
      return a.name === (b as { tag: 'STypeVar'; name: string }).name
    // Primitives — only tag matters, and tags already match. Enumerated
    // explicitly so adding a new SType variant becomes a compile-time error
    // via the `_exhaust: never` default below.
    case 'SBoolean':
      return true
    case 'SByte':
      return true
    case 'SShort':
      return true
    case 'SInt':
      return true
    case 'SLong':
      return true
    case 'SBigInt':
      return true
    case 'SUnsignedBigInt':
      return true
    case 'SGroupElement':
      return true
    case 'SSigmaProp':
      return true
    case 'SBox':
      return true
    case 'SAvlTree':
      return true
    case 'SUnit':
      return true
    case 'SAny':
      return true
    case 'SHeader':
      return true
    case 'SPreHeader':
      return true
    case 'SContext':
      return true
    case 'SGlobal':
      return true
    case 'SString':
      return true
    default: {
      const _exhaust: never = a
      return _exhaust
    }
  }
}

/**
 * Detect ergots' unresolved `SAny` placeholder inside a result type.
 * The JVM's SAny has its own runtime type. Its NoType marker is distinct too.
 */
export function hasSAny(t: SType): boolean {
  return hasSAnyWalk(t, undefined)
}

function hasSAnyWalk(t: SType, seen: Set<SType> | undefined): boolean {
  switch (t.tag) {
    case 'SAny':
      return t !== SANY_JVM && t !== NOTYPE_JVM
    case 'SColl':
    case 'SOption': {
      const s = seen ?? new Set<SType>()
      if (s.has(t)) return false
      s.add(t)
      return hasSAnyWalk(t.elem, s)
    }
    case 'STuple': {
      const s = seen ?? new Set<SType>()
      if (s.has(t)) return false
      s.add(t)
      return t.items.some((item) => hasSAnyWalk(item, s))
    }
    case 'SFunc': {
      const s = seen ?? new Set<SType>()
      if (s.has(t)) return false
      s.add(t)
      return t.args.some((arg) => hasSAnyWalk(arg, s)) || hasSAnyWalk(t.result, s)
    }
    default:
      return false
  }
}

/**
 * `true` when `t` contains an `STypeVar` anywhere — at the top level or nested
 * inside a composite (`SColl`/`SOption`/`STuple`/`SFunc`). Sibling to
 * {@link hasSAny}, with the same recursion structure but the `STypeVar` tag as
 * the leading hit instead of `SAny`. Used by the method-return-type resolver
 * (`mir/method-signatures.ts`) to decide whether a method's declared `t_range`
 * is CLOSED (usable verbatim) or references type variables for substitution
 * via unification (`resolveMethodCallType` / `resolvePropertyCallType`).
 */
export function hasTypeVar(t: SType): boolean {
  return hasTypeVarWalk(t, undefined)
}

function hasTypeVarWalk(t: SType, seen: Set<SType> | undefined): boolean {
  switch (t.tag) {
    case 'STypeVar':
      return true
    case 'SColl':
    case 'SOption': {
      const s = seen ?? new Set<SType>()
      if (s.has(t)) return false
      s.add(t)
      return hasTypeVarWalk(t.elem, s)
    }
    case 'STuple': {
      const s = seen ?? new Set<SType>()
      if (s.has(t)) return false
      s.add(t)
      return t.items.some((item) => hasTypeVarWalk(item, s))
    }
    case 'SFunc': {
      const s = seen ?? new Set<SType>()
      if (s.has(t)) return false
      s.add(t)
      return t.args.some((arg) => hasTypeVarWalk(arg, s)) || hasTypeVarWalk(t.result, s)
    }
    default:
      return false
  }
}

