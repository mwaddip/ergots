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
 * An outer kind check (the value is not a `Coll`) throws
 * `'method-call-type-mismatch'` in `extractBytes` and
 * `'method-not-implemented'` in `extractByteArrayList` / `extractEntries`;
 * an array of another class (the JVM's `toArray` cast on the key, value,
 * proof or digest) routes through `castArray` and surfaces as
 * `'coll-class-cast'`; an entries item that is no pair takes the JVM's
 * failed `Tuple2` pattern-match cast as `'coll-class-cast'`. Wire-format
 * invariants make the shape checks unreachable for parser-produced trees;
 * the guards exist for hand-crafted MIR / `ConstantPlaceholder` injection.
 *
 * Convention: leading-underscore filename follows existing project pattern
 * (`_byte-coll.ts`, `_box-synthesis.ts`, `_coll-helpers.ts`, `_numeric.ts`).
 */

import type { SValue, AvlTreeData } from '../mir/types'
import type { Operation, AvlTreeConfig } from '@ergots/avltree'
import { EvalError } from './eval-context'
import { castArray } from './_coll'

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

/**
 * Per-AvlTreeData digest Coll specialisation flag (ES-15).
 *
 * JVM `CAvlTree.updateDigest(newDigest)` stores the passed `Coll[Byte]` directly
 * and `CAvlTree.digest` returns it (`CAvlTree.scala:29-34`). Wire-parsed trees
 * and Tier-2 modification results (`Colls.fromArray(d)`) carry a specialised
 * `Coll[Byte]` (`true`, the default when absent from this WeakMap); passing a
 * plain `Coll[Byte]` to `updateDigest` records `false`, which `updateOperations`
 * also propagates (`treeData.copy(treeFlags = ...)`).
 *
 * Stored in a WeakMap rather than an enumerable field on `AvlTreeData` so
 * structural equality checks against plain `AvlTreeData` objects remain intact.
 */
const digestSpecialisedMap = new WeakMap<AvlTreeData, boolean>()

/** Whether `tree.digest` is backed by a specialised `Coll[Byte]` (default `true`). */
export function isDigestSpecialised(tree: AvlTreeData): boolean {
  return digestSpecialisedMap.get(tree) ?? true
}

/**
 * Immutable: produce a new `AvlTreeData` with the digest replaced;
 * `treeFlags`, `keyLength`, `valueLengthOpt` carry forward unchanged.
 *
 * `digestSpecialised` defaults to `true` (JVM `Colls.fromArray(d)` for Tier-2
 * ops); `SAvlTree.updateDigest` passes the input `Coll[Byte]`'s actual
 * specialisation flag so a plain `Coll[Byte]` round-trips as plain through
 * `.digest`.
 */
export function withUpdatedDigest(
  tree: AvlTreeData,
  newDigest: Uint8Array,
  digestSpecialised = true
): AvlTreeData {
  const out: AvlTreeData = {
    digest: newDigest,
    treeFlags: tree.treeFlags,
    keyLength: tree.keyLength,
    valueLengthOpt: tree.valueLengthOpt,
  }
  if (!digestSpecialised) {
    digestSpecialisedMap.set(out, false)
  }
  return out
}

/**
 * Immutable: produce a new `AvlTreeData` with `treeFlags` replaced; `digest`
 * (including its specialisation flag), `keyLength`, `valueLengthOpt` carry
 * forward unchanged.
 *
 * Used by `SAvlTree.updateOperations` (100:8). JVM `AvlTreeFlags(newOperations)`
 * (`AvlTreeData.scala:21-35`) extracts only bits 0..2 (`insert`, `update`,
 * `remove`), so high bits 3..7 are cleared (`flags & 0x07`).
 */
export function withUpdatedFlags(tree: AvlTreeData, flags: number): AvlTreeData {
  const out: AvlTreeData = {
    digest: tree.digest,
    treeFlags: flags & 0x07,
    keyLength: tree.keyLength,
    valueLengthOpt: tree.valueLengthOpt,
  }
  if (!isDigestSpecialised(tree)) {
    digestSpecialisedMap.set(out, false)
  }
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
 * @throws EvalError `'method-not-implemented'` on a non-Coll input,
 *   `'coll-class-cast'` on an item that is no pair or whose component's
 *   array is of another class (see `extractEntries`).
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
 * Used by Tier-2 handlers for top-level digest/proof arguments (`100:15` etc.)
 * and nested key/value items (`100:11–14`, `100:16`). A non-`Coll` input raises
 * `'method-call-type-mismatch'`. A `Coll` whose array is of another class —
 * `Object[]` from a tuple's `Coll[Any]`, for one — routes through the module's
 * `castArray` (`coll/ops.ts`) to `'coll-class-cast'`, the JVM's
 * `ClassCastException` on the array cast.
 */
export function extractBytes(v: SValue): Uint8Array {
  if (v.kind !== 'Coll') {
    throw new EvalError(
      `expected Coll[Byte] SValue, got '${v.kind}'`,
      'method-call-type-mismatch'
    )
  }
  const items = castArray(v, 'byte', 'AvlTree byte argument')
  const out = new Uint8Array(items.length)
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.kind !== 'Byte') {
      // Defensive: an array of class `'byte'` holds `Byte` items. Fall back
      // to the taxonomy's shape code for a mislabelled value.
      throw new EvalError(
        `expected Byte item at index ${i}, got '${item.kind}'`,
        'method-not-implemented'
      )
    }
    out[i] = item.value & 0xff
  }
  return out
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
  if (v.kind !== 'Coll') {
    throw new EvalError(
      `expected Coll[Coll[Byte]] SValue, got '${v.kind}'`,
      'method-not-implemented'
    )
  }
  // The outer read walks `v.items` through the Coll interface; each inner
  // item goes through the byte-array cast.
  return v.items.map(item => extractBytes(item))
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
 * Extract the `(key, value)` pair bytes from a single entries item.
 * Mirrors one iteration of JVM `entries.forall { case (key, value) => ... }`:
 * pair check precedes byte-array casts so callers can charge per-op cost
 * between the tuple match and `key.toArray` / `value.toArray` and short-circuit
 * on failure without touching subsequent entries.
 */
export function expectEntryPair(item: SValue, i: number): [SValue, SValue] {
  if (item.kind !== 'Tuple' || item.items.length !== 2) {
    // The JVM's `case (k, v) =>` pattern match on an item that is no
    // `Tuple2` fails the cast; mirror that as the array-cast code.
    throw new EvalError(
      `AvlTree entries: item at index ${i} is not a pair (got kind '${item.kind}')`,
      'coll-class-cast'
    )
  }
  return [item.items[0]!, item.items[1]!]
}

export function extractEntries(v: SValue): { key: Uint8Array; value: Uint8Array }[] {
  if (v.kind !== 'Coll') {
    throw new EvalError(
      `expected Coll[Tuple[Coll[Byte], Coll[Byte]]] SValue, got '${v.kind}'`,
      'method-not-implemented'
    )
  }
  return v.items.map((item, i) => {
    const [k, val] = expectEntryPair(item, i)
    return {
      key: extractBytes(k),
      value: extractBytes(val),
    }
  })
}
