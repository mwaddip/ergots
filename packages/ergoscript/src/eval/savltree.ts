/**
 * `SAvlTree.*` method-call handlers — phase 2h-b Tier 1 (pure accessors) +
 * Tier 2 (verification ops, JVM-canonical cost model from F4).
 *
 * ## Tier 1 — pure accessors (updateOperations 45; updateDigest 40; all others 15)
 *
 * Handlers: digest / enabledOperations / keyLength / valueLengthOpt /
 * isInsertAllowed / isUpdateAllowed / isRemoveAllowed / updateOperations /
 * updateDigest. Each projects a field of `AvlTreeData` and never reaches into
 * `@ergots/avltree`. All follow Pattern A: `ctx.addCost(N)` BEFORE shape check,
 * mirroring sigma-rust's `add_jit_cost` at the top of every Tier-1 `EvalFn`.
 *
 * ## Tier 2 — lookup family (contains / get / getMany, F4)
 *
 * JVM cost model (CErgoTreeEvaluator.scala:67-130, methods.scala:1498-1516):
 *   1. CreateAvlVerifier_Info — PerItem(110, 20, 64) on `proof.length`, charged
 *      BEFORE construction. Outcome-independent (charged even on construct failure).
 *   2. LookupAvlTree_Info — PerItem(40, 10, 1) × chargedOps on RAW `digest[32]`
 *      tree height (no max-1 floor); `contains`/`get` always charge ×1;
 *      `getMany` charges ×chargedOps (see the chargedOps helper below).
 *
 * Failure model (JVM-canonical, F4) — construct failure is NOT a distinct
 * observable: scorex BatchAVLVerifier swallows reconstruction errors (topNode =
 * None); every subsequent op returns Failure, which joins the per-op-failure
 * routing:
 *   - `contains` — construct-fail and per-op-fail BOTH → false (NEVER throws).
 *   - `get` — construct-fail and per-op-fail BOTH → throw 'avl-tree-proof-failed'.
 *   - `getMany` — construct-fail + ops.length > 0 → throw same code;
 *                 construct-fail + ops.length == 0 → empty Coll (keys.map over
 *                 empty coll runs zero lookups — no Failure surfaces).
 *
 * ## Tier 2 — modify family (insert / update / remove / insertOrUpdate)
 *
 * JVM cost model (CErgoTreeEvaluator.scala:132-254, F4):
 *   insert/update/remove/insertOrUpdate: isXxxAllowed Fixed(15) [insertOrUpdate:
 *   isUpdateAllowed(15) + isInsertAllowed(15)] + createVerifier PerItem(110,20,64)
 *   + per-op PerItemCost × max(treeHeight,1) + updateDigest Fixed(40) on success.
 *   insert: InsertIntoAvlTree(40,10,1) × chargedOps; update: UpdateAvlTree(120,20,1) × chargedOps;
 *   remove: RemoveAvlTree(100,15,1) × ALL ops (cfor, no break) + digest Fixed(15) unconditional;
 *   insertOrUpdate (V3-gated): shares update's UpdateAvlTree(120,20,1) descriptor × chargedOps.
 *   Failure model — insert(V<3):throw/(V3+):None; update:None; remove:None (never throws);
 *   insertOrUpdate:None (V<3 rejected at dispatcher). ALL DONE (F4 Tasks 3-6).
 *
 * ## Op-shape + construct-shape routing (F4 Task 7.5 — RESOLVED)
 *
 * Shape-mismatch inputs no longer surface as foreign `AvlVerifyError` throws.
 * Verified against scrypto 3.0.0 bytecode + ergo_avltree_rust (see the
 * routing helpers' block comment): scorex checks key shape (wrong length,
 * ±infinity keys) per-op at the head of returnResultOfOneOperation, and value
 * length (fixed-value trees, insert-family) at the modifyHelper write
 * branches — each violation is a Failure AT THAT OP'S INDEX, joining the
 * per-op-failure routing above (contains→false, get/getMany→throw, insert
 * V<3→throw/V3+→None, update/insertOrUpdate→None, remove→None with ALL ops
 * charged). Handlers pre-scan ops with the same predicates
 * (`firstShapeBadOpIndex`) and replay only the prefix before the first
 * violation (`verifyWithShapeRouting`); ops before it genuinely replay
 * against the proof. Construct-shape violations (keyLength ≤ 0, fixed
 * valueLength < 0, digest ≠ 33 bytes — scorex reconstruction requires) route
 * as construct-fail with treeHeight 0 (`constructShapeBad`; the requires fire
 * before rootNodeHeight is assigned).
 *
 * Source: ergotree-interpreter/src/eval/savltree.rs:29-75 (Tier 1),
 *         ergotree-interpreter/src/eval/savltree.rs:104-381,383-439
 *         (Tier 2; see per-handler comments for line ranges).
 *         CErgoTreeEvaluator.scala:67-254, methods.scala:1498-1516,
 *         docs/specs/2026-06-07-ergoscript-f4-avltree-tier2-cost-design.md.
 *
 * Defensive-throw `'avl-tree-obj-not-avl-tree'` on non-AvlTree receiver.
 * Wire-format invariants (PropertyCall construction; SAvlTree-typed Const)
 * make this unreachable for parser-produced trees — guard against
 * hand-crafted MIR or future `ConstantPlaceholder` injection.
 *
 * facts/ergoscript-eval.md: Method-handler registry rows 9-21 + 40-42
 * (updateOperations / updateDigest / insertOrUpdate).
 */

import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import type { AvlTreeData, SType, SValue } from '../mir/types'
import { byteColl, classOf, fromArray, type CollValue } from './_coll'
import { BatchAVLVerifier } from '@ergots/avltree'
import type { AvlTreeConfig, Operation, VerifyAvlBatchPartialResult } from '@ergots/avltree'
import {
  avlTreeDataToConfig,
  buildSingleLookupOp,
  expectEntryPair,
  extractBytes,
  isDigestSpecialised,
  withUpdatedDigest,
  withUpdatedFlags,
} from './_avltree-adapter'

/** Cost charged Pattern A by every SAvlTree accessor; source: savltree.rs:29..75. */
const ACCESSOR_COST = 15

/** Module-level `Option[Int]` element type, reused by `valueLengthOpt`. */
const SINT_TYPE: SType = { tag: 'SInt' }

/**
 * Common Pattern A entry — narrow `SValue` to AvlTree. All Tier-1 accessors
 * call this, so any future receiver-shape divergence (e.g. wrapping AvlTreeData
 * in a synthetic context) needs to be edited in one place.
 *
 * Mirrors `obj.try_extract_into::<AvlTreeData>()` in sigma-rust — that call
 * is infallible for parser-produced trees because the Const arm yields the
 * exact `Value::AvlTree(...)` variant the eval function expects.
 */
function expectAvlTree(
  handlerName: string,
  obj: SValue
): asserts obj is { kind: 'AvlTree'; value: AvlTreeData } {
  if (obj.kind !== 'AvlTree') {
    throw new EvalError(
      `${handlerName} expects an AvlTree obj; got '${obj.kind}'`,
      'avl-tree-obj-not-avl-tree'
    )
  }
}

/**
 * `SAvlTree.digest` (100:1) — root hash + tree-height byte (33 bytes total).
 * Source: savltree.rs:28-34.
 *
 * JVM `CAvlTree.digest`
 * (`core/shared/src/main/scala/sigma/data/CAvlTree.scala:29`) is
 * `override def digest: Coll[Byte] = treeData.digest` — a pass-through to
 * the `AvlTreeData.digest: Coll[Byte]` field
 * (`core/shared/src/main/scala/sigma/data/AvlTreeData.scala:51`). The
 * underlying `Coll` is built by the chain when the tree is read, through
 * `Colls.fromArray` on an `Array[Byte]`, the specialised `fromArray` branch
 * (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`,
 * and e.g. `AvlTreeData.dummy` at `:60-63` which calls
 * `Colls.fromArray(Array.fill(DigestSize)(0: Byte))`). A local 6.0.7 probe
 * (`patch(0, <empty Coll[Boolean]>, 0)` on `AvlTree.digest`) refuses with a
 * `ClassCastException`, the signature of a specialised receiver.
 */
export function evalSAvlTreeDigest(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.digest', obj)
  return byteColl(obj.value.digest, isDigestSpecialised(obj.value))
}

/**
 * `SAvlTree.enabledOperations` (100:2) — `treeFlags` as signed Byte.
 * Source: JVM `CAvlTree.enabledOperations` (`CAvlTree.scala:14`) →
 * `AvlTreeFlags.serializeFlags` (`AvlTreeData.scala:28-35`): only bits 0..2
 * (`insert`, `update`, `remove`) exist on `AvlTreeFlags`, so high bits 3..7
 * are masked off (`& 0x07`).
 */
export function evalSAvlTreeEnabledOperations(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.enabledOperations', obj)
  return { kind: 'Byte', value: obj.value.treeFlags & 0x07 }
}

/**
 * `SAvlTree.keyLength` (100:3) — common key length as Int.
 * Source: savltree.rs:42-46.
 *
 * Rust: `Value::Int(avl_tree_data.key_length as i32)`. Stored as u32 in
 * sigma-rust; in TS as a non-negative `number` (VLQ-decoded at parse time).
 * Values > i32::MAX cannot appear from a parser-produced tree.
 */
export function evalSAvlTreeKeyLength(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.keyLength', obj)
  // JVM AvlTreeData.scala:84-88: keyLength is parsed via `getUInt().toInt` —
  // wire values in [2^31, 2^32) wrap NEGATIVE and the accessor surfaces the
  // negative Int (deserialize-only asymmetry: the JVM serializer requires
  // unsigned range so only parse wraps). `| 0` = the JS i32 reinterpretation,
  // consistent with constructShapeBad's `(data.keyLength | 0) <= 0` predicate.
  // Blessed vectors: keyLength_wrapped_negative#0 (0x80000001 → −2147483647),
  //                  negative_keylength_tree#4 (0x80000000 → −2147483648).
  return { kind: 'Int', value: obj.value.keyLength | 0 }
}

/**
 * `SAvlTree.valueLengthOpt` (100:4) — `Option[Int]` of common value length.
 * Source: savltree.rs:48-57.
 *
 * Rust: maps `Option<Box<u32>>` to `Option<Box<Value::Int>>`. In TS,
 * `valueLengthOpt === null` → None; otherwise wrap as `Some(Int)`.
 *
 * JVM AvlTreeData.scala:85: valueLengthOpt parsed via `getUInt().toInt` —
 * same deserialize-only asymmetry as keyLength (see above). The Some payload
 * receives the same `| 0` i32 reinterpretation. Source-backed by the same JVM
 * parse line; vector-unblessed (queued for future SANTA bless).
 */
export function evalSAvlTreeValueLengthOpt(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.valueLengthOpt', obj)
  const v = obj.value.valueLengthOpt
  return {
    kind: 'Option',
    elem: SINT_TYPE,
    value: v === null ? null : { kind: 'Int', value: v | 0 },
  }
}

/**
 * `SAvlTree.isInsertAllowed` (100:5) — bit 0 (0x01) of `treeFlags`.
 * Source: savltree.rs:59-63; bit definition in avl_tree_data.rs:16-25.
 */
export function evalSAvlTreeIsInsertAllowed(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.isInsertAllowed', obj)
  return { kind: 'Boolean', value: (obj.value.treeFlags & 0x01) !== 0 }
}

/**
 * `SAvlTree.isUpdateAllowed` (100:6) — bit 1 (0x02) of `treeFlags`.
 * Source: savltree.rs:65-69.
 */
export function evalSAvlTreeIsUpdateAllowed(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.isUpdateAllowed', obj)
  return { kind: 'Boolean', value: (obj.value.treeFlags & 0x02) !== 0 }
}

/**
 * `SAvlTree.isRemoveAllowed` (100:7) — bit 2 (0x04) of `treeFlags`.
 * Source: savltree.rs:71-75.
 */
export function evalSAvlTreeIsRemoveAllowed(
  obj: SValue,
  _args: SValue[],
  ctx: EvalContext
): SValue {
  ctx.addCost(ACCESSOR_COST)
  expectAvlTree('SAvlTree.isRemoveAllowed', obj)
  return { kind: 'Boolean', value: (obj.value.treeFlags & 0x04) !== 0 }
}

// ===========================================================================
// Tier 2 — verification ops. Each handler delegates to @ergots/avltree.
// ===========================================================================

/** AvlTreeFlags bit positions per `avl_tree_data.rs:16-25`. */
const INSERT_ALLOWED_BIT = 0x01
const UPDATE_ALLOWED_BIT = 0x02
const REMOVE_ALLOWED_BIT = 0x04

// ---------------------------------------------------------------------------
// Tier-2 JVM cost model (F4). Source: CErgoTreeEvaluator.scala:67-254,
// methods.scala:1498-1516 (descriptors), CostKind.scala:26 (chunks formula).
// Spec: docs/specs/2026-06-07-ergoscript-f4-avltree-tier2-cost-design.md.
// ---------------------------------------------------------------------------

/**
 * Tree height as the JVM sees it: scorex `BatchAVLVerifier.rootNodeHeight =
 * startingDigest.last & 0xff` — the 33rd byte of the AvlTreeData digest.
 * NOT proof-derived; loop-constant (the JVM computes nItems once per call,
 * its own "cost is not properly approximated" comment notwithstanding —
 * we mirror the imprecision exactly).
 */
function treeHeight(data: AvlTreeData): number {
  return (data.digest[32] ?? 0) & 0xff
}

// ---------------------------------------------------------------------------
// Op-shape + construct-shape routing (F4 Task 7.5).
//
// scorex per-op semantics (verified twice, 2026-06-07):
//  1. scrypto 3.0.0 bytecode (decompiled from the coursier jar):
//     `AuthenticatedTreeOps.returnResultOfOneOperation` = `Try { ... }` whose
//     body OPENS with three requires —
//       require(compare(key, NegativeInfinityKey) > 0)  // -inf = 0x00 × keyLength
//       require(compare(key, PositiveInfinityKey) < 0)  // +inf = 0xFF × keyLength
//       require(key.length == keyLength)
//     — and modifyHelper's two write branches require
//       require(value.length == fixedValueLength)        // insert-family only
//     Any violation → IllegalArgumentException inside the Try → Failure AT
//     THAT OP'S INDEX; `BatchAVLVerifier.performOneOperation` then poisons
//     topNode = None (all later ops fail, digest None).
//  2. ergo_avltree_rust authenticated_tree_ops.rs:226-229 (`ensure!` triple)
//     + :291/:314 (value length, `assert!` — Rust panics where the JVM
//     Failure-routes; JVM canonical), batch_avl_verifier.rs:157-172 (Err →
//     root = None).
//
// `@ergots/avltree` lifted those per-op guards into upfront THROWS
// (verify.ts validateOperationShape / validateConfig / validateStartingDigest,
// by design — its public contract, unchanged here). The handlers therefore
// pre-scan ops with the SAME predicates and emulate the JVM routing: ops
// before the first shape-violating index still replay against the proof
// (slice), and the violating op fails at its index, joining each method's
// existing per-op-failure path. Whichever failure comes FIRST in op order
// wins — a proof failure inside the prefix fails earlier, exactly as the
// JVM's sequential replay would.
// ---------------------------------------------------------------------------

/**
 * Construct-time shape violations — scorex `BatchAVLVerifier.reconstructedTree`
 * (lazy val forced at construction) opens with `require(keyLength > 0)`,
 * `valueLengthOpt.foreach(vl => require(vl >= 0))`, and
 * `require(startingDigest.length == 33)`, all swallowed into topNode = None
 * (construct-fail; CAvlTreeVerifier silences logError). These mirror
 * `@ergots/avltree`'s validateConfig/validateStartingDigest throw conditions.
 *
 * Cost detail (scrypto bytecode): the requires fire BEFORE
 * `rootNodeHeight = startingDigest.last & 0xff` is assigned, so the JVM's
 * `bv.treeHeight` is 0 (field default) for this class — NOT digest[32].
 * Callers must charge with height 0 when this returns true.
 *
 * Reachability: keyLength = 0 is wire-craftable (VLQ u32); updateDigest
 * accepts any digest length post-F4-epilogue (CreateAvlTree rejects eval
 * entirely), so the digest-length disjunct is now the load-bearing gate for
 * Tier-2 verify ops on script-produced short/long-digest trees; negative
 * valueLengthOpt remains wire-craftable but rare.
 *
 * Wrapped-negative range (AvlTreeData.scala:84-88): JVM parses keyLength and
 * valueLengthOpt as `getUInt().toInt` — wire values in [2^31, 2^32) wrap
 * NEGATIVE (acknowledged by the JVM's own comment at :84-88).  ergots parses
 * them as positive u32, so a plain `<= 0` / `< 0` comparison misses that
 * range.  `| 0` reinterprets the stored u32 as a signed i32 before comparing,
 * matching the JVM's actual Int arithmetic.
 */
function constructShapeBad(data: AvlTreeData): boolean {
  return (
    (data.keyLength | 0) <= 0 ||
    (data.valueLengthOpt !== null && (data.valueLengthOpt | 0) < 0) ||
    data.digest.length !== 33
  )
}

/**
 * True iff `key` would fail one of scorex's three per-op key requires
 * (see block comment above): wrong length, == NegativeInfinityKey
 * (all-0x00 × keyLength), or == PositiveInfinityKey (all-0xFF × keyLength).
 * For equal-length unsigned byte arrays the two strict lexicographic bounds
 * reduce exactly to the all-0x00 / all-0xFF equality checks; wrong-length
 * keys fail require #3 even when the compares pass — any violation routes
 * to the same per-op Failure, so a single boolean suffices.
 */
function keyShapeBad(key: Uint8Array, keyLength: number): boolean {
  if (key.length !== keyLength) return true
  let allZero = true
  let allFF = true
  for (const b of key) {
    if (b !== 0x00) allZero = false
    if (b !== 0xff) allFF = false
    if (!allZero && !allFF) return false
  }
  return allZero || allFF
}

/**
 * Index of the first op that would fail scorex's per-op shape requires, or
 * `ops.length` when none would. Key checks apply to EVERY op kind (the
 * requires open returnResultOfOneOperation before any descent); the value
 * check applies to value-carrying ops on fixed-value-length trees
 * (modifyHelper write branches — and when update_fn fails first, e.g.
 * insert-on-present, the op fails at the same index anyway, so flagging it
 * here is observationally identical).
 */
function firstShapeBadOpIndex(ops: Operation[], config: AvlTreeConfig): number {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (keyShapeBad(op.key, config.keyLength)) return i
    if (
      'value' in op &&
      config.valueLengthOpt !== null &&
      op.value.length !== config.valueLengthOpt
    ) {
      return i
    }
  }
  return ops.length
}

/**
 * Run `verifyAvlBatchPartial` with JVM-faithful shape routing: construct-shape
 * violations short-circuit to `null` (construct-fail — the verifier is never
 * built; `@ergots/avltree` would throw `AvlVerifyError` on them), and ops are
 * sliced to the prefix BEFORE the first shape-violating op (which the JVM
 * fails at its index — never replayed). The caller's existing failure
 * predicates (`partial === null || partial.opsCompleted < ops.length`,
 * against the ORIGINAL ops.length) and `chargedOps` arithmetic then yield
 * the JVM-exact routing for free:
 *   - construct-fail → null (first op attempted+failed; chargedOps = min(1, n))
 *   - proof/precondition failure inside the prefix → opsCompleted < badIdx
 *     (the earlier failure wins, as in sequential replay)
 *   - clean prefix + shape-bad op → opsCompleted = badIdx (< n) — the bad op
 *     is the first failure; chargedOps = badIdx + 1
 *   - no shape violations → unchanged full-batch call.
 */
function verifyWithShapeRouting(
  data: AvlTreeData,
  proof: Uint8Array,
  config: AvlTreeConfig,
  ops: Operation[]
): VerifyAvlBatchPartialResult | null {
  if (constructShapeBad(data)) return null
  const badIdx = firstShapeBadOpIndex(ops, config)
  const opsToReplay = badIdx === ops.length ? ops : ops.slice(0, badIdx)
  try {
    const v = new BatchAVLVerifier(data.digest, proof, config)
    if (v.getLastFailReason() !== null) return null
    const results: (Uint8Array | null)[] = []
    let opsCompleted = 0
    for (const op of opsToReplay) {
      const r = v.performOneOperation(op)
      if (!r.success) {
        // An operation failed: JVM poisons the verifier (topNode = None) so
        // bv.digest returns None without evaluating the height assertion.
        return { newDigest: data.digest, results, opsCompleted }
      }
      results.push(r.value)
      opsCompleted++
    }
    if (badIdx < ops.length) {
      // A later op had a shape violation: callers discard newDigest and fail
      // at badIdx, matching JVM where bv.digest returns None.
      return { newDigest: data.digest, results, opsCompleted }
    }
    const newDigest = v.digest()
    if (newDigest === null) return null
    return { newDigest, results, opsCompleted }
  } catch (err) {
    // Out-of-range tree height on final digest() (height < 0 || height >= 256)
    // or verifier RangeError aborts script evaluation instead of returning None/false.
    if (err instanceof RangeError) {
      throw new EvalError(`SAvlTree: ${err.message}`, 'avl-tree-proof-failed', { cause: err })
    }
    throw err
  }
}

/**
 * Read the verifier's final digest, mapping an out-of-range tree height
 * (`RangeError` when `height < 0 || height >= 256`) to a script-aborting
 * `EvalError('avl-tree-proof-failed')` to match JVM `AuthenticatedTreeOps.digest`.
 */
function readVerifierDigest(verifier: BatchAVLVerifier): Uint8Array | null {
  try {
    return verifier.digest()
  } catch (err) {
    if (err instanceof RangeError) {
      throw new EvalError(`SAvlTree: ${err.message}`, 'avl-tree-proof-failed', { cause: err })
    }
    throw err
  }
}

/** CreateAvlVerifier_Info — PerItemCost(110, 20, 64) on proof byte length. */
function chargeCreateVerifier(ctx: EvalContext, proofLen: number): void {
  ctx.addPerItemCost(110, 20, 64, proofLen)
}

/**
 * Charge a per-op PerItemCost(base, perChunk, 1) on nItems, `times` times —
 * one charge per attempted op, looped so a cost-limit trip fires at the same
 * op boundary as the JVM's per-iteration addSeqCost.
 */
function chargePerOp(
  ctx: EvalContext,
  base: number,
  perChunk: number,
  nItems: number,
  times: number
): void {
  for (let i = 0; i < times; i++) ctx.addPerItemCost(base, perChunk, 1, nItems)
}

/** `Coll[Byte]` SType — element type of returned bytes Coll. */
const SCOLL_BYTE: SType = { tag: 'SColl', elem: { tag: 'SByte' } }
/** `Option[Coll[Byte]]` SType — `get` return shape + `getMany` element shape. */
const SOPTION_COLL_BYTE: SType = { tag: 'SOption', elem: SCOLL_BYTE }
/** `SAvlTree` SType — `insert` / `update` / `remove` Option element shape. */
const SAVL_TREE: SType = { tag: 'SAvlTree' }

/**
 * Wrap a `Uint8Array` returned-value into `Some(Coll[Byte])`. The inner
 * collection is specialised: `AvlTree.get`'s `Some` is built by
 * `CErgoTreeEvaluator`'s lookup arm
 * (`interpreter/shared/src/main/scala/sigmastate/interpreter/CErgoTreeEvaluator.scala:123`
 * `case Some(v) => Some(Colls.fromArray(v))`), where `v: Array[Byte]` — the
 * specialised `fromArray` branch
 * (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`). A
 * local 6.0.7 probe (`patch` discriminator on the `get(k, p).get` result)
 * refuses with a `ClassCastException`, the signature of a specialised
 * receiver.
 */
function someCollByte(bytes: Uint8Array): SValue {
  return {
    kind: 'Option',
    elem: SCOLL_BYTE,
    value: byteColl(bytes, true),
  }
}

/** `None` of type `Option[Coll[Byte]]`. */
function noneCollByte(): SValue {
  return { kind: 'Option', elem: SCOLL_BYTE, value: null }
}

/** Wrap a successor `AvlTreeData` into `Some(AvlTree)`. */
function someAvlTree(data: AvlTreeData): SValue {
  return {
    kind: 'Option',
    elem: SAVL_TREE,
    value: { kind: 'AvlTree', value: data },
  }
}

/** `None` of type `Option[AvlTree]`. */
function noneAvlTree(): SValue {
  return { kind: 'Option', elem: SAVL_TREE, value: null }
}

/**
 * Defensive 2-arg arity check; all 6 Tier-2 handlers take exactly
 * `(key/keys/entries, proof)`. Reuses `'method-not-implemented'` per the
 * compact-taxonomy decision (option 1 in the 2g.5 spec).
 */
function expectTwoArgs(handlerName: string, args: SValue[]): void {
  if (args.length !== 2) {
    throw new EvalError(
      `${handlerName} expects 2 args; got ${args.length}`,
      'method-not-implemented'
    )
  }
}

/**
 * Defensive 1-arg arity check; updateOperations (Byte) and updateDigest
 * (Coll[Byte]) both take exactly 1 arg. Reuses `'method-not-implemented'`
 * per the compact-taxonomy decision.
 */
function expectOneArg(handlerName: string, args: SValue[]): void {
  if (args.length !== 1) {
    throw new EvalError(
      `${handlerName} expects 1 arg; got ${args.length}`,
      'method-not-implemented'
    )
  }
}

/**
 * Outer-kind check for a collection argument, before the first cost charge.
 * A non-Coll argument gives `'method-not-implemented'` (as `extractByteArrayList`
 * and `extractEntries` do, while `extractBytes` raises `'method-call-type-mismatch'`);
 * the JVM's `Coll[_]` parameter type is erased at the call and the array-cast runs
 * inside an `addSeqCost` envelope, so this check models the JVM's pre-dispatch type
 * coercion and fires before the arm's first charge.
 *
 * Returns the narrowed Coll-kind value so a subsequent `.items.length`
 * read for the cost charge type-checks.
 */
function expectCollArg(
  handlerName: string,
  arg: SValue,
  name: string,
): SValue & { kind: 'Coll' } {
  if (arg.kind !== 'Coll') {
    throw new EvalError(
      `${handlerName}: expected ${name} to be a Coll, got kind='${arg.kind}'`,
      'method-not-implemented'
    )
  }
  return arg
}

/**
 * `SAvlTree.contains` (100:9) — single-key membership test.
 * Source: CErgoTreeEvaluator.scala:67-90 (JVM-canonical, F4).
 *
 * JVM cost model (F4):
 *   1. CreateAvlVerifier PerItem(110,20,64) on proof.length — BEFORE construction.
 *   2. LookupAvlTree PerItem(40,10,1) × 1 on RAW digest[32] height (no max-1 floor).
 *
 * Failure model (JVM-canonical, F4) — JVM has NO construct-throw path:
 *   scorex swallows reconstruction errors (topNode = None); any Lookup on a
 *   broken verifier surfaces as Failure. All failure paths → false:
 *   - verifier construct fail → false (JVM returns false, not throw)
 *   - per-op Lookup fail → false
 *   - per-op Lookup ok None → false (key absent)
 *   - per-op Lookup ok Some(_) → true (key present)
 *
 * Note: eni savltree.rs:361 still has the sigma-rust `?`-on-construct fork —
 * ergots leads here per JVM. Route divergence to sigma-rust via SANTA post-F4.
 *
 * Defensive: `expectAvlTree` for non-AvlTree receiver (unreachable for
 * parser-produced trees; ConstantPlaceholder hardening).
 */
export function evalSAvlTreeContains(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.contains', obj)
  expectTwoArgs('SAvlTree.contains', args)
  // Outer shape checks before the cost charges — a non-Coll argument gives
  // `'method-not-implemented'` (unreachable from parser-produced trees).
  expectCollArg('SAvlTree.contains', args[0]!, 'key')
  const proofArg = expectCollArg('SAvlTree.contains', args[1]!, 'proof')
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)` wraps
  // `CAvlTreeVerifier.apply`'s `proof.toArray` cast
  // (`CErgoTreeEvaluator.scala:70-75`, `CAvlTreeVerifier.scala:55-60`): the
  // charge fires on the Coll's length before the array cast runs.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  // LookupAvlTree ×1 on RAW treeHeight (contains/get take no max-1 floor —
  // CErgoTreeEvaluator.scala:80 `val nItems = bv.treeHeight`). Construct-shape
  // violations see height 0 — rootNodeHeight is never assigned (T7.5).
  const h = constructShapeBad(obj.value) ? 0 : treeHeight(obj.value)
  // `addSeqCost(LookupAvlTree_Info, nItems)` at `CErgoTreeEvaluator.scala:83`
  // wraps `performLookup(ADKey @@ key.toArray)`'s key cast: charge fires
  // before the key's array is read.
  chargePerOp(ctx, 40, 10, h, 1)
  const key = extractBytes(args[0]!)
  const config = avlTreeDataToConfig(obj.value)
  const partial = verifyWithShapeRouting(
    obj.value, proof, config, buildSingleLookupOp(key)
  )
  // JVM contains NEVER throws (CErgoTreeEvaluator.scala:84-90): construct
  // failure and lookup failure (incl. the per-op key-shape requires — wrong
  // length / ±inf, T7.5) both surface as Failure → false; a successful
  // lookup maps Some→true / None→false. Construct failure is not a distinct
  // observable — scorex swallows reconstruction errors (topNode = None) and
  // every subsequent op fails.
  if (partial === null || partial.opsCompleted < 1) {
    return { kind: 'Boolean', value: false }
  }
  return { kind: 'Boolean', value: partial.results[0] != null }
}

/**
 * `SAvlTree.get` (100:10) — single-key Option lookup returning the value
 * bytes on hit.
 * Source: CErgoTreeEvaluator.scala:92-109 (JVM-canonical, F4).
 *
 * JVM cost model (F4):
 *   1. CreateAvlVerifier PerItem(110,20,64) on proof.length — BEFORE construction.
 *   2. LookupAvlTree PerItem(40,10,1) × 1 on RAW digest[32] height (CErgoTreeEvaluator.scala:97).
 *
 * Failure model (JVM-canonical, F4):
 *   - verifier construct fail → Lookup returns Failure → throw 'avl-tree-proof-failed'
 *     (both construct-fail and per-op-fail share the same throw path).
 *   - per-op Lookup Err → throw same code.
 *   - Ok None → `Option[Coll[Byte]] None`.
 *   - Ok Some(bytes) → `Some(Coll[Byte])`.
 */
export function evalSAvlTreeGet(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.get', obj)
  expectTwoArgs('SAvlTree.get', args)
  expectCollArg('SAvlTree.get', args[0]!, 'key')
  const proofArg = expectCollArg('SAvlTree.get', args[1]!, 'proof')
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)`
  // wraps the proof cast at `CAvlTreeVerifier.scala:55-60`.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  // LookupAvlTree ×1 on RAW treeHeight (CErgoTreeEvaluator.scala:97);
  // construct-shape violations see height 0 (T7.5).
  const h = constructShapeBad(obj.value) ? 0 : treeHeight(obj.value)
  // `addSeqCost(LookupAvlTree_Info, nItems)` at `CErgoTreeEvaluator.scala:97`
  // wraps the key cast inside `performLookup`.
  chargePerOp(ctx, 40, 10, h, 1)
  const key = extractBytes(args[0]!)
  const config = avlTreeDataToConfig(obj.value)
  const partial = verifyWithShapeRouting(
    obj.value, proof, config, buildSingleLookupOp(key)
  )
  // JVM get throws on Lookup Failure (syntax.error, CErgoTreeEvaluator.scala:106)
  // — construct failure and the per-op key-shape requires (wrong length /
  // ±inf, T7.5) manifest as that same Failure, so all throw.
  if (partial === null || partial.opsCompleted < 1) {
    throw new EvalError(
      'SAvlTree.get: tree proof is incorrect',
      'avl-tree-proof-failed'
    )
  }
  const found = partial.results[0]
  if (found === null || found === undefined) {
    return { kind: 'Option', elem: SCOLL_BYTE, value: null }
  }
  return someCollByte(found)
}

/**
 * `SAvlTree.getMany` (100:11) — multi-key Option lookup.
 * Source: CErgoTreeEvaluator.scala:112-130 (JVM-canonical, F4).
 *
 * JVM cost model (F4):
 *   1. CreateAvlVerifier PerItem(110,20,64) on proof.length — BEFORE construction.
 *   2. LookupAvlTree PerItem(40,10,1) × chargedOps on RAW digest[32] height.
 *      - Full success: k charges (one per key).
 *      - Construct-fail: 1 charge (first op fails immediately on broken verifier).
 *      - Per-op-fail at key i: opsCompleted+1 charges (JVM throws out of map at
 *        first Failure — CErgoTreeEvaluator.scala:126).
 *
 * Charging after verifyAvlBatchPartial but before the throw keeps the cost-limit
 * boundary: if a charge crosses the limit, addPerItemCost throws
 * 'cost-limit-exceeded' before the proof-failed throw — same observable as the
 * JVM's charge-then-attempt ordering at whole-call granularity.
 *
 * Returns a Coll of `Option[Coll[Byte]]` with one entry per input key.
 */
export function evalSAvlTreeGetMany(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.getMany', obj)
  expectTwoArgs('SAvlTree.getMany', args)
  const keysArg = expectCollArg('SAvlTree.getMany', args[0]!, 'keys')
  const proofArg = expectCollArg('SAvlTree.getMany', args[1]!, 'proof')
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)`
  // wraps the proof cast at `CAvlTreeVerifier.scala:55-60`.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  const config = avlTreeDataToConfig(obj.value)
  const badConstruct = constructShapeBad(obj.value)
  const h = badConstruct ? 0 : treeHeight(obj.value)
  const verifier = badConstruct ? null : new BatchAVLVerifier(obj.value.digest, proof, config)
  const items: SValue[] = []
  // JVM `CErgoTreeEvaluator.getMany_eval` (:120-132): step-by-step map over
  // keys; each iteration charges LookupAvlTree, casts `key.toArray`, and
  // throws on the first failure without inspecting later keys.
  for (let i = 0; i < keysArg.items.length; i++) {
    ctx.addPerItemCost(40, 10, 1, h)
    const key = extractBytes(keysArg.items[i]!)
    if (verifier === null || keyShapeBad(key, config.keyLength)) {
      throw new EvalError(
        'SAvlTree.getMany: tree proof is incorrect',
        'avl-tree-proof-failed'
      )
    }
    const res = verifier.performOneOperation({ tag: 'Lookup', key })
    if (!res.success) {
      throw new EvalError(
        'SAvlTree.getMany: tree proof is incorrect',
        'avl-tree-proof-failed'
      )
    }
    items.push(res.value === null ? noneCollByte() : someCollByte(res.value))
  }
  return fromArray(SOPTION_COLL_BYTE, items, false)
}

/**
 * Step-by-step `forall` helper shared by `insert`, `update`, and
 * `insertOrUpdate` (`CErgoTreeEvaluator.scala:143-228`).
 *
 * Extracts each entry lazily so a failed op short-circuits the `forall` loop
 * without casting or inspecting subsequent entries (ES-16).
 */
function runForAllModifyOps(
  ctx: EvalContext,
  data: AvlTreeData,
  entriesArg: SValue & { kind: 'Coll' },
  proof: Uint8Array,
  opTag: 'Insert' | 'Update' | 'InsertOrUpdate',
  opBase: number,
  opPerChunk: number,
  throwOnFailPreV3: boolean
): SValue {
  const config = avlTreeDataToConfig(data)
  const badConstruct = constructShapeBad(data)
  const h = badConstruct ? 0 : treeHeight(data)
  const nItems = Math.max(h, 1)
  const verifier = badConstruct ? null : new BatchAVLVerifier(data.digest, proof, config)
  let failed = false
  for (let i = 0; i < entriesArg.items.length; i++) {
    // Pattern match `case (key, value) =>` runs before `addSeqCost` in Scala.
    const [keyVal, valueVal] = expectEntryPair(entriesArg.items[i]!, i)
    ctx.addPerItemCost(opBase, opPerChunk, 1, nItems)
    const key = extractBytes(keyVal)
    const value = extractBytes(valueVal)
    let ok = false
    if (
      verifier !== null &&
      !keyShapeBad(key, config.keyLength) &&
      (config.valueLengthOpt === null || value.length === config.valueLengthOpt)
    ) {
      const res = verifier.performOneOperation({ tag: opTag, key, value })
      ok = res.success
    }
    if (!ok) {
      failed = true
      if (throwOnFailPreV3 && (ctx.treeVersion ?? 0) < 3) {
        throw new EvalError(
          'SAvlTree.insert: incorrect insert',
          'avl-tree-proof-failed'
        )
      }
      // `forall` short-circuits on the first false result; subsequent entries
      // are never inspected or cast.
      break
    }
  }
  if (failed || verifier === null) {
    return noneAvlTree()
  }
  const newDigest = readVerifierDigest(verifier)
  if (newDigest === null) {
    return noneAvlTree()
  }
  ctx.addCost(40) // updateDigest_Info on success
  return someAvlTree(withUpdatedDigest(data, newDigest))
}

export function evalSAvlTreeInsert(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.insert', obj)
  expectTwoArgs('SAvlTree.insert', args)
  const entriesArg = expectCollArg('SAvlTree.insert', args[0]!, 'entries')
  const proofArg = expectCollArg('SAvlTree.insert', args[1]!, 'proof')
  // isInsertAllowed_Info Fixed(15) — charge-then-check (CErgoTreeEvaluator.scala:133).
  ctx.addCost(15)
  if ((obj.value.treeFlags & INSERT_ALLOWED_BIT) === 0) {
    return noneAvlTree()
  }
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)`
  // wraps the proof cast at `CAvlTreeVerifier.scala:55-60`.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  return runForAllModifyOps(ctx, obj.value, entriesArg, proof, 'Insert', 40, 10, true)
}

export function evalSAvlTreeUpdate(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.update', obj)
  expectTwoArgs('SAvlTree.update', args)
  const entriesArg = expectCollArg('SAvlTree.update', args[0]!, 'entries')
  const proofArg = expectCollArg('SAvlTree.update', args[1]!, 'proof')
  // isUpdateAllowed_Info Fixed(15) — charge-then-check (CErgoTreeEvaluator.scala:169).
  ctx.addCost(15)
  if ((obj.value.treeFlags & UPDATE_ALLOWED_BIT) === 0) {
    return noneAvlTree()
  }
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)`
  // wraps the proof cast at `CAvlTreeVerifier.scala:55-60`.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  return runForAllModifyOps(ctx, obj.value, entriesArg, proof, 'Update', 120, 20, false)
}

export function evalSAvlTreeRemove(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.remove', obj)
  expectTwoArgs('SAvlTree.remove', args)
  const keysArg = expectCollArg('SAvlTree.remove', args[0]!, 'keys')
  const proofArg = expectCollArg('SAvlTree.remove', args[1]!, 'proof')
  // isRemoveAllowed_Info Fixed(15) — charge-then-check (CErgoTreeEvaluator.scala:233).
  ctx.addCost(15)
  if ((obj.value.treeFlags & REMOVE_ALLOWED_BIT) === 0) {
    return noneAvlTree()
  }
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)`
  // wraps the proof cast at `CAvlTreeVerifier.scala:55-60`.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  const config = avlTreeDataToConfig(obj.value)
  const badConstruct = constructShapeBad(obj.value)
  const h = badConstruct ? 0 : treeHeight(obj.value)
  const nItems = Math.max(h, 1)
  const verifier = badConstruct ? null : new BatchAVLVerifier(obj.value.digest, proof, config)
  let failed = false
  // JVM `remove_eval` (:243-248) uses `cfor` with no break: every op is
  // charged and its key is cast via `.toArray` even after an earlier failure.
  for (let i = 0; i < keysArg.items.length; i++) {
    ctx.addPerItemCost(100, 15, 1, nItems)
    const key = extractBytes(keysArg.items[i]!)
    if (!failed && verifier !== null) {
      if (keyShapeBad(key, config.keyLength)) {
        failed = true
      } else {
        const res = verifier.performOneOperation({ tag: 'Remove', key })
        if (!res.success) failed = true
      }
    }
  }
  // digest_Info Fixed(15) — UNCONDITIONAL (:249), before the digest inspect.
  ctx.addCost(15)
  if (failed || verifier === null) {
    return noneAvlTree()
  }
  const newDigest = readVerifierDigest(verifier)
  if (newDigest === null) {
    return noneAvlTree()
  }
  ctx.addCost(40) // updateDigest_Info on success (:252)
  return someAvlTree(withUpdatedDigest(obj.value, newDigest))
}

export function evalSAvlTreeUpdateOperations(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  ctx.addCost(45)
  expectAvlTree('SAvlTree.updateOperations', obj)
  expectOneArg('SAvlTree.updateOperations', args)
  if (args[0]!.kind !== 'Byte') {
    throw new EvalError(
      `SAvlTree.updateOperations expects Byte arg; got '${args[0]!.kind}'`,
      'method-call-type-mismatch'
    )
  }
  const newFlags = args[0]!.value & 0x07
  return { kind: 'AvlTree', value: withUpdatedFlags(obj.value, newFlags) }
}

export function evalSAvlTreeUpdateDigest(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  ctx.addCost(40)
  expectAvlTree('SAvlTree.updateDigest', obj)
  expectOneArg('SAvlTree.updateDigest', args)
  const digestArg = args[0]!
  const newDigest = extractBytes(digestArg)
  const cls = classOf(digestArg as CollValue)
  const specialised = cls.shape === 'array' ? cls.specialised : true
  return { kind: 'AvlTree', value: withUpdatedDigest(obj.value, newDigest, specialised) }
}

export function evalSAvlTreeInsertOrUpdate(
  ctx: EvalContext,
  obj: SValue,
  args: SValue[]
): SValue {
  expectAvlTree('SAvlTree.insertOrUpdate', obj)
  expectTwoArgs('SAvlTree.insertOrUpdate', args)
  const entriesArg = expectCollArg('SAvlTree.insertOrUpdate', args[0]!, 'entries')
  const proofArg = expectCollArg('SAvlTree.insertOrUpdate', args[1]!, 'proof')
  // BOTH flag costs, isUpdateAllowed FIRST (CErgoTreeEvaluator.scala:199-200),
  // charged before the combined check — blessed flags-deny 73 = envelope 43
  // + 15 + 15 pins the double charge.
  ctx.addCost(15) // isUpdateAllowed_Info
  ctx.addCost(15) // isInsertAllowed_Info
  if (
    (obj.value.treeFlags & INSERT_ALLOWED_BIT) === 0 ||
    (obj.value.treeFlags & UPDATE_ALLOWED_BIT) === 0
  ) {
    return noneAvlTree()
  }
  // CreateAvlVerifier `addSeqCost(CreateAvlVerifier_Info, proof.length)`
  // wraps the proof cast at `CAvlTreeVerifier.scala:55-60`.
  chargeCreateVerifier(ctx, proofArg.items.length)
  const proof = extractBytes(proofArg)
  return runForAllModifyOps(ctx, obj.value, entriesArg, proof, 'InsertOrUpdate', 120, 20, false)
}
