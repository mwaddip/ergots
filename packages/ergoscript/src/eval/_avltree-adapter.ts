/**
 * `@ergots/avltree` <-> ErgoScript runtime adapter helpers.
 *
 * Stateless utilities that bridge `AvlTreeData` runtime values to `@ergots/avltree`'s
 * `Operation` / `AvlTreeConfig` API for the Tier-2 verification handlers:
 *   1. Tree-data projection (`avlTreeDataToConfig`, `storedDigestCollection`,
 *      `digestCollection`, `withUpdatedDigest`, `withUpdatedFlags`).
 *   2. Single-key lookup builder (`buildSingleLookupOp`).
 *   3. Shape extractors (`extractBytes`, `bindCollItem`, `expectEntryPair`).
 *
 * Item binding and backing-array casts use `'coll-class-cast'`. The
 * evaluator places each check at the corresponding JVM binding or cast.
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
