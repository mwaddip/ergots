/**
 * A collection's class — the facts the JVM's collection object carries beyond
 * its items (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala`).
 *
 * `CollOverArray[@specialized A](toArray, builder)(tA)` (:11) is the array
 * shape: either the plain class or the specialised subclass for one primitive
 * item type. The array has its own runtime class: a primitive array, `Object[]`,
 * or an array of one reference class (`Coll[]`, `Tuple2[]`, …).
 *
 * `PairOfCols[L, R](ls, rs)` (:274) is the pair shape: two collections, one
 * per side of the pair. Each side is again one of these objects.
 *
 * A third shape `'unknown'` marks one empty collection whose array ergots
 * cannot name: a `map` or `flatMap` whose mapper's static range is ergots'
 * own unresolved `SAny` (a caller-built call outside the 199-pair JVM catalog)
 * and whose input is empty. The JVM has the real range at that call and gives
 * the collection its array; ergots carries the marker, and every reader by
 * class takes it by the rule an empty collection of the receiver's own
 * class gives.
 */

import type { SType, SValue } from '../mir/types'
import { NOTYPE_JVM, SANY_JVM } from '../mir/types'

/**
 * A typed refusal from the module when `stypeToRType` has no runtime type for
 * a descriptor or one of its components.
 *
 * Mirrors the JVM's `sys.error` arm of `Evaluation.stypeToRType`
 * (`core/shared/src/main/scala/sigma/Evaluation.scala:54-55` at 6.0.7). The
 * evaluator's facade (`eval/_coll.ts`) wraps this into
 * `EvalError('unsupported-value-type')`; callers outside the evaluator see
 * this typed error directly, with the refused type's tag on the error object.
 */
export class CollTypeRefused extends Error {
  readonly tag: string
  constructor(message: string, tag: string) {
    super(message)
    this.name = 'CollTypeRefused'
    this.tag = tag
  }
}

/**
 * A cast of a value or an array to another class a collection operation
 * refuses. Mirrors the JVM's `ClassCastException` on a specialised receiver's
 * default unbox (`BoxesRunTime.unboxToByte` and its siblings at
 * `CollsOverArrays.scala:26`) and `PairOfCols.getOrElse`'s read of a non-pair
 * default as `(d._1, d._2)` (`CollsOverArrays.scala:309-315`), and the
 * `IllegalArgumentException` Scala's array code raises in the same places.
 * The evaluator's facade (`eval/_coll.ts`) wraps this into
 * `EvalError('coll-class-cast')`; callers outside the evaluator see this
 * typed error directly.
 */
export class CollClassCast extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollClassCast'
  }
}

/** Maximum array-backed collection length (sigma.util/package.scala:7). */
export const MAX_ARRAY_LENGTH = 100_000

/**
 * Thrown when an array allocation or collection constructor would exceed
 * `MAX_ARRAY_LENGTH` (100,000 items), mirroring JVM `safeConcatArrays_v5`
 * (`sigma/util/package.scala:10-28`) and `CollOverArray` constructor
 * (`CollsOverArrays.scala:13-15`).
 */
export class CollLengthLimit extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollLengthLimit'
  }
}

/**
 * A store an array refuses: a primitive array handed an item of another class,
 * or a reference array of one class handed an item the class does not accept.
 * Mirrors the JVM's `ArrayStoreException` (`CollsOverArrays.scala:48-57` and
 * the `updated` / `updateMany` / `patch` readers). The evaluator's facade
 * (`eval/_coll.ts`) wraps this into `EvalError('coll-array-store')`; callers
 * outside the evaluator see this typed error directly.
 */
export class CollArrayStore extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollArrayStore'
  }
}

/** A class tag of the five primitive array kinds (RType.scala's PrimitiveType,
 *  and the five classTag cases Scala specialises arrays on). */
export type PrimitiveArrayClass = 'boolean' | 'byte' | 'short' | 'int' | 'long'

/** A class tag of a reference array kind — `Object[]`, or one of the named
 *  reference classes `stypeToRType` produces class tags for (Evaluation.scala
 *  :17-56, read with RType.scala's PairType/CollType/OptionType/TupleType/FuncType). */
export type ReferenceArrayClass =
  | 'Object'
  | 'Coll'
  | 'Tuple2'
  | 'Option'
  | 'BigInt'
  | 'UnsignedBigInt'
  | 'GroupElement'
  | 'SigmaProp'
  | 'Box'
  | 'AvlTree'
  | 'Header'
  | 'PreHeader'
  | 'String'
  | 'Unit'
  | 'Context'
  | 'Global'
  | 'Function1'

/** The runtime class of a collection's underlying array. */
export type ArrayClass = PrimitiveArrayClass | ReferenceArrayClass

/**
 * The class of a `Coll[A]` object.
 *
 * - `'array'` is a `CollOverArray` (CollsOverArrays.scala:11). `specialised`
 *   says whether this is the specialised subclass for one primitive item type
 *   or the plain class. `array` is the class of the underlying array.
 * - `'pairs'` is a `PairOfCols` (CollsOverArrays.scala:274). Each side has its
 *   own class — again a `CollClass`.
 * - `'unknown'` is the class of one empty collection whose array ergots
 *   cannot name: a `map` / `flatMap` result of a mapper whose static range
 *   is `SAny`, with an empty input (`eval/coll-map.ts`, `eval/scoll-flat-map.ts`).
 *   The JVM has the range type at that call and gives the collection its
 *   array; ergots does not. Only the one builder `empty` (`coll/build.ts`)
 *   produces it. Every reader by class handles it: as an operand, by the
 *   rule that an empty collection of the receiver's class gives; as a
 *   receiver, by the rules for an empty receiver of each operation.
 */
export type CollClass =
  | { shape: 'array'; specialised: boolean; array: ArrayClass }
  | { shape: 'pairs'; ls: CollClass; rs: CollClass }
  | { shape: 'unknown' }

/** Narrowing of `SValue` to its `Coll` member. */
export type CollValue = Extract<SValue, { kind: 'Coll' }>

/**
 * The class tag `stypeToRType` gives an item type (Evaluation.scala:17-56).
 *
 * The primitive types map to their primitive class tags; `SAny` is
 * `AnyType.classTag = ClassTag.Any`, whose element class is `Object`. A pair
 * type (`STuple` with exactly two items) maps to `PairType.classTag` of
 * `(A, B)`, whose array class is `Tuple2`. A tuple of another arity maps to
 * `TupleType`, whose array class is `Object` as a value (the class tag is
 * `TupleData`), but as an array class under the data reader's tuple arm
 * (`CoreDataSerializer.scala:179-180`) the class tag used is
 * `collRType(AnyType)` — `Coll`. Every `SColl` is `CollType`, whose class tag
 * is `Coll[A]`: array class `Coll`.
 *
 * Resolves component types before returning the enclosing class tag.
 */
export function arrayClassOf(elem: SType): ArrayClass {
  return arrayClassOfWalk(elem, undefined)
}

function arrayClassOfWalk(elem: SType, seen: Set<SType> | undefined): ArrayClass {
  if (elem === NOTYPE_JVM) {
    throw new CollTypeRefused('stypeToRType refuses NoType', 'NoType')
  }
  switch (elem.tag) {
    case 'SBoolean':
      return 'boolean'
    case 'SByte':
      return 'byte'
    case 'SShort':
      return 'short'
    case 'SInt':
      return 'int'
    case 'SLong':
      return 'long'
    case 'SAny':
      return 'Object'
    case 'SUnit':
      return 'Unit'
    case 'SBigInt':
      return 'BigInt'
    case 'SUnsignedBigInt':
      return 'UnsignedBigInt'
    case 'SGroupElement':
      return 'GroupElement'
    case 'SSigmaProp':
      return 'SigmaProp'
    case 'SBox':
      return 'Box'
    case 'SAvlTree':
      return 'AvlTree'
    case 'SHeader':
      return 'Header'
    case 'SPreHeader':
      return 'PreHeader'
    case 'SContext':
      return 'Context'
    case 'SGlobal':
      return 'Global'
    case 'SString':
      return 'String'
    case 'SColl': {
      const s = seen ?? new Set<SType>()
      if (!s.has(elem)) {
        arrayClassOfWalk(elem.elem, s)
        s.add(elem)
      }
      return 'Coll'
    }
    case 'SOption': {
      const s = seen ?? new Set<SType>()
      if (!s.has(elem)) {
        arrayClassOfWalk(elem.elem, s)
        s.add(elem)
      }
      return 'Option'
    }
    case 'STuple': {
      const s = seen ?? new Set<SType>()
      if (!s.has(elem)) {
        for (const item of elem.items) arrayClassOfWalk(item, s)
        s.add(elem)
      }
      return elem.items.length === 2 ? 'Tuple2' : 'Coll'
    }
    case 'SFunc':
      if (elem.args.length === 1 && elem.tpeParams.length === 0) {
        const s = seen ?? new Set<SType>()
        if (!s.has(elem)) {
          arrayClassOfWalk(elem.args[0]!, s)
          arrayClassOfWalk(elem.result, s)
          s.add(elem)
        }
        return 'Function1'
      }
      throw new CollTypeRefused(
        `stypeToRType refuses SFunc with ${elem.args.length} arguments and ${elem.tpeParams.length} type parameters`,
        'SFunc',
      )
    case 'STypeVar':
      throw new CollTypeRefused(
        `stypeToRType refuses STypeVar(${elem.name})`,
        'STypeVar',
      )
    default: {
      const exhaustive: never = elem
      throw new CollTypeRefused(
        `arrayClassOf: unhandled SType ${(exhaustive as { tag: string }).tag}`,
        (exhaustive as { tag: string }).tag,
      )
    }
  }
}

/**
 * The class of a value for an array store — the class of the array a
 * specialised receiver casts into (`CollsOverArrays.scala:48-57` and the
 * updated / updateMany / patch readers). Each `SValue` kind has one runtime
 * class, keyed by `kind`: a two-item `Tuple` is `Tuple2`, a `Lambda` is
 * `Function1`, every primitive is its primitive class, and every reference is
 * its reference class name. A `Tuple` of another arity is `Coll` on the JVM
 * (`TupleData` carries a `Coll[Any]` and `TupleType.classTag` is the class
 * tag of a collection), so the function returns `'Coll'` for it.
 */
export function runtimeClassOf(v: SValue): ArrayClass {
  switch (v.kind) {
    case 'Boolean':
      return 'boolean'
    case 'Byte':
      return 'byte'
    case 'Short':
      return 'short'
    case 'Int':
      return 'int'
    case 'Long':
      return 'long'
    case 'BigInt':
      return 'BigInt'
    case 'UnsignedBigInt':
      return 'UnsignedBigInt'
    case 'GroupElement':
      return 'GroupElement'
    case 'SigmaProp':
      return 'SigmaProp'
    case 'Box':
      return 'Box'
    case 'PreHeader':
      return 'PreHeader'
    case 'Header':
      return 'Header'
    case 'AvlTree':
      return 'AvlTree'
    case 'Unit':
      return 'Unit'
    case 'Context':
      return 'Context'
    case 'Global':
      return 'Global'
    case 'Coll':
      return 'Coll'
    case 'Option':
      return 'Option'
    case 'Lambda':
      return 'Function1'
    case 'String':
      return 'String'
    case 'Tuple':
      return v.items.length === 2 ? 'Tuple2' : 'Coll'
    default: {
      const exhaustive: never = v
      throw new Error(`runtimeClassOf: unhandled SValue kind ${(exhaustive as { kind: string }).kind}`)
    }
  }
}

/**
 * The class the data reader (`CoreDataSerializer.deserializeColl`, :166-191)
 * gives a collection for `elem`:
 *
 * - `SBoolean` (:172) and `SByte` (:174): specialised, over the primitive
 *   array.
 * - A pair item type: `PairOfCols` with plain sides over the two class tags
 *   (`fromBoxedPairs`, :205-215, via `pairCollFromArrays`, which calls
 *   `fromArray` under the erased pair sides — so each side is the plain class
 *   over that side's class tag).
 * - A tuple of another arity: the data reader goes through
 *   `Colls.fromArray(arr)(sigma.AnyType)` on the tuple arm (:139-143) and the
 *   else branch of `deserializeColl` uses `collRType(AnyType)` as the item
 *   descriptor (:179-180) when the element type is an `STuple` of another
 *   arity — array class `Coll`.
 * - Every other item type (:176-190): the plain class over an array of the
 *   item type's class tag.
 */
export function dataClass(elem: SType): CollClass {
  if (elem.tag === 'SBoolean' || elem.tag === 'SByte') {
    return { shape: 'array', specialised: true, array: arrayClassOf(elem) }
  }
  if (elem.tag === 'STuple' && elem.items.length === 2) {
    const [a, b] = elem.items as [SType, SType]
    return { shape: 'pairs', ls: dataClassSide(a), rs: dataClassSide(b) }
  }
  return { shape: 'array', specialised: false, array: arrayClassOf(dataItemType(elem)) }
}

/**
 * A side of a `PairOfCols` built by `pairCollFromArrays` (:205-215) is always
 * plain (its `fromArray` is called with the erased type, so the specialisation
 * annotation does not apply), with the side's class tag as the array class.
 * A side whose type is itself a pair is `'pairs'` again (recursive).
 */
function dataClassSide(elem: SType): CollClass {
  if (elem.tag === 'STuple' && elem.items.length === 2) {
    const [a, b] = elem.items as [SType, SType]
    return { shape: 'pairs', ls: dataClassSide(a), rs: dataClassSide(b) }
  }
  return { shape: 'array', specialised: false, array: arrayClassOf(elem) }
}

/** `v.cls`, or `dataClass(v.elem)` when absent. A value a reader or a
 *  public-API caller hands in without `cls` is read with the data reader's
 *  rule; every value built inside `packages/*\/src` has `cls` set. */
export function classOf(v: CollValue): CollClass {
  return v.cls ?? dataClass(v.elem)
}

/**
 * The item type the data reader gives a collection whose declared element
 * type is `elem` (`CoreDataSerializer.deserializeColl`,
 * `core/shared/src/main/scala/sigma/serialization/CoreDataSerializer.scala:176-182`).
 *
 * - For a tuple type of another arity than two (`STuple.items.length !== 2`):
 *   `SColl(SAny)`. The reader passes `collRType(sigma.AnyType)` as the item
 *   descriptor (`:179-180`), so a collection of non-pair tuples has `SAny` as
 *   its item element type, not the tuple type itself. The item descriptor
 *   drives `deserializeColl`'s per-item parse and the resulting value's
 *   `elem`.
 * - For every other type — a pair type (`STuple` of two items) included, a
 *   primitive, a reference, a `SColl`, an `SOption` — the element type
 *   unchanged, as the reader routes it through `Evaluation.stypeToRType`
 *   (`:176-178`, `:181-182`).
 *
 * Returned as a type object; `SAny` is `SANY_JVM`, told from ergots' own
 * `SAny` by object identity.
 */
export function dataItemType(elem: SType): SType {
  if (elem.tag === 'STuple' && elem.items.length !== 2) {
    return { tag: 'SColl', elem: SANY_JVM }
  }
  return elem
}
