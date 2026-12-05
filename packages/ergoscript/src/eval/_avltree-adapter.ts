/**
 * `@ergots/avltree` ↔ ErgoScript runtime adapter helpers — phase 2h-b, Phase E.
 *
 * 10 pure helpers that bridge `AvlTreeData` runtime values to the
 * `@ergots/avltree` package's `Operation` / `AvlTreeConfig` API. Consumed by
 * Phase F's 6 Tier-2 verification op handlers (contains, get, getMany,
 * insert, update, remove). None of these touch `EvalContext` — they're
 * stateless utilities.
 *
 * Two helper families:
 *
 *   1. Op-builders (`buildSingleLookupOp` / `buildLookupOps` /
 *      `buildInsertOps` / `buildUpdateOps` / `buildRemoveOps`) — assemble
 *      the `Operation[]` arrays that `verifyAvlBatchPartial` consumes.
 *
 *   2. Shape-extractors (`extractBytes` / `extractByteArrayList` /
 *      `extractEntries`) — narrow a runtime `SValue` (always a `Coll`,
 *      either of `Byte`, `Coll[Byte]`, or `Tuple[Coll[Byte], Coll[Byte]]`)
 *      into the `Uint8Array` / `Uint8Array[]` / `{key, value}[]` shapes that
 *      op-builders + config-projection use.
 *
 *   3. Tree-data projection (`avlTreeDataToConfig` / `withUpdatedDigest`) —
 *      project to `AvlTreeConfig` for verifier input, and immutably produce
 *      a successor `AvlTreeData` with a replaced digest on successful
 *      modification.
 *
 * Item binding and backing-array casts use `'coll-class-cast'`. The
 * evaluator places each check at the corresponding JVM binding or cast.
 *
 * Convention: leading-underscore filename follows existing project pattern
 * (`_byte-coll.ts`, `_box-synthesis.ts`, `_coll-helpers.ts`, `_numeric.ts`).
 */

import type { SValue, AvlTreeData } from '../mir/types'
import type { Operation, AvlTreeConfig } from '@ergots/avltree'
import { EvalError } from './eval-context'
import { byteColl, castArray, type CollValue } from './_coll'

// ---------------------------------------------------------------------------
// Tree-data projection helpers.
// ---------------------------------------------------------------------------

/**
 * Pure projection: `AvlTreeData` → `AvlTreeConfig`. Carries forward only
 * `keyLength` and `valueLengthOpt` — the two structural fields the verifier
 * needs to validate leaf key/value lengths. `digest`, `treeFlags`, and any
 * future field are intentionally dropped (the verifier accepts a starting
 * digest separately and does not consult flags).
 */
export function avlTreeDataToConfig(d: AvlTreeData): AvlTreeConfig {
  return {
    keyLength: d.keyLength,
    valueLengthOpt: d.valueLengthOpt,
  }
}

const digestCollections = new WeakMap<AvlTreeData, CollValue>()

/** Runtime collection supplied to `updateDigest` (CAvlTree.scala:31-34, v6.0.7). */
export function storedDigestCollection(tree: AvlTreeData): CollValue | undefined {
  return digestCollections.get(tree)
}

/** `CAvlTree.digest` returns the stored collection (CAvlTree.scala:29-34, v6.0.7). */
export function digestCollection(tree: AvlTreeData): CollValue {
  return storedDigestCollection(tree) ?? byteColl(tree.digest, true)
}

/**
 * Copy the tree with the given digest (CAvlTree.scala:31-34, v6.0.7).
 * The byte view binds lazily for verification and serialization
 * (CAvlTreeVerifier.scala:55-59, AvlTreeData.scala:73-78).
 */
export function withUpdatedDigest(
  tree: AvlTreeData,
  digest: Uint8Array | CollValue,
): AvlTreeData {
  return copyTree(tree, tree.treeFlags, digest)
}

/**
 * Copy the tree with the supplied operation bits and the same digest
 * (CAvlTree.scala:22-24, AvlTreeData.scala:21-35, v6.0.7).
 */
export function withUpdatedFlags(tree: AvlTreeData, flags: number): AvlTreeData {
  return copyTree(tree, flags & 0x07, storedDigestCollection(tree) ?? tree.digest)
}

/** Preserve the collection in `AvlTreeData.copy` (CAvlTree.scala:22-34, v6.0.7). */
function copyTree(tree: AvlTreeData, treeFlags: number, digest: Uint8Array | CollValue): AvlTreeData {
  const { keyLength, valueLengthOpt } = tree
  if (digest instanceof Uint8Array) return { digest, treeFlags, keyLength, valueLengthOpt }

  let bytes: Uint8Array | undefined
  const out: AvlTreeData = {
    get digest() { return bytes ??= extractBytes(digest) },
    treeFlags,
    keyLength,
    valueLengthOpt,
  }
  digestCollections.set(out, digest)
  return out
}

// ---------------------------------------------------------------------------
// Op-builders — Operation[] assembly.
// ---------------------------------------------------------------------------

/**
 * Build a single-key `Lookup` op (wrapped in a 1-element array, matching the
 * `Operation[]` argument shape `verifyAvlBatchPartial` expects).
 *
 * Used by `contains` and `get` — both call `verifyAvlBatchPartial` with a
 * single-element batch and then project the single result.
 */
export function buildSingleLookupOp(key: Uint8Array): Operation[] {
  return [{ tag: 'Lookup', key }]
}

/**
 * Build N `Lookup` ops from N keys. Used by `getMany`.
 */
export function buildLookupOps(keys: Uint8Array[]): Operation[] {
  return keys.map(key => ({ tag: 'Lookup', key }))
}

/**
 * Extract `Insert` ops from a `Coll[Tuple[Coll[Byte], Coll[Byte]]]` SValue.
 *
 * Used by `insert` — each tuple's first element becomes the key, second
 * becomes the value.
 *
 * @throws EvalError `'coll-class-cast'` for a collection, pair or backing
 *   array of another class (see `extractEntries`).
 */
export function buildInsertOps(entries: SValue): Operation[] {
  const pairs = extractEntries(entries)
  return pairs.map(({ key, value }) => ({ tag: 'Insert', key, value }))
}

/**
 * Same shape as `buildInsertOps` but emits `Update` ops. Used by `update`.
 */
export function buildUpdateOps(entries: SValue): Operation[] {
  const pairs = extractEntries(entries)
  return pairs.map(({ key, value }) => ({ tag: 'Update', key, value }))
}

/**
 * Same shape as `buildInsertOps` but emits `InsertOrUpdate` ops. Used by
 * `SAvlTree.insertOrUpdate` (100:16; V3-gated). Source: savltree.rs:480-489.
 *
 * `extractEntries` returns `{ key, value }[]` per the existing
 * shape-extractor signature.
 */
export function buildInsertOrUpdateOps(entries: SValue): Operation[] {
  const pairs = extractEntries(entries)
  return pairs.map(({ key, value }) => ({ tag: 'InsertOrUpdate', key, value }))
}

/**
 * Build `Remove` ops from a `Uint8Array[]` of keys. Used by `remove`.
 *
 * Note: takes already-extracted keys (not an SValue) — caller is expected
 * to have already run `extractByteArrayList` on the SValue argument. Mirrors
 * the input pattern of `buildLookupOps` for parallelism.
 */
export function buildRemoveOps(keys: Uint8Array[]): Operation[] {
  return keys.map(key => ({ tag: 'Remove', key }))
}

// ---------------------------------------------------------------------------
// Shape-extractors — SValue → primitive narrow.
// ---------------------------------------------------------------------------

/**
 * `Coll[Byte]` SValue → `Uint8Array`, by the JVM's array cast
 * (`key.toArray` / `proof.toArray` / `value.toArray` /
 * `digest.toArray` in `CErgoTreeEvaluator`'s AvlTree methods and in
 * `CAvlTreeVerifier.apply`). Each `Byte` item carries a signed i8
 * (`wire/parse-svalue.ts:96-97`); we recover the u8 wire byte via
 * `value & 0xff`.
 *
 * Backing arrays and their items carry the JVM byte class
 * (CErgoTreeEvaluator.scala:84, 101, 121, 144, 182, 216, 242,
 * CAvlTreeVerifier.scala:55-59, v6.0.7).
 */
export function extractBytes(v: SValue): Uint8Array {
  const items = castArray(bindCollItem(v), 'byte', 'AvlTree byte argument')
  const out = new Uint8Array(items.length)
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.kind !== 'Byte') {
      throw new EvalError(
        `expected Byte item at index ${i}, got '${item.kind}'`,
        'coll-class-cast'
      )
    }
    out[i] = item.value & 0xff
  }
  return out
}

/** Binds an erased `Coll` item (CErgoTreeEvaluator.scala:118, 140, 178, 209, 242, v6.0.7). */
export function bindCollItem(value: SValue): CollValue {
  if (value.kind !== 'Coll') {
    throw new EvalError(`expected AvlTree collection item, got '${value.kind}'`, 'coll-class-cast')
  }
  return value
}

/**
 * `Coll[Coll[Byte]]` SValue → `Uint8Array[]`. The outer collection is read
 * through the interface, as `keys.map { key => key.toArray }` in
 * `CErgoTreeEvaluator.getMany_eval` (`:124`) and
 * `operations(i).toArray` in `remove_eval` (`:242`); each inner `Coll[Byte]`
 * is cast through `extractBytes` (the JVM's `key.toArray`).
 *
 * Used by `getMany` (input keys) and `remove` (input keys).
 */
export function extractByteArrayList(v: SValue): Uint8Array[] {
  return bindCollItem(v).items.map(extractBytes)
}

/**
 * `Coll[Tuple[Coll[Byte], Coll[Byte]]]` SValue → `{key, value}[]`. The outer
 * collection is read through the interface, as the JVM's
 * `entries.forall { case (key, value) => ... }` reads it
 * (`CErgoTreeEvaluator.insert_eval` `:141`, `update_eval` `:174`,
 * `insertOrUpdate_eval` `:205`). Each item is pattern-matched as a `Tuple2`:
 * an item that is no pair fails the match on the JVM, mirrored here as
 * `'coll-class-cast'` (a failed cast of the item to a pair). Each
 * component's bytes are then cast as `extractBytes` does.
 *
 * Used by `buildInsertOps` / `buildUpdateOps` / `buildInsertOrUpdateOps`.
 */
/**
 * Bind the pair and its two collections before the per-operation charge
 * (CErgoTreeEvaluator.scala:140-144, 178-182, 209-216, v6.0.7).
 */
export function expectEntryPair(item: SValue, i: number): [CollValue, CollValue] {
  if (item.kind !== 'Tuple' || item.items.length !== 2) {
    throw new EvalError(
      `AvlTree entries: item at index ${i} is not a pair (got kind '${item.kind}')`,
      'coll-class-cast'
    )
  }
  return [bindCollItem(item.items[0]!), bindCollItem(item.items[1]!)]
}

export function extractEntries(v: SValue): { key: Uint8Array; value: Uint8Array }[] {
  return bindCollItem(v).items.map((item, i) => {
    const [k, val] = expectEntryPair(item, i)
    return {
      key: extractBytes(k),
      value: extractBytes(val),
    }
  })
}
