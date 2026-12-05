/**
 * ErgoTree relational operators (trees.scala:1160-1235).
 * EQ and NEQ delegate equality and cost accounting to DataValueComparer.scala:310-413.
 */
import type { BinOp, SValue, RelationOp, SType, ErgoBox, AvlTreeData, PreHeader } from '../../mir/types'
import type { Header } from '@ergots/scorex'
import { isOwnSAny, jvmTypeEquals } from '../../mir/jvm-types'
import { boxIdOf } from '../_box-id'
import { digestCollection, storedDigestCollection } from '../_avltree-adapter'
import { collEquals, type CollValue } from '../_coll'
import type { Env } from '../env'
import type { EvalContext } from '../eval-context'
import { EvalError } from '../eval-context'
import { evalExpr } from '../eval'
import { assertCheckedNode, assertCheckedValue } from '../_check-type'
import { exprTpe } from '../../mir/expr-tpe'
import {
  applyImplicitNumericUpcast,
  isNumeric,
  planPreV3ImplicitUpcast,
  staticNumericKind,
  valueToBigInt,
  bigIntToValue,
  widerKind,
  upcastCost,
} from './_numeric'
import { compareUBI } from './_ubi-binop'
import {
  equalSigmaBooleanCosted,
  sigmaBooleanStructuralEq,
  ecPointEqual,
  MATCH_TYPE_COST,
  EQ_GROUP_ELEMENT_COST,
} from './_sigma-boolean-eq'

/** Cost for ordering Relation ops. sigma-rust bin_op.rs:210. */
const RELATION_ORDERING_COST = 20

/** Fixed comparison costs from DataValueComparer.scala:27-71. */
const EQ_PRIM_COST = 3
const EQ_BIGINT_COST = 5
const EQ_TUPLE_COST = 4
const EQ_OPTION_COST = 4
const EQ_BOX_COST = 6
const EQ_AVL_TREE_COST = 6
const EQ_PREHEADER_COST = 4
const EQ_HEADER_COST = 6

/** Byte-by-byte Uint8Array equality. Pure helper. */
function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * Box equality = id equality (JVM ErgoBox.equals — Arrays.equals(id, x.id),
 * ErgoBox.scala:94-97; id = Blake2b256 over retained-or-canonical bytes).
 * BYTE basis, NOT value basis: garbage-vs-canonical identity GE register
 * encodings are UNEQUAL even though both decode to the identity point.
 * facts/ergoscript-eval.md F5 batch 4 changelog ("Equality bases").
 *
 * (Replaces the pre-F5-batch-4 field walk, which routed register GE/
 * SigmaProp compares through identity-aware ecPointEqual — value-basis
 * logic that over-equaled the garbage-identity twins once the GE
 * canonical-bytes invariant normalized them at the SValue layer.)
 */
function boxEqual(a: ErgoBox, b: ErgoBox): boolean {
  return bytesEq(boxIdOf(a), boxIdOf(b))
}

/**
 * `AvlTree` equality compares the fields of `AvlTreeData`, including its
 * runtime digest collection (DataValueComparer.scala:363-366,
 * CAvlTree.scala:9, AvlTreeData.scala:51-54, v6.0.7).
 */
function avlTreeEqual(a: AvlTreeData, b: AvlTreeData, treeVersion: number): boolean {
  const leftDigest = storedDigestCollection(a)
  const rightDigest = storedDigestCollection(b)
  if (leftDigest || rightDigest) {
    if (!avlDigestEqual(leftDigest ?? digestCollection(a), rightDigest ?? digestCollection(b), treeVersion)) return false
  } else if (!bytesEq(a.digest, b.digest)) {
    return false
  }
  if ((a.treeFlags & 0x07) !== (b.treeFlags & 0x07)) return false
  if (a.keyLength !== b.keyLength) return false
  if (a.valueLengthOpt !== b.valueLengthOpt) return false
  return true
}

/** Collection object equality (CollsOverArrays.scala:142-154, 162-176, 276-288, v6.0.7). */
function avlDigestEqual(a: CollValue, b: CollValue, treeVersion: number): boolean {
  if (a === b) return true
  return collEquals(
    a,
    b,
    (x, y) => primitiveValueEqual(x, y, treeVersion),
    sameCollectionItemType,
    treeVersion,
  )
}

/**
 * Scala boxed `==` (`BoxesRunTime.equals`), used inside `Tuple2` / `Some`
 * components of a stored digest and for plain-receiver `Coll.startsWith` /
 * `endsWith` (`CollsOverArrays.scala:44,46`). Equates `Byte`/`Short`/`Int`/
 * `Long` numerically across widths, delegates nested `Coll` to `Coll.equals`,
 * and stays kind-strict on all other reference kinds.
 */
export function scalaBoxedEqual(a: SValue, b: SValue, treeVersion: number): boolean {
  if (a === b) return true
  if (a.kind === b.kind) return primitiveValueEqual(a, b, treeVersion)
  return isBoxedIntegral(a) && isBoxedIntegral(b) && BigInt(a.value) === BigInt(b.value)
}

/**
 * AutolykosSolution equality (sigma-rust `ergo-chain-types/src/header.rs`).
 * `powOnetimePk: Uint8Array | null` (v1-only field) — null-vs-null match,
 * bytes-equal otherwise. `powDistance: bigint | null` — bigint `===`
 * compares value-equal; null cases handled identically.
 */
function autolykosSolutionEqual(
  a: Header['autolykosSolution'],
  b: Header['autolykosSolution']
): boolean {
  if (!bytesEq(a.minerPk, b.minerPk)) return false
  if ((a.powOnetimePk === null) !== (b.powOnetimePk === null)) return false
  if (a.powOnetimePk !== null && b.powOnetimePk !== null) {
    if (!bytesEq(a.powOnetimePk, b.powOnetimePk)) return false
  }
  if (!bytesEq(a.nonce, b.nonce)) return false
  if (a.powDistance !== b.powDistance) return false
  return true
}

/**
 * Structural PreHeader equality (sigma-rust `ergo-chain-types/src/preheader.rs`).
 * Basis note (F5 batch 4): the JVM verdict basis is FIELD equality too
 * (`CPreHeader` case class ==, point-equality minerPk), but a second PreHeader
 * value is adversarially unreachable (no SPreHeader DataSerializer arm, one
 * preHeader per context) — byte-field compare kept as-is, document-only.
 */
function preHeaderEqual(a: PreHeader, b: PreHeader): boolean {
  if (a.version !== b.version) return false
  if (!bytesEq(a.parentId, b.parentId)) return false
  if (a.timestamp !== b.timestamp) return false
  if (a.nBits !== b.nBits) return false
  if (a.height !== b.height) return false
  if (!bytesEq(a.minerPk, b.minerPk)) return false
  if (!bytesEq(a.votes, b.votes)) return false
  return true
}

/**
 * Structural Header equality (sigma-rust `ergo-chain-types/src/header.rs`
 * derived PartialEq across all 13 fields). `id` IS included.
 *
 * Basis note (F5 batch 4): the JVM verdict basis is ID compare —
 * `CHeader.equals` compares ids = blake2b over the CACHED INPUT bytes
 * (ErgoHeader.scala:133-140 id-over-`_bytes`; :167-180 parse caches the
 * consumed slice). The 13-field walk here (which includes `id`) is
 * verdict-equivalent — every Header value ingresses through the byte
 * parser, which derives `id` from those same bytes, so field-equal ⟺
 * id-equal — and is kept as-is.
 */
function headerEqual(a: Header, b: Header): boolean {
  if (a.version !== b.version) return false
  if (!bytesEq(a.id, b.id)) return false
  if (!bytesEq(a.parentId, b.parentId)) return false
  if (!bytesEq(a.adProofsRoot, b.adProofsRoot)) return false
  if (!bytesEq(a.stateRoot, b.stateRoot)) return false
  if (!bytesEq(a.transactionRoot, b.transactionRoot)) return false
  if (a.timestamp !== b.timestamp) return false
  if (a.nBits !== b.nBits) return false
  if (a.height !== b.height) return false
  if (!bytesEq(a.extensionRoot, b.extensionRoot)) return false
  if (!autolykosSolutionEqual(a.autolykosSolution, b.autolykosSolution)) return false
  if (!bytesEq(a.votes, b.votes)) return false
  if (!bytesEq(a.unparsedBytes, b.unparsedBytes)) return false
  return true
}

/**
 * Per-item collection equality cost parameters (base, perChunk, chunkSize),
 * mirroring sigma-rust data_value_comparer.rs:31-42 `EQ_COLL_*_PER_ITEM` tuples.
 *
 * Applied via: cost = base + ceil(n / chunkSize) * perChunk
 * (matching `Context::add_per_item_jit_cost` in ergotree-ir/src/chain/context.rs:89-99)
 */
type PerItemCost = { base: number; perChunk: number; chunkSize: number }

/** data_value_comparer.rs:31 `EQ_COLL_BYTE_PER_ITEM: (u32, u32, u32) = (15, 2, 128)` */
const EQ_COLL_BYTE_PER_ITEM: PerItemCost = { base: 15, perChunk: 2, chunkSize: 128 }
/** data_value_comparer.rs:32 `EQ_COLL_SHORT_PER_ITEM: (u32, u32, u32) = (15, 2, 96)` */
const EQ_COLL_SHORT_PER_ITEM: PerItemCost = { base: 15, perChunk: 2, chunkSize: 96 }
/** data_value_comparer.rs:33 `EQ_COLL_INT_PER_ITEM: (u32, u32, u32) = (15, 2, 64)` */
const EQ_COLL_INT_PER_ITEM: PerItemCost = { base: 15, perChunk: 2, chunkSize: 64 }
/** data_value_comparer.rs:34 `EQ_COLL_LONG_PER_ITEM: (u32, u32, u32) = (15, 2, 48)` */
const EQ_COLL_LONG_PER_ITEM: PerItemCost = { base: 15, perChunk: 2, chunkSize: 48 }
/** data_value_comparer.rs:35 `EQ_COLL_BOOLEAN_PER_ITEM: (u32, u32, u32) = (15, 2, 128)` */
const EQ_COLL_BOOLEAN_PER_ITEM: PerItemCost = { base: 15, perChunk: 2, chunkSize: 128 }
/** data_value_comparer.rs:36 `EQ_COLL_BIGINT_PER_ITEM: (u32, u32, u32) = (15, 7, 5)` */
const EQ_COLL_BIGINT_PER_ITEM: PerItemCost = { base: 15, perChunk: 7, chunkSize: 5 }
/** data_value_comparer.rs:37 `EQ_COLL_GROUP_ELEMENT_PER_ITEM: (u32, u32, u32) = (15, 5, 1)` */
const EQ_COLL_GROUP_ELEMENT_PER_ITEM: PerItemCost = { base: 15, perChunk: 5, chunkSize: 1 }
/** data_value_comparer.rs:38 `EQ_COLL_AVL_TREE_PER_ITEM: (u32, u32, u32) = (15, 5, 2)` */
const EQ_COLL_AVL_TREE_PER_ITEM: PerItemCost = { base: 15, perChunk: 5, chunkSize: 2 }
/** data_value_comparer.rs:39 `EQ_COLL_BOX_PER_ITEM: (u32, u32, u32) = (15, 5, 1)` */
const EQ_COLL_BOX_PER_ITEM: PerItemCost = { base: 15, perChunk: 5, chunkSize: 1 }
/** data_value_comparer.rs:40 `EQ_COLL_PREHEADER_PER_ITEM: (u32, u32, u32) = (15, 3, 1)` */
const EQ_COLL_PREHEADER_PER_ITEM: PerItemCost = { base: 15, perChunk: 3, chunkSize: 1 }
/** data_value_comparer.rs:41 `EQ_COLL_HEADER_PER_ITEM: (u32, u32, u32) = (15, 5, 1)` */
const EQ_COLL_HEADER_PER_ITEM: PerItemCost = { base: 15, perChunk: 5, chunkSize: 1 }
/** data_value_comparer.rs:42 `EQ_COLL_DEFAULT_PER_ITEM: (u32, u32, u32) = (10, 2, 1)` — for
 *  all other elem types (Tuple, Option, nested Coll, etc.). */
const EQ_COLL_DEFAULT_PER_ITEM: PerItemCost = { base: 10, perChunk: 2, chunkSize: 1 }

/**
 * Mirror of `add_per_item_jit_cost(base, per_chunk, chunk_size, n_items)` from
 * ergotree-ir/src/chain/context.rs.
 *
 * Formula: base + chunks(n) * perChunk, where chunks(n) mirrors Scala consensus
 * PerItemCost.chunks = (n-1)/chunkSize + 1 with signed toward-zero division
 * (sigma-rust commit f6b2dd7f). Equals ceil(n/cs) for n>=1; differs only at n=0,
 * where a chunkSize>=2 element still costs one chunk. Must stay in lockstep with
 * EvalContext.addPerItemCost (the shared primitive) — both are the same formula.
 */
function addPerItemJitCost(
  { base, perChunk, chunkSize }: PerItemCost,
  n: number,
): number {
  const chunks = Math.max(0, Math.trunc((n - 1) / chunkSize) + 1)
  return base + chunks * perChunk
}

/**
 * Select the per-item cost tuple for a Coll based on its element SType.
 * Mirrors `coll_eq_cost` in data_value_comparer.rs:140-158.
 *
 * Sigma-rust dispatches on `CollKind`:
 *  - `NativeColl(CollByte)` → EQ_COLL_BYTE_PER_ITEM
 *  - `WrappedColl { elem_tpe, .. }` → match on SType:
 *    SShort/SInt/SLong/SBoolean/SBigInt/SGroupElement/SAvlTree/SBox/
 *    SPreHeader/SHeader → specific tuples
 *    _ → EQ_COLL_DEFAULT_PER_ITEM
 *
 * In TS, Coll always carries an explicit `elem: SType`. SByte maps to the
 * NativeColl (byte-pack) path in Rust; we treat it the same as BYTE_PER_ITEM.
 *
 * Iter-20: the SAvlTree/SBox/SPreHeader/SHeader arms were originally missing
 * (fell through to DEFAULT), causing a cost-drift on `Coll[SAvlTree]` equality
 * at mainnet h=972,275. SUnsignedBigInt (v6, P2c) maps to EQ_COA_BigInt (same
 * constant as SBigInt), handled by the explicit arm below.
 */
function collEqPerItemCost(elem: SType): PerItemCost {
  switch (elem.tag) {
    case 'SByte':         return EQ_COLL_BYTE_PER_ITEM
    case 'SShort':        return EQ_COLL_SHORT_PER_ITEM
    case 'SInt':          return EQ_COLL_INT_PER_ITEM
    case 'SLong':         return EQ_COLL_LONG_PER_ITEM
    case 'SBoolean':      return EQ_COLL_BOOLEAN_PER_ITEM
    case 'SBigInt':       return EQ_COLL_BIGINT_PER_ITEM
    case 'SUnsignedBigInt': return EQ_COLL_BIGINT_PER_ITEM // mirror BigInt (EQ_COA_BigInt)
    case 'SGroupElement': return EQ_COLL_GROUP_ELEMENT_PER_ITEM
    case 'SAvlTree':      return EQ_COLL_AVL_TREE_PER_ITEM
    case 'SBox':          return EQ_COLL_BOX_PER_ITEM
    case 'SPreHeader':    return EQ_COLL_PREHEADER_PER_ITEM
    case 'SHeader':       return EQ_COLL_HEADER_PER_ITEM
    default:              return EQ_COLL_DEFAULT_PER_ITEM
  }
}

/**
 * Whether a Coll element type is a COA (CollOverArray) leaf — the types JVM
 * `equalColls_Dispatch` (DataValueComparer.scala:201-238) bulk-compares via
 * `equalCOA_Prim` (NO recursion). Everything else (Coll/Tuple/Option/SigmaProp —
 * the `collEqPerItemCost` default arm) falls to JVM's generic `equalColls`, which
 * RECURSES `equalDataValues` per element, charging the nested MatchType + per-item.
 * The COA set is exactly the explicit (non-default) arms of `collEqPerItemCost`.
 */
function isCoaCollElem(elem: SType): boolean {
  switch (elem.tag) {
    case 'SByte': case 'SShort': case 'SInt': case 'SLong': case 'SBoolean':
    case 'SBigInt': case 'SUnsignedBigInt': case 'SGroupElement': case 'SAvlTree': case 'SBox':
    case 'SPreHeader': case 'SHeader':
      return true
    default:
      return false
  }
}

type BoxedIntegral = Extract<SValue, { kind: 'Byte' | 'Short' | 'Int' | 'Long' }>

/** JVM numeric boxes in the primitive arm of DataValueComparer.scala:313-316. */
function isBoxedIntegral(value: SValue): value is BoxedIntegral {
  return value.kind === 'Byte' || value.kind === 'Short' ||
    value.kind === 'Int' || value.kind === 'Long'
}

/**
 * The collection's runtime item descriptor, compared structurally as in
 * DataValueComparer.scala:323 and CollsOverArrays.scala:143-145,277-279.
 * Evaluation.scala:18-54 maps the represented item types to their RTypes.
 */
function sameCollectionItemType(a: CollValue, b: CollValue): boolean {
  return jvmTypeEquals(a.elem, b.elem) !== false
}

function sameCollectionItems(a: CollValue, b: CollValue): boolean {
  return a.items.length === b.items.length && sameCollectionItemType(a, b)
}

/**
 * JVM `DataValueComparer.equalDataValues` (DataValueComparer.scala:310-413).
 * The left value selects the charge. Collections pay their sequence cost
 * after the walk, for the number of items compared (CErgoTreeEvaluator.scala:399-421).
 */
export function sValueEquals(a: SValue, b: SValue, ctx: EvalContext): boolean {
  switch (a.kind) {
    case 'Boolean':
    case 'Byte':
    case 'Short':
    case 'Int':
    case 'Long':
      ctx.addCost(EQ_PRIM_COST)
      return scalaBoxedEqual(a, b, ctx.treeVersion ?? 0)
    case 'BigInt':
    case 'UnsignedBigInt':
      ctx.addCost(EQ_BIGINT_COST)
      return primitiveValueEqual(a, b, ctx.treeVersion ?? 0)
    case 'GroupElement':
      ctx.addCost(EQ_GROUP_ELEMENT_COST)
      return primitiveValueEqual(a, b, ctx.treeVersion ?? 0)
    case 'Box':
      ctx.addCost(EQ_BOX_COST)
      return primitiveValueEqual(a, b, ctx.treeVersion ?? 0)
    case 'AvlTree':
      ctx.addCost(EQ_AVL_TREE_COST)
      return b.kind === 'AvlTree' && avlTreeEqual(a.value, b.value, ctx.treeVersion ?? 0)
    case 'PreHeader':
      ctx.addCost(EQ_PREHEADER_COST)
      return primitiveValueEqual(a, b, ctx.treeVersion ?? 0)
    case 'Header':
      ctx.addCost(EQ_HEADER_COST)
      return primitiveValueEqual(a, b, ctx.treeVersion ?? 0)
    case 'Tuple':
      ctx.addCost(EQ_TUPLE_COST)
      if (b.kind !== 'Tuple' || a.items.length !== b.items.length) return false
      return a.items.every((item, i) => sValueEquals(item, b.items[i]!, ctx))
    case 'Option':
      ctx.addCost(EQ_OPTION_COST)
      if (b.kind !== 'Option') return false
      if (a.value === null || b.value === null) return a.value === b.value
      return sValueEquals(a.value, b.value, ctx)
    case 'Coll': {
      ctx.addCost(MATCH_TYPE_COST)
      if (b.kind !== 'Coll' || !sameCollectionItems(a, b)) return false
      // When the left operand's elem is ergots' own unresolved SAny and the
      // right operand's elem is concrete, pick cost kind and dispatch mode from
      // the concrete side so empty-collection and COA costs match the JVM's
      // static-range tItem regardless of operand order (DataValueComparer.scala:201-237).
      const costElem = isOwnSAny(a.elem) && !isOwnSAny(b.elem) ? b.elem : a.elem
      const bulkCompare = isCoaCollElem(costElem)
      const tv = ctx.treeVersion ?? 0
      let equal = true
      let compared = 0
      while (compared < a.items.length && equal) {
        const leftItem = a.items[compared]!
        const rightItem = b.items[compared]!
        equal = bulkCompare
          ? primitiveValueEqual(leftItem, rightItem, tv)
          : sValueEquals(leftItem, rightItem, ctx)
        compared++
      }
      ctx.addCost(addPerItemJitCost(collEqPerItemCost(costElem), compared))
      return equal
    }
    case 'SigmaProp':
      ctx.addCost(MATCH_TYPE_COST)
      return b.kind === 'SigmaProp' && equalSigmaBooleanCosted(a.value, b.value, ctx)
    case 'String':
      ctx.addCost(MATCH_TYPE_COST)
      if (b.kind !== 'String' || a.value.length !== b.value.length) return false
      ctx.addCost(addPerItemJitCost(EQ_COLL_SHORT_PER_ITEM, a.value.length))
      return a.value === b.value
    case 'Unit':
      return b.kind === 'Unit'
    case 'Lambda':
    case 'Context':
    case 'Global':
      throw new EvalError(
        `DataValueComparer: cannot compare ${a.kind} and ${b.kind}`,
        'bin-op-kind-mismatch',
      )
  }
}

/**
 * Uncosted Scala `==` for storage-rent register equality (`ErgoInterpreter.scala:47-51`),
 * using tree v3 collection-equality rules (verdict-identical for registers read from bytes,
 * which never hold stored non-byte digests).
 */
export function sValueStructuralEq(a: SValue, b: SValue): boolean {
  return scalaBoxedEqual(a, b, 3)
}

/**
 * Same-kind value equality for bulk elements (DataValueComparer.scala:159-176,201-238)
 * and Java `Objects.deepEquals` inside `Coll.equals` (CollsOverArrays.scala:142-154,
 * :162-176, :276-288). `Coll` dispatches by collection shape (`array` vs `array`
 * pairwise with `primitiveValueEqual`, `pairs` vs `pairs` side by side, `pairs` vs
 * `array` at tree v3+ via `Tuple2[]` component-wise `primitiveValueEqual` and `false`
 * below v3). `Tuple2` and `Some` compare components using Scala `==`
 * (`scalaBoxedEqual`), and `Lambda` compares by object identity (`a === b`).
 */
export function primitiveValueEqual(a: SValue, b: SValue, treeVersion: number): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'Boolean': return a.value === (b as typeof a).value
    case 'Byte': return a.value === (b as typeof a).value
    case 'Short': return a.value === (b as typeof a).value
    case 'Int': return a.value === (b as typeof a).value
    case 'Long': return a.value === (b as typeof a).value
    case 'BigInt': return a.value === (b as typeof a).value
    case 'UnsignedBigInt': return a.value === (b as typeof a).value
    case 'String': return a.value === (b as typeof a).value
    case 'GroupElement': return ecPointEqual(a.value, (b as typeof a).value)
    case 'SigmaProp': return sigmaBooleanStructuralEq(a.value, (b as typeof a).value)
    case 'Box': return boxEqual(a.value, (b as typeof a).value)
    case 'AvlTree': return avlTreeEqual(a.value, (b as typeof a).value, treeVersion)
    case 'PreHeader': return preHeaderEqual(a.value, (b as typeof a).value)
    case 'Header': return headerEqual(a.value, (b as typeof a).value)
    case 'Coll': {
      const other = b as typeof a
      return collEquals(
        a,
        other,
        (x, y) => primitiveValueEqual(x, y, treeVersion),
        sameCollectionItemType,
        treeVersion,
      )
    }
    case 'Tuple': {
      const other = b as typeof a
      return a.items.length === other.items.length &&
        a.items.every((item, i) => scalaBoxedEqual(item, other.items[i]!, treeVersion))
    }
    case 'Option': {
      const right = (b as typeof a).value
      if (a.value === null || right === null) return a.value === right
      return scalaBoxedEqual(a.value, right, treeVersion)
    }
    case 'Unit':
    case 'Context':
    case 'Global':
      return true
    case 'Lambda':
      return false
  }
}

/** ErgoTree ordering, EQ and NEQ (trees.scala:1160-1235). */
export function evalRelationOp(e: BinOp, env: Env, ctx: EvalContext): SValue {
  if (e.op.kind !== 'Relation') throw new Error('evalRelationOp: wrong kind')
  const op: RelationOp = e.op.op

  const tv = ctx.treeVersion ?? 0
  const upcastPlan = planPreV3ImplicitUpcast(e, tv)

  if (op === 'Eq' || op === 'NEq') {
    // EQ.eval / NEQ.eval (trees.scala:1206-1210, 1226-1230): each operand is evaluated, then
    // Value.checkType reads its declared type and the value's class, the left one's before the
    // right one is evaluated. When pre-v3 DeserializationSigmaBuilder.applyUpcast wrapped the
    // narrower static numeric operand in an Upcast node (`SigmaBuilder.scala:674-693,757-763`),
    // apply that Upcast (always charging its cost and rejecting narrowing runtime kinds) and
    // run checkType against the Upcast node's wider static type.
    let left = evalExpr(e.left, env, ctx)
    if (upcastPlan.kind === 'upcast-left') {
      left = applyImplicitNumericUpcast(left, upcastPlan.target, ctx)
      assertCheckedValue(upcastPlan.targetType, left, tv)
    } else {
      assertCheckedNode(e.left, left, ctx)
    }
    let right = evalExpr(e.right, env, ctx)
    if (upcastPlan.kind === 'upcast-right') {
      right = applyImplicitNumericUpcast(right, upcastPlan.target, ctx)
      assertCheckedValue(upcastPlan.targetType, right, tv)
    } else {
      assertCheckedNode(e.right, right, ctx)
    }
    if (
      upcastPlan.kind === 'own-sany-fallback' &&
      isNumeric(left.kind) &&
      isNumeric(right.kind) &&
      left.kind !== right.kind
    ) {
      const wider = widerKind(left.kind, right.kind)
      ctx.addCost(upcastCost(wider))
      left = bigIntToValue(wider, valueToBigInt(left))
      right = bigIntToValue(wider, valueToBigInt(right))
    }
    const eq = sValueEquals(left, right, ctx)
    return { kind: 'Boolean', value: op === 'Eq' ? eq : !eq }
  }

  // Step 1: eval left operand first (applying pre-v3 implicit Upcast when wrapped).
  let left = evalExpr(e.left, env, ctx)
  if (upcastPlan.kind === 'upcast-left') {
    left = applyImplicitNumericUpcast(left, upcastPlan.target, ctx)
  }

  const expectedLeft =
    upcastPlan.kind === 'upcast-left' || upcastPlan.kind === 'upcast-right'
      ? upcastPlan.target
      : staticNumericKind(exprTpe(e.left, tv))

  // UBI ordering — routed locally, before the isNumeric guard (P2b Critical 1).
  // Both operands must be UBI; ordering cost is the flat 20 (spec §3).
  if (left.kind === 'UnsignedBigInt') {
    ctx.addCost(RELATION_ORDERING_COST)
    const right = evalExpr(e.right, env, ctx)
    if (
      right.kind !== 'UnsignedBigInt' ||
      (expectedLeft !== null && expectedLeft !== 'UnsignedBigInt')
    ) {
      throw new EvalError(
        `BinOp.Relation.${op}: UnsignedBigInt operand requires an UnsignedBigInt other operand, got '${right.kind}'`,
        'bin-op-kind-mismatch',
      )
    }
    return { kind: 'Boolean', value: compareUBI(op, left.value, right.value) }
  }

  if (!isNumeric(left.kind)) {
    throw new EvalError(
      `BinOp.Relation.${op}: non-numeric left operand kind ${left.kind}`,
      'bin-op-not-numeric'
    )
  }

  // Step 2: charge envelope cost AFTER left-eval.
  ctx.addCost(RELATION_ORDERING_COST)

  // Step 3: eval right operand (applying pre-v3 implicit Upcast when wrapped).
  let right = evalExpr(e.right, env, ctx)
  if (upcastPlan.kind === 'upcast-right') {
    right = applyImplicitNumericUpcast(right, upcastPlan.target, ctx)
  }
  if (!isNumeric(right.kind)) {
    throw new EvalError(
      `BinOp.Relation.${op}: non-numeric right operand kind ${right.kind}`,
      'bin-op-not-numeric'
    )
  }
  // JVM LT/LE/GT/GE (`trees.scala:1117-1180`, `SigmaBuilder.scala:696-704`) unbox
  // both operands to the effective static type (wider type after pre-v3 applyUpcast,
  // or `left.tpe` when no Upcast was inserted). Only ergots' own uncatalogued SAny
  // stand-in below v3 falls back to runtime-kind coercion.
  if (upcastPlan.kind === 'own-sany-fallback') {
    if (left.kind !== right.kind) {
      ctx.addCost(upcastCost(widerKind(left.kind, right.kind)))
    }
  } else if (expectedLeft !== null) {
    if (left.kind !== expectedLeft || right.kind !== expectedLeft) {
      throw new EvalError(
        `BinOp.Relation.${op}: runtime kinds (${left.kind}, ${right.kind}) do not match static type ${expectedLeft}`,
        'bin-op-kind-mismatch'
      )
    }
  } else if (left.kind !== right.kind) {
    throw new EvalError(
      `BinOp.Relation.${op}: kind mismatch ${left.kind} vs ${right.kind}`,
      'bin-op-kind-mismatch'
    )
  }

  const a = valueToBigInt(left)
  const b = valueToBigInt(right)

  // op is narrowed to 'Lt' | 'Le' | 'Gt' | 'Ge' here (Eq/NEq already handled above).
  // The _exhaust default provides compile-time exhaustiveness over the full RelationOp union
  // in case future variants are added.
  let result: boolean
  switch (op) {
    case 'Lt': result = a < b;  break
    case 'Le': result = a <= b; break
    case 'Gt': result = a > b;  break
    case 'Ge': result = a >= b; break
    default: {
      const _exhaust: never = op
      throw new Error(`evalRelationOp ordering: unreachable op ${JSON.stringify(_exhaust)}`)
    }
  }
  return { kind: 'Boolean', value: result }
}
