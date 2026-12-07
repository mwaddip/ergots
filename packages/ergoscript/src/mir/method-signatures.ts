/**
 * Static signatures for every method pair accepted by sigma-state v6.0.7.
 *
 * The catalog transcribes the active v5 and v6 containers in
 * `data/shared/src/main/scala/sigma/ast/methods.scala:232-2021`. It preserves
 * exact type-variable names because JVM unification compares `STypeVar` names.
 * The wire lookup remains version-gated in `wire/jvm-method-table.ts`; this
 * module owns the signature after that lookup succeeds.
 */

import type { SType, STypeVar } from './types'
import { applySubst, unifyTypeLists } from './type-unify'
import type { STypeSubst } from './type-unify'

export interface MethodSignature {
  readonly tDom: readonly SType[]
  readonly tRange: SType
  readonly tpeParams?: readonly STypeVar[]
  readonly explicitTypeArgs?: readonly string[]
}

type SFuncType = Extract<SType, { tag: 'SFunc' }>

const SBOOLEAN: SType = { tag: 'SBoolean' }
const SBYTE: SType = { tag: 'SByte' }
const SSHORT: SType = { tag: 'SShort' }
const SINT: SType = { tag: 'SInt' }
const SLONG: SType = { tag: 'SLong' }
const SBIGINT: SType = { tag: 'SBigInt' }
const SUNSIGNED_BIGINT: SType = { tag: 'SUnsignedBigInt' }
const SGROUP_ELEMENT: SType = { tag: 'SGroupElement' }
const SSIGMA_PROP: SType = { tag: 'SSigmaProp' }
const SBOX: SType = { tag: 'SBox' }
const SAVL_TREE: SType = { tag: 'SAvlTree' }
const SHEADER: SType = { tag: 'SHeader' }
const SPRE_HEADER: SType = { tag: 'SPreHeader' }
const SCONTEXT: SType = { tag: 'SContext' }
const SGLOBAL: SType = { tag: 'SGlobal' }

const typeVar = (name: string): SType => ({ tag: 'STypeVar', name })
const coll = (elem: SType): SType => ({ tag: 'SColl', elem })
const option = (elem: SType): SType => ({ tag: 'SOption', elem })
const tuple = (...items: SType[]): SType => ({ tag: 'STuple', items })
const func = (
  args: SType[],
  result: SType,
  tpeParams: STypeVar[] = []
): SType => ({ tag: 'SFunc', args, result, tpeParams })

const T = typeVar('T')
const R = typeVar('R')
const IV = typeVar('IV')
const OV = typeVar('OV')
const COLL_BYTE = coll(SBYTE)
const COLL_BOOLEAN = coll(SBOOLEAN)
const COLL_INT = coll(SINT)
const COLL_BOX = coll(SBOX)
const COLL_HEADER = coll(SHEADER)
const COLL_COLL_BYTE = coll(COLL_BYTE)
const OPTION_INT = option(SINT)
const OPTION_AVL = option(SAVL_TREE)
const TOKEN = tuple(COLL_BYTE, SLONG)
const COLL_TOKEN = coll(TOKEN)
const KEY_VALUE = tuple(COLL_BYTE, COLL_BYTE)
const COLL_KEY_VALUE = coll(KEY_VALUE)

function key(typeId: number, methodId: number): string {
  return `${typeId}:${methodId}`
}

function signature(
  tDom: readonly SType[],
  tRange: SType,
  tpeParams: readonly string[] = [],
  explicitTypeArgs: readonly string[] = []
): MethodSignature {
  const result: {
    tDom: readonly SType[]
    tRange: SType
    tpeParams?: readonly STypeVar[]
    explicitTypeArgs?: readonly string[]
  } = { tDom, tRange }
  if (tpeParams.length > 0) result.tpeParams = tpeParams.map((name) => ({ name }))
  if (explicitTypeArgs.length > 0) result.explicitTypeArgs = explicitTypeArgs
  return result
}

const entries: Array<[string, MethodSignature]> = []
function add(typeId: number, methodId: number, sig: MethodSignature): void {
  entries.push([key(typeId, methodId), sig])
}

/** Numeric containers, `methods.scala:232-626`. */
const numericTypes: ReadonlyArray<[number, SType]> = [
  [2, SBYTE],
  [3, SSHORT],
  [4, SINT],
  [5, SLONG],
  [6, SBIGINT],
  [9, SUNSIGNED_BIGINT],
]
for (const [typeId, receiver] of numericTypes) {
  add(typeId, 1, signature([receiver], SBYTE))
  add(typeId, 2, signature([receiver], SSHORT))
  add(typeId, 3, signature([receiver], SINT))
  add(typeId, 4, signature([receiver], SLONG))
  add(typeId, 5, signature([receiver], SBIGINT))
  add(typeId, 6, signature([receiver], COLL_BYTE))
  add(typeId, 7, signature([receiver], COLL_BOOLEAN))
  add(typeId, 8, signature([receiver], receiver))
  add(typeId, 9, signature([receiver, receiver], receiver))
  add(typeId, 10, signature([receiver, receiver], receiver))
  add(typeId, 11, signature([receiver, receiver], receiver))
  add(typeId, 12, signature([receiver, SINT], receiver))
  add(typeId, 13, signature([receiver, SINT], receiver))
}
add(6, 14, signature([SBIGINT], SUNSIGNED_BIGINT))
add(6, 15, signature([SBIGINT, SUNSIGNED_BIGINT], SUNSIGNED_BIGINT))
add(9, 14, signature([SUNSIGNED_BIGINT, SUNSIGNED_BIGINT], SUNSIGNED_BIGINT))
add(9, 15, signature([SUNSIGNED_BIGINT, SUNSIGNED_BIGINT, SUNSIGNED_BIGINT], SUNSIGNED_BIGINT))
add(9, 16, signature([SUNSIGNED_BIGINT, SUNSIGNED_BIGINT, SUNSIGNED_BIGINT], SUNSIGNED_BIGINT))
add(9, 17, signature([SUNSIGNED_BIGINT, SUNSIGNED_BIGINT, SUNSIGNED_BIGINT], SUNSIGNED_BIGINT))
add(9, 18, signature([SUNSIGNED_BIGINT, SUNSIGNED_BIGINT], SUNSIGNED_BIGINT))
add(9, 19, signature([SUNSIGNED_BIGINT], SBIGINT))

/** GroupElement and SigmaProp, `methods.scala:634-715`. */
add(7, 2, signature([SGROUP_ELEMENT], COLL_BYTE))
add(7, 3, signature([SGROUP_ELEMENT, SBIGINT], SGROUP_ELEMENT))
add(7, 4, signature([SGROUP_ELEMENT, SGROUP_ELEMENT], SGROUP_ELEMENT))
add(7, 5, signature([SGROUP_ELEMENT], SGROUP_ELEMENT))
add(7, 6, signature([SGROUP_ELEMENT, SUNSIGNED_BIGINT], SGROUP_ELEMENT))
add(8, 1, signature([SSIGMA_PROP], COLL_BYTE))
add(8, 2, signature([SSIGMA_PROP], SBOOLEAN))

/** Option, `methods.scala:727-803`. */
const OPTION_T = option(T)
add(36, 2, signature([OPTION_T], SBOOLEAN))
add(36, 3, signature([OPTION_T], T))
add(36, 4, signature([OPTION_T, T], T, ['T']))
add(36, 7, signature([OPTION_T, func([T], R)], option(R), ['T', 'R']))
add(36, 8, signature([OPTION_T, func([T], SBOOLEAN)], OPTION_T, ['T']))

/** Collection, `methods.scala:805-1229`. */
const COLL_IV = coll(IV)
const COLL_OV = coll(OV)
const PREDICATE_IV = func([IV], SBOOLEAN)
add(12, 1, signature([COLL_IV], SINT))
add(12, 2, signature([COLL_IV, SINT, IV], IV, ['IV']))
add(12, 3, signature([COLL_IV, func([IV], OV)], COLL_OV, ['IV', 'OV']))
add(12, 4, signature([COLL_IV, PREDICATE_IV], SBOOLEAN, ['IV']))
add(12, 5, signature([COLL_IV, OV, func([OV, IV], OV)], OV, ['IV', 'OV']))
add(12, 6, signature([COLL_IV, PREDICATE_IV], SBOOLEAN, ['IV']))
add(12, 7, signature([COLL_IV, SINT, SINT], COLL_IV, ['IV']))
add(12, 8, signature([COLL_IV, PREDICATE_IV], COLL_IV, ['IV']))
add(12, 9, signature([COLL_IV, COLL_IV], COLL_IV, ['IV']))
add(12, 10, signature([COLL_IV, SINT], IV, ['IV']))
add(12, 14, signature([COLL_IV], COLL_INT))
add(12, 15, signature([COLL_IV, func([IV], COLL_OV)], COLL_OV, ['IV', 'OV']))
add(12, 19, signature([COLL_IV, SINT, COLL_IV, SINT], COLL_IV, ['IV']))
add(12, 20, signature([COLL_IV, SINT, IV], COLL_IV, ['IV']))
add(12, 21, signature([COLL_IV, COLL_INT, COLL_IV], COLL_IV, ['IV']))
add(12, 26, signature([COLL_IV, IV, SINT], SINT, ['IV']))
add(12, 29, signature([COLL_IV, COLL_OV], coll(tuple(IV, OV)), ['IV', 'OV']))
add(12, 30, signature([COLL_IV], COLL_IV, ['IV']))
add(12, 31, signature([COLL_IV, COLL_IV], SBOOLEAN, ['IV']))
add(12, 32, signature([COLL_IV, COLL_IV], SBOOLEAN, ['IV']))
add(12, 33, signature([COLL_IV, SINT], option(IV), ['IV']))

/** Box, `methods.scala:1263-1381`. */
add(99, 1, signature([SBOX], SLONG))
add(99, 2, signature([SBOX], COLL_BYTE))
add(99, 3, signature([SBOX], COLL_BYTE))
add(99, 4, signature([SBOX], COLL_BYTE))
add(99, 5, signature([SBOX], COLL_BYTE))
add(99, 6, signature([SBOX], tuple(SINT, COLL_BYTE)))
add(99, 7, signature([SBOX, SINT], option(T), ['T']))
add(99, 8, signature([SBOX], COLL_TOKEN))
for (let methodId = 9; methodId <= 18; methodId++) {
  add(99, methodId, signature([SBOX], option(T), ['T']))
}
add(99, 19, signature([SBOX, SINT], option(T), ['T'], ['T']))

/** AvlTree, `methods.scala:1383-1728`. */
add(100, 1, signature([SAVL_TREE], COLL_BYTE))
add(100, 2, signature([SAVL_TREE], SBYTE))
add(100, 3, signature([SAVL_TREE], SINT))
add(100, 4, signature([SAVL_TREE], OPTION_INT))
add(100, 5, signature([SAVL_TREE], SBOOLEAN))
add(100, 6, signature([SAVL_TREE], SBOOLEAN))
add(100, 7, signature([SAVL_TREE], SBOOLEAN))
add(100, 8, signature([SAVL_TREE, SBYTE], SAVL_TREE))
add(100, 9, signature([SAVL_TREE, COLL_BYTE, COLL_BYTE], SBOOLEAN))
add(100, 10, signature([SAVL_TREE, COLL_BYTE, COLL_BYTE], option(COLL_BYTE)))
add(100, 11, signature([SAVL_TREE, COLL_COLL_BYTE, COLL_BYTE], coll(option(COLL_BYTE))))
add(100, 12, signature([SAVL_TREE, COLL_KEY_VALUE, COLL_BYTE], OPTION_AVL))
add(100, 13, signature([SAVL_TREE, COLL_KEY_VALUE, COLL_BYTE], OPTION_AVL))
add(100, 14, signature([SAVL_TREE, COLL_COLL_BYTE, COLL_BYTE], OPTION_AVL))
add(100, 15, signature([SAVL_TREE, COLL_BYTE], SAVL_TREE))
add(100, 16, signature([SAVL_TREE, COLL_KEY_VALUE, COLL_BYTE], OPTION_AVL))

/** Context, `methods.scala:1730-1792`. */
add(101, 1, signature([SCONTEXT], COLL_BOX))
add(101, 2, signature([SCONTEXT], COLL_HEADER))
add(101, 3, signature([SCONTEXT], SPRE_HEADER))
add(101, 4, signature([SCONTEXT], COLL_BOX))
add(101, 5, signature([SCONTEXT], COLL_BOX))
add(101, 6, signature([SCONTEXT], SINT))
add(101, 7, signature([SCONTEXT], SBOX))
add(101, 8, signature([SCONTEXT], SINT))
add(101, 9, signature([SCONTEXT], SAVL_TREE))
add(101, 10, signature([SCONTEXT], COLL_BYTE))
add(101, 11, signature([SCONTEXT, SBYTE], option(T), ['T']))
add(101, 12, signature([SCONTEXT, SSHORT, SBYTE], option(T), ['T'], ['T']))

/** Header and PreHeader, `methods.scala:1794-1866`. */
const headerRanges: readonly SType[] = [
  COLL_BYTE,
  SBYTE,
  COLL_BYTE,
  COLL_BYTE,
  SAVL_TREE,
  COLL_BYTE,
  SLONG,
  SLONG,
  SINT,
  COLL_BYTE,
  SGROUP_ELEMENT,
  SGROUP_ELEMENT,
  COLL_BYTE,
  SBIGINT,
  COLL_BYTE,
]
headerRanges.forEach((range, index) => add(104, index + 1, signature([SHEADER], range)))
add(104, 16, signature([SHEADER], SBOOLEAN))
const preHeaderRanges: readonly SType[] = [
  SBYTE,
  COLL_BYTE,
  SLONG,
  SLONG,
  SINT,
  SGROUP_ELEMENT,
  COLL_BYTE,
]
preHeaderRanges.forEach((range, index) => add(105, index + 1, signature([SPRE_HEADER], range)))

/** Global, `methods.scala:1868-2021`. */
add(106, 1, signature([SGLOBAL], SGROUP_ELEMENT))
add(106, 2, signature([SGLOBAL, COLL_BYTE, COLL_BYTE], COLL_BYTE))
add(106, 3, signature([SGLOBAL, T], COLL_BYTE, ['T']))
add(106, 4, signature([SGLOBAL, COLL_BYTE], T, ['T'], ['T']))
add(106, 5, signature([SGLOBAL, COLL_BYTE], T, ['T'], ['T']))
add(106, 6, signature([SGLOBAL, SBIGINT], SLONG))
add(106, 7, signature([SGLOBAL, SLONG], SBIGINT))
add(106, 8, signature([SGLOBAL, SINT, COLL_BYTE, COLL_BYTE, COLL_BYTE, SINT], SUNSIGNED_BIGINT))
add(106, 9, signature([SGLOBAL, T], option(T), ['T'], ['T']))
add(106, 10, signature([SGLOBAL], option(T), ['T'], ['T']))

const METHOD_SIGNATURES: ReadonlyMap<string, MethodSignature> = new Map(entries)
if (METHOD_SIGNATURES.size !== entries.length) {
  throw new Error('duplicate JVM method signature key')
}

/** Look up the JVM method signature for a `(typeId, methodId)` pair. */
export function methodSignature(typeId: number, methodId: number): MethodSignature | undefined {
  return METHOD_SIGNATURES.get(key(typeId, methodId))
}

/**
 * Mirror JVM `getSpecializedMethodFor` / `SMethod.specializeFor`
 * (`MethodCallSerializer.scala:84-96`, `SMethod.scala:177-199`):
 *   (1) apply explicit type args to `tDom` + `tRange` (`withConcreteTypes`),
 *   (2) unify the substituted `tDom` against `[receiver, ...argTpes]`.
 *
 * When unification fails, `SMethod.specializeFor` returns the unspecialised
 * table method unchanged, leaving its `tRange` type variables intact (for
 * example `Coll[OV]` on `Coll.map` / `Coll.flatMap`, which `stypeToRType`
 * then rejects at evaluation).
 */
export function specializeMethodRange(
  sig: MethodSignature,
  receiver: SType,
  argTpes: readonly SType[],
  explicitTypeArgs: Record<string, SType>
): SType {
  const explicitSubst: STypeSubst = new Map(Object.entries(explicitTypeArgs))
  const tDom = sig.tDom.map((t) => applySubst(t, explicitSubst))
  const tRange = applySubst(sig.tRange, explicitSubst)
  const unified = unifyTypeLists(tDom, [receiver, ...argTpes])
  return unified === null ? tRange : applySubst(tRange, unified)
}

/**
 * Ordered explicit type-variable names written after a call body.
 *
 * Source: sigma-state v6.0.7 `methods.scala:1338-1347,1755-1765,1905-1999`
 * and `MethodCallSerializer.scala:58-65`.
 */
export function explicitTypeArgNames(typeId: number, methodId: number): readonly string[] {
  return methodSignature(typeId, methodId)?.explicitTypeArgs ?? []
}

function asFunction(sig: MethodSignature): SFuncType {
  return {
    tag: 'SFunc',
    args: [...sig.tDom],
    result: sig.tRange,
    tpeParams: [...(sig.tpeParams ?? [])],
  }
}

function withConcreteTypes(method: SFuncType, subst: STypeSubst): SFuncType {
  return (subst.size === 0 ? method : applySubst(method, subst)) as SFuncType
}

/**
 * JVM `SMethod.specializeFor`: a failed unification or an empty substitution
 * returns the method unchanged. Source: sigma-state v6.0.7
 * `data/shared/src/main/scala/sigma/ast/SMethod.scala:193-199`.
 */
function specializeFor(method: SFuncType, actualTypes: readonly SType[]): SFuncType {
  const subst = unifyTypeLists(method.args, actualTypes)
  return subst !== null && subst.size > 0 ? withConcreteTypes(method, subst) : method
}

function explicitSubstFor(
  sig: MethodSignature,
  explicitTypeArgs: Readonly<Record<string, SType>>,
): STypeSubst {
  const subst: STypeSubst = new Map()
  for (const name of sig.explicitTypeArgs ?? []) {
    const tpe = explicitTypeArgs[name]
    if (tpe !== undefined) subst.set(name, tpe)
  }
  return subst
}

/**
 * Specialized `method.stype.tRange` of a `MethodCall` BEFORE `MethodCall.tpe`'s
 * second explicit substitution. Mirrors `MethodCallSerializer.getSpecializedMethodFor`
 * (`MethodCallSerializer.scala:77-97`) and feeds `SMethod.extraDescriptors`
 * (`SMethod.scala:108-115`).
 */
export function resolveSpecializedMethodRange(
  sig: MethodSignature,
  receiver: SType,
  argTypes: readonly SType[],
  explicitTypeArgs: Readonly<Record<string, SType>>
): SType {
  const explicitSubst = explicitSubstFor(sig, explicitTypeArgs)
  const concreteMethod = withConcreteTypes(asFunction(sig), explicitSubst)
  return specializeFor(concreteMethod, [receiver, ...argTypes]).result
}

/**
 * Static type of a parsed `MethodCall` (`MethodCall.tpe`).
 *
 * Mirrors sigma-state v6.0.7 `MethodCallSerializer.scala:77-97`, followed by
 * the second explicit substitution in `values.scala:1355-1357`.
 */
export function resolveMethodCallType(
  sig: MethodSignature,
  receiver: SType,
  argTypes: readonly SType[],
  explicitTypeArgs: Readonly<Record<string, SType>>
): SType {
  const explicitSubst = explicitSubstFor(sig, explicitTypeArgs)
  const range = resolveSpecializedMethodRange(sig, receiver, argTypes, explicitTypeArgs)
  return explicitSubst.size === 0 ? range : applySubst(range, explicitSubst)
}

/**
 * Specialized `method.stype.tRange` of a `PropertyCall` BEFORE `MethodCall.tpe`'s
 * second explicit substitution. Mirrors `PropertyCallSerializer.scala:36-50` and
 * feeds `SMethod.extraDescriptors` (`SMethod.scala:108-115`).
 */
export function resolveSpecializedPropertyRange(
  sig: MethodSignature,
  receiver: SType | undefined,
  explicitTypeArgs: Readonly<Record<string, SType>>
): SType {
  const explicitSubst = explicitSubstFor(sig, explicitTypeArgs)
  if ((sig.explicitTypeArgs?.length ?? 0) > 0) {
    return withConcreteTypes(asFunction(sig), explicitSubst).result
  }
  if (receiver === undefined) {
    throw new Error(
      'resolvePropertyCallType: receiver type is required when the signature has no explicit type arguments'
    )
  }
  return specializeFor(asFunction(sig), [receiver]).result
}

/**
 * Static type of a parsed `PropertyCall` (`MethodCall.tpe`).
 *
 * Mirrors sigma-state v6.0.7 `PropertyCallSerializer.scala:36-50`, followed
 * by `values.scala:1355-1357`. Explicit properties apply their declared type
 * arguments without receiver specialization; properties without explicit
 * arguments specialize on the receiver with an empty explicit substitution.
 */
export function resolvePropertyCallType(
  sig: MethodSignature,
  receiver: SType | undefined,
  explicitTypeArgs: Readonly<Record<string, SType>>
): SType {
  const explicitSubst = explicitSubstFor(sig, explicitTypeArgs)
  const range = resolveSpecializedPropertyRange(sig, receiver, explicitTypeArgs)
  return explicitSubst.size === 0 ? range : applySubst(range, explicitSubst)
}
