# `@ergots/avltree` — Interface Contract

The boundary contract for the AVL+ batch authenticated-tree verifier and prover package. `@ergots/ergoscript` consumes this package for its `SAvlTree.*` method handlers, and downstream wallets, DEX simulators, and light clients can use it directly for AVL+ state verification and proving.

Authoritative algorithmic reference: [`ergo_avltree_rust`](https://github.com/ergoplatform/ergo_avltree_rust) at pin `568e7c3` (upstream PRs #10/#11/#13 included). Where this file is silent on implementation detail, the Rust source is canonical.

## Scope

**Public surface overview:**

1. `verifyAvlBatch` — verify an authenticated batch of AVL+ operations against a serialized AD proof and return the resulting digest plus per-operation old values. All-or-nothing: any per-op failure collapses to `null`. Thin wrapper over `verifyAvlBatchPartial`.
2. `verifyAvlBatchPartial` — partial-success variant. On per-op failure, returns `{ newDigest, results, opsCompleted }` reflecting state AFTER the last successful op. Backs `@ergots/ergoscript`'s V3+ `SAvlTree.insert/update` semantics (break-on-failure with state-after-last-success).
3. `verifyAvlLookup` — thin convenience wrapper over `verifyAvlBatch` for single-key reads.
4. All 8 `Operation` variants: `Lookup`, `UnknownModification`, `Insert`, `Update`, `InsertOrUpdate`, `UpdateLongBy`, `Remove`, `RemoveIfExists`.
5. `AvlTreeConfig` — verifier-input shape (key length, optional fixed value length, optional DoS bounds).
6. `AvlVerifyError` — programmer-error rejection class with 8 typed codes.
7. `BatchAVLProver` — in-memory AVL+ tree prover. Builds a tree from authenticated operations, records traversal directions, and generates serialized AD proofs suitable for verification by `verifyAvlBatch`.
8. `PersistentBatchAVLProver` — wraps a `BatchAVLProver` with versioned storage, enabling rollback across proof-generation cycles.
9. `VersionedAVLStorage` — interface for persistent AVL+ tree storage. No concrete implementation ships; consumers provide their own.
10. Node types and constructors — `AvlNode`, `LeafNode`, `InternalNode`, `LabelNode`, `Balance`, `newLeaf`, `newInternal`, `newLabel`, `label`. Exported so `VersionedAVLStorage` implementers can walk and rebuild trees without depending on package internals.
11. `serializeNode` / `deserializeNode` — per-node storage codec, byte-identical to `ergo_avltree_rust`'s `AVLTree::pack` / `AVLTree::unpack` for well-formed input (four decode/encode checks are intentionally stricter than the reference on malformed input — see "Storage codec" below). Consumer-owned traversal: the codec handles one node, the storage backend walks the tree.
12. `BatchAVLProver.restoreRoot(root, height)` — installs a storage-loaded root and height, then rebases the proof cycle (clears directions and modified-node bookkeeping, resets `oldTopNode`). Required after startup resume, snapshot bootstrap, or recovery rollback.
13. `removedNodes()` - storage-GC surface returning the old-minus-new label set difference for `VersionedAVLStorage` pruning.
14. Browser-runnable: no Node built-ins, no `Buffer`, no `node:crypto`. ESM only.
15. `BatchAVLVerifier` - step-by-step verifier over a starting digest, proof, and `AvlTreeConfig`, exposing `performOneOperation`, `digest`, and `getLastFailReason` as a thin wrapper over `VerifierCore`.
16. `AvlVerifyFailReason` - exported failure reason union returned by `BatchAVLVerifier.getLastFailReason()`.
17. Prover safety guarantees - `newInternal` defensively copies `key`, each operation starts with `found` cleared, and engine throws trip a proof-cycle fail-stop cleared by `restoreRoot()`.
18. Extension surface - stable exports and `protected` members for downstream verifiers such as `@dagsocial/avltree`: subclassable `VerifierCore`, `protected` `BatchAVLProver` helpers (`perform`, `assertCycleUsable`, `validateKey`, `cycleIndeterminate`), validators (`validateConfig`, `validateOperationShape`, `validateStartingDigest`), `compareBytes`, sentinel helpers (`negInfKey`, `posInfKey`), and callback types (`AvlTreeOpsCallbacks`, `LeafCallback`, `KeyMatchesResult`). Subclasses are **not Ergo consensus** and must not be used on Ergo validation paths.

**Package boundary:**

- `Operation` consists of the eight variants listed above, verified through `verifyAvlBatch`, `verifyAvlBatchPartial`, `verifyAvlLookup`, and `BatchAVLVerifier`.
- This package owns the verifier-input shape `AvlTreeConfig`. The `AvlTreeData` wire-format MIR type and `SAvlTree.*` execution cost accounting live in `@ergots/ergoscript`.

## Public surface

### Primary export: `@ergots/avltree`

```ts
verifyAvlBatch(
  startingDigest: Uint8Array,
  proof: Uint8Array,
  config: AvlTreeConfig,
  operations: Operation[],
): VerifyAvlBatchResult | null

verifyAvlBatchPartial(
  startingDigest: Uint8Array,
  proof: Uint8Array,
  config: AvlTreeConfig,
  operations: Operation[],
): VerifyAvlBatchPartialResult | null

verifyAvlLookup(
  startingDigest: Uint8Array,
  proof: Uint8Array,
  config: AvlTreeConfig,
  key: Uint8Array,
): { value: Uint8Array | null } | null
```

#### `verifyAvlBatch(startingDigest, proof, config, operations)`

- **Precondition (throws `AvlVerifyError`):** `config.keyLength > 0`; `config.valueLengthOpt >= 0` or `null`; `config.maxNumOperations >= 0` if set; `config.maxDeletes <= config.maxNumOperations` if both set; `startingDigest.length === 33`; for every op, `op.key.length === config.keyLength`; for every op with a `value` field, `op.value.length === config.valueLengthOpt` when `valueLengthOpt` is not null; for every `UpdateLongBy` op, `delta` is within the signed i64 range (`-2^63 .. 2^63-1`).
- **Postcondition (success):** Returns `{ newDigest: Uint8Array, results: (Uint8Array | null)[] }` where `newDigest` is exactly 33 bytes (32-byte blake2b-256 root label + 1-byte tree height), `results[i]` is the old value at `op.key` before operation `i` (or `null` when the key was absent before the operation), and `newDigest` is byte-identical to what `ergo_avltree_rust`'s `BatchAVLVerifier` would produce on the same inputs.
- **Postcondition (failure):** Returns `null` on any verification failure: malformed proof, digest mismatch, precondition violation by an operation, or structural inconsistency. All-or-nothing — any per-op failure collapses the whole batch to `null` even if earlier ops succeeded.
- **Invariant:** Stateless. No I/O, no clock, no PRNG, no `globalThis` reads. Same inputs always produce the same output. Implemented as a thin wrapper over `verifyAvlBatchPartial`: returns the partial result on full success, `null` on construct failure OR when `opsCompleted < operations.length`.

#### `verifyAvlBatchPartial(startingDigest, proof, config, operations)`

- **Precondition (throws `AvlVerifyError`):** Same shape validation as `verifyAvlBatch`.
- **Postcondition (success):** Returns `{ newDigest: Uint8Array, results: (Uint8Array | null)[], opsCompleted: number }` where `newDigest` reflects the AVL+ state after the **last successful operation** (`opsCompleted === operations.length` on full success; less on partial), `results.length === opsCompleted`, and each `results[i]` is the old value at `op[i].key` before that op (or `null` when absent). On full success, `newDigest` is byte-identical to what `verifyAvlBatch` returns.
- **Postcondition (partial success):** When op `i` (0-indexed) fails, iteration stops immediately. Returns `{ newDigest, results, opsCompleted: i }` where `newDigest` is the digest snapshot taken BEFORE op `i` (i.e., state after op `i-1`, or `startingDigest` when `i === 0`).
- **Postcondition (failure):** Returns `null` only when the verifier itself fails to anchor (proof decode failure or digest mismatch during construction). In that case there is no partial state to report.
- **Why a pre-op snapshot:** `ergo_avltree_rust`'s `BatchAVLVerifier` (and the TS port) poisons `root = null` on op failure; `digest()` then returns `null`. Snapshotting `digest()` before each op is the only way to recover the pre-failure state.
- **Invariant:** Stateless, deterministic; same inputs → same output.

#### `verifyAvlLookup(startingDigest, proof, config, key)`

- **Precondition (throws):** Same shape validation as `verifyAvlBatch` for a single `Lookup` operation.
- **Postcondition (success):** Returns `{ value: Uint8Array }` if the key was present in the tree, `{ value: null }` if absent.
- **Postcondition (failure):** Returns `null` when the proof itself failed verification.
- **Note:** The outer `null` (proof failed) is distinct from `{ value: null }` (proof passed; key absent). Callers must check for both.

#### `BatchAVLVerifier`

```ts
class BatchAVLVerifier {
  constructor(startingDigest: Uint8Array, proof: Uint8Array, config: AvlTreeConfig)
  performOneOperation(op: Operation): ProverOperationResult
  digest(): Uint8Array | null
  getLastFailReason(): AvlVerifyFailReason | null
}
```

The step-by-step verifier. It is the public face of `batch_avl_verifier.rs::BatchAVLVerifier` (`new`, `perform_one_operation`, plus the `AuthenticatedTreeOps` trait's `digest`). A proof that fails to decode or anchor does not make construction throw, following scrypto 3.0.0: its constructor sets `topNode` from `reconstructedTree`, which is `None` on failure. Shape errors (the config, the starting digest's length) still throw `AvlVerifyError`, as in the batch functions; scrypto folds those into the same `Try`. Rust's `new` rejects only two of them, `key_length == 0` and a wrong digest length, with the same `Err` it returns for a decode failure (`reconstruct_tree`'s `ensure!`s, `batch_avl_verifier.rs:81-82` @568e7c3); the value-length and max-operations checks are ergots-side.

- **Construction.**
  - Copies the four `config` fields, validates the copy (`validateConfig`), validates `startingDigest`, then copies `proof` with `new Uint8Array(proof)`. Never `.slice()`: `Buffer#slice` is a view.
  - Throws `AvlVerifyError` with `verifyAvlBatchPartial`'s codes for a bad config or digest length.
  - The copies matter because the verifier outlives the call. The core reads direction bits from `proof` lazily, one operation at a time.
- **Poisoned from birth.** A proof that fails to decode or anchor does not throw.
  - `digest()` is `null`.
  - `getLastFailReason()` is `'proof-truncated'`, `'proof-malformed'`, `'digest-mismatch'` or `'max-nodes-exceeded'`.
  - Every operation returns `{ success: false }`.
- **`performOneOperation(op)`.**
  - It validates the operation's shape first (`validateOperationShape`: key length, value length, delta range). A violation throws `AvlVerifyError` and changes no state.
  - It then applies the operation exactly as `verifyAvlBatchPartial` does.
  - Success returns `{ success: true, value }`, with `value` a fresh copy, or `null` when the key was absent.
  - A verification failure returns `{ success: false }` and poisons the verifier: every later operation fails (the references' rule).
  - A key at or beyond a sentinel fails and poisons with `'key-out-of-bounds'`.
- **`digest()`.** A fresh 33-byte buffer, or `null` once poisoned.
- **`getLastFailReason()`.**
  - Returns the first recorded verification failure reason, or `null` if there is none.
  - Remains callable after an engine throw and returns the same diagnostic as before the throw.
- **Fail-stop after an engine throw.** `performOneOperation()` marks the verifier indeterminate before its core call and clears the mark when that call returns (see "No throws on verification failures" for the throws that can escape the core). If the core throws during an operation, the mark stays set. Subsequent `performOneOperation()` and `digest()` calls throw a plain `Error`. Discard the instance.
- **One interface, two asymmetries.** `performOneOperation` returns the prover's `ProverOperationResult`, so one interface can drive either side: a producer's prover or a consumer's verifier. The two agree step for step only while every operation succeeds.
  1. The prover rolls a failed operation back, omits it from the proof, and carries on. The verifier fails and poisons on the same operation. A `{ success: false }` must therefore be fatal to the enclosing batch or block on both sides.
  2. A sentinel key throws `'operation-key-out-of-bounds'` on the prover, but fails and poisons on the verifier.
- **Invariant.** The same determinism as the functions: no I/O, no clock, no PRNG. Driven step by step over the 50-fixture corpus and the partial fixture, it reproduces every expected result, digest and failure index.

Assignment to `BatchAVLVerifier` requires private members from that class's own declarations, including `config`. To accept an independent verifier with the same public methods, type the parameter by the public methods it calls.

#### Type definitions

```ts
export interface AvlTreeConfig {
  /** Bytes per key. Must be > 0. */
  keyLength: number
  /** Bytes per value; null = variable length per leaf. */
  valueLengthOpt: number | null
  /** Optional DoS guard — max operations across this batch. */
  maxNumOperations?: number
  /** Max deletions across this batch. Defaults to maxNumOperations when both set. */
  maxDeletes?: number
}

export type Operation =
  | { tag: 'Lookup'; key: Uint8Array }
  | { tag: 'UnknownModification'; key: Uint8Array }
  | { tag: 'Insert'; key: Uint8Array; value: Uint8Array }
  | { tag: 'Update'; key: Uint8Array; value: Uint8Array }
  | { tag: 'InsertOrUpdate'; key: Uint8Array; value: Uint8Array }
  | { tag: 'UpdateLongBy'; key: Uint8Array; delta: bigint }
  | { tag: 'Remove'; key: Uint8Array }
  | { tag: 'RemoveIfExists'; key: Uint8Array }

export interface VerifyAvlBatchResult {
  readonly newDigest: Uint8Array        // 33 bytes
  readonly results: (Uint8Array | null)[]
}

export interface VerifyAvlBatchPartialResult {
  readonly newDigest: Uint8Array        // 33 bytes (state after last successful op)
  readonly results: (Uint8Array | null)[]  // length === opsCompleted
  readonly opsCompleted: number         // count of successful ops; === operations.length on full success
}

// Documentation-only type aliases (all are Uint8Array at runtime).
export type ADKey    = Uint8Array
export type ADValue  = Uint8Array

/** Per-operation result. Returned in VerifyAvlBatchResult.results. */
export type OperationResult = Uint8Array | null  // null = key was absent before op
```

## Prover surface

```ts
class BatchAVLProver {
  constructor(keyLength: number, valueLengthOpt: number | null)
  performOneOperation(op: Operation): ProverOperationResult
  generateProof(): Uint8Array
  unauthenticatedLookup(key: Uint8Array): Uint8Array | null
  digest(): Uint8Array
  generateProofForOperations(operations: Operation[]): { success: true; proof: Uint8Array; digest: Uint8Array } | { success: false }
  restoreRoot(root: AvlNode, height: number): void
}

class PersistentBatchAVLProver {
  constructor(
    prover: BatchAVLProver,
    storage: VersionedAVLStorage,
    additionalData: [Uint8Array, Uint8Array][],
  )
  performOneOperation(operation: Operation): ProverOperationResult
  unauthenticatedLookup(key: Uint8Array): Uint8Array | null
  digest(): Uint8Array
  height(): number
  generateProofAndUpdateStorage(additionalData: [Uint8Array, Uint8Array][]): Uint8Array
  rollback(version: Uint8Array): void
}

interface VersionedAVLStorage {
  update(prover: BatchAVLProver, additionalData: [Uint8Array, Uint8Array][]): void
  rollback(version: Uint8Array): [root: AvlNode, height: number]
  version(): Uint8Array | null
  rollbackVersions(): Uint8Array[]
  flush(): void
}

type ProverOperationResult =
  | { success: true; value: Uint8Array | null }
  | { success: false }
```

#### `BatchAVLProver`

- **`new BatchAVLProver(keyLength, valueLengthOpt)`** — constructs an empty AVL+ tree holding one −inf sentinel leaf, whose `nextLeafKey` is the +inf key. `keyLength` must be > 0; `valueLengthOpt` is `null` for variable-length values or a positive integer for fixed-length.
- **`performOneOperation(op)`** — applies a single operation (Insert, Update, Remove, etc.) to the in-memory tree, recording traversal directions for proof generation. Shape-invalid ops (±inf key, wrong key/value length, out-of-range delta) **throw** `AvlVerifyError`; engine-level op failure (e.g. Insert on an existing key) returns `{ success: false }`. On success, returns `{ success: true, value }` (`value` is the old value or `null` if the key was absent). An internal node without a key on the operation's descent throws a plain `Error`, in found mode too. The reference reads the key only in search mode (`batch_avl_prover.rs:441-444` @568e7c3). This is the same deliberate widening as `removedNodes()`' descent, reachable only through an invariant-violating `restoreRoot` tree.
- **`generateProof()`** emits the packed proof for the successful operations recorded in the current proof cycle, then starts a fresh cycle. The proof contains the cycle-start tree in post-order, each unvisited subtree as its label, then the end-of-tree marker and the direction bytes (`BatchAVLProver.scala:250-320`, scrypto 3.1.1, used by SigmaState v6.0.7).
- **`unauthenticatedLookup(key)`** — walks the tree without modifying it. Returns the value at `key`, or `null` if absent. Does not record directions or touch modified-nodes tracking.
  - It writes no prover state (no directions, no visits, no proof-cycle effect) and reads only the root.
  - It validates the key with `performOneOperation`'s three gates, in the same order and with the same codes. `unauthenticatedLookup` validates nothing and returns `null` instead.
  - A label stub, or an internal node without a key, on its walk throws a plain `Error`. Either is an invariant violation, reachable only via `restoreRoot`.
- **No inherited `found`.**
  - Each operation starts its descent with the prover's `found` flag cleared. The reference clears it only inside `key_matches_leaf` (`batch_avl_prover.rs:486-493` @568e7c3).
  - Otherwise an operation that fails or throws after an equality step leaves the flag set, and the next operation descends all-left to the wrong leaf. The triggers are a label stub or a key-less internal node on its found-mode path, or a `RangeError` after the equality step.
  - A deliberate divergence, observable only on invariant-violating trees installed with `restoreRoot`.
- **Proof-cycle fail-stop.**
  - A mark is set around each operation's engine run, after the shape gates; an `AvlVerifyError` never sets it. Both normal returns clear it, success and `{ success: false }`.
  - Any engine throw leaves it set, for example a key-less internal node, a `RangeError`, the delete-pass invariant throw, or `applyHeightDelta`'s engine-inconsistency throw. Such a throw leaves the aborted operation's direction bits (partial after a mid-descent throw) and, for a throw after the modify pass (the delete pass, or `applyHeightDelta`), its recorded visits too, that the next proof would encode.
  - While the mark is set, `performOneOperation`, `generateProof()` and `removedNodes()` throw a plain `Error`: the proof cycle is indeterminate; call `restoreRoot()` or discard the prover.
  - `restoreRoot()` clears the mark.
  - The engine run assigns root and height only after computing the new height. `applyHeightDelta` can throw on an engine inconsistency, and an engine throw must never half-commit an operation.
  - Root-only reads keep working, since the root is still the pre-operation state: `digest()`, both unauthenticated lookups, `generateProofForOperations` and the getters.
- **`digest()`** — returns the current 33-byte digest (32-byte root label + 1-byte height). `root`, `oldTopNode`, and `digest()`'s return type are all non-nullable: the constructor's direct assignment gives TypeScript definite-assignment proof for `root`, and no reachable code path un-sets either field afterward. Port-faithfulness: Rust's `digest()` returns `Option` because prover and verifier share one `AVLTree` struct; ergots has separate classes, so the prover-side tightening is behavior-faithful, not a divergence. The **verifier's** digest stays nullable (poisoning is real there).
- **Precondition (throws, not part of the typed `AvlVerifyErrorCode` taxonomy):** if a type-unsafe caller forces `root` to `null` anyway (e.g. `prover.root = null as any`), `digest()` throws a named invariant error rather than leaking a bare `TypeError` out of the internal `label()` call.
- **Precondition (throws `RangeError`):** the tree height is in `0..=255`, and
  when the root is a `LabelNode` its stored digest is exactly 32 bytes. Both are
  unreachable states for a tree built through this API — the height bound needs
  more leaves than there are atoms on Earth, and `newLabel` enforces the digest
  length — but a hand-built node or a storage backend calling `restoreRoot` can
  reach them, and silently returning a wrong 33-byte digest would be a consensus
  fault rather than a local error.
- **`generateProofForOperations(operations)`** — clones the current tree and applies the given operations on the clone. Shape-invalid ops (±inf key, wrong key/value length, out-of-range delta) **throw** `AvlVerifyError` (propagated from `performOneOperation`); engine-level op failure (e.g. Insert on an existing key) returns `{ success: false }`. Success arm is `{ success: true, proof, digest }`. The original tree is NOT mutated. This is the primary entry point for producing proofs that will be verified by `verifyAvlBatch`.
- **Step-by-step equivalence.** Starting from a proof-cycle boundary, over operations that all succeed, `performOneOperation` × N followed by `generateProof()` produces the same bytes and digest as `generateProofForOperations` over the same list.
  - `generateProofForOperations` clones the *current* root and bails at the first failure.
  - `generateProof()` covers everything since the last cycle boundary.
  - The step route skips a failed operation.
- **`restoreRoot(root, height)`** - installs a storage-loaded root and height, then rebases the proof cycle: clears modified-node bookkeeping, accumulated directions, and any proof-cycle fail-stop mark, and sets `oldTopNode` to the restored root. Required after startup resume, snapshot bootstrap, or recovery rollback. Ports `restore_root` from the reference.

##### `removedNodes(): AvlNode[]`

Storage-GC support. Returns the nodes of the previous cycle's tree (leaves and
internals) whose labels are no longer reachable from the current root — the
rows a storage backend should delete. The returned set equals the exact set
difference {nodes reachable from the previous cycle's root} − {nodes whose
label is reachable from the current root}.

- **Ordering contract:** call after the batch's operations and BEFORE
  `generateProof()` / `restoreRoot()` — both rebase the cycle, after which
  this returns `[]` (same observable as the reference's cleared buffers).
  Implementers calling from inside `VersionedAVLStorage.update()` are correct
  by construction: `PersistentBatchAVLProver.generateProofAndUpdateStorage`
  runs `update` before `generateProof`.
- **Purity:** idempotent; mid-batch calls are allowed, return the diff as of
  the current tree, and do not perturb later calls. Order of returned nodes
  is unspecified — treat as a set.
- **Returned nodes are live tree objects** (`readonly` types, immutable
  engine): do not mutate; derive storage keys via the exported `label()`.
- **First-cycle sentinel:** the never-persisted sentinel leaf of a
  fresh-constructed prover is reported as removed on the first mutating
  cycle — reference parity (its constructor clears `is_new` via
  `tree.reset()`). Storage must tolerate deleting absent rows.
- **Invariant throws** (plain `Error`, not `AvlVerifyError`): a candidate or
  descent node without a key (label-only stub, or key-less internal) — both
  unreachable through this API's own operations, reachable only via an
  invariant-violating `restoreRoot` tree. A `LabelNode` encountered on the
  containsLabel descent (as opposed to a candidate) is fail-safe "present"
  and never reported removed.
  (One malformed-tree edge is deliberately wider than the reference: the
  descent-side key-less-internal throw fires in found-mode too, where the
  reference's `contains_recursive` recurses left without touching the key —
  both paths are reachable only through an invariant-violating `restoreRoot`
  tree, and a uniform throw beats a panic-or-recurse lottery there.)
- **Proof-cycle fail-stop:** throws a plain `Error` while the
  proof cycle is indeterminate (after an operation's engine run threw
  and left the fail-stop mark set). `restoreRoot()` clears the mark. See the
  `BatchAVLProver` bullet "Proof-cycle fail-stop" above.

##### removedNodes() divergences from the reference (deliberate)

| # | Divergence | Why safer / acceptable |
|---|---|---|
| 1 | Derived walk instead of collect-at-visit buffers | Output equals the true set difference; no engine callbacks; no silent-miss corruption class |
| 2 | Remove-then-reinsert an identical leaf in one cycle: Rust's "definite" buffer deletes a label still live in the final tree; we keep it | Matches the set-diff directly without requiring a storage-layer overlap guard (`ergo-node-rust` `state/src/storage.rs`) |
| 3 | Idempotent and mid-cycle-safe; Rust's repeat calls self-append, and a mid-cycle call permanently poisons the final answer (absent-at-midpoint `to_check` entries move to the definite buffer, never re-checked) | Pure derivation, snapshot semantics |
| 4 | No `collectChangedNodes` flag; Rust with `false` returns `[]` | Nothing to opt out of; superset behavior |
| 5 | Lookup-heavy cycles pay walk+contains cost where Rust skips Lookup visits at collection | Cost-only divergence; output identical (`[]` for lookup-only cycles) |

**Reference-parity notes (not divergences):** the never-persisted first-cycle
sentinel leaf is reported as removed by **both** implementations (Rust's
constructor clears `is_new` on it via `tree.reset()`); storage must tolerate
deleting absent rows.

Root installation is consolidated: `PersistentBatchAVLProver.rollback` and the `generateProofForOperations` clone install route through `restoreRoot`; the constructor deliberately keeps direct assignment (definite-assignment proof for the non-null `root`; no overridable-method-from-constructor; matches Rust's `new()`, which does not call `restore_root`).

`performOneOperation`'s `value` and `unauthenticatedLookup`'s return are defensive copies; mutating them cannot affect the tree. The batch functions' returned buffers (`results`, `newDigest`) are also safe to mutate because they alias only the verifier's internal reconstruction, which is unreachable after return. `BatchAVLVerifier` returns fresh copies of values and digests because its tree outlives each call. One uniform contract holds across every *method return* in the package: the returned buffer belongs to the caller. This does NOT extend to node *fields* (`node.key` / `node.value` / `LabelNode.label`) reached via the public `root` / `oldTopNode`, which are live buffers; see "Node immutability invariant" below.

#### `PersistentBatchAVLProver`

Wraps a `BatchAVLProver` with a `VersionedAVLStorage` implementation. On construction, it either rolls back to the stored version (if one exists) or generates an initial proof and writes the new version to storage. All tree-modifying operations are delegated to the inner `BatchAVLProver`; the storage layer is updated on each `generateProofAndUpdateStorage` call. `rollback` routes through `restoreRoot`, so it also clears the proof-cycle fail-stop. While the fail-stop mark is set, `generateProofAndUpdateStorage` throws, but it runs `storage.update` first and the inner `generateProof()` second, so whether the exception arrives before the backend writes depends on the backend: an `update` that calls `removedNodes()` before writing throws before any write, while one that writes first, or never calls it, has already written when the exception arrives (from `removedNodes()` inside `update`, or from `generateProof()` after `update` returns). After such a throw, call `rollback(version)` to a known-good version rather than trust storage.

#### `VersionedAVLStorage`

Interface for persistent tree storage. Consumers implement this for their storage backend (in-memory, redb, SQLite, etc.). The `update` method is called after operations are applied but before proof generation; `rollback` restores the tree to a prior version. No concrete implementation ships with the package.

## Failure model overview

The package enforces a strict two-tier failure model for verification outcomes. Separately, a plain `Error` is never a rejection: it signals, for example, an indeterminate instance, an invariant-violating tree, or an internal panic in `@noble/hashes`; see "Fail-stop after an engine throw" under `BatchAVLVerifier`, "Proof-cycle fail-stop" under `BatchAVLProver`, the invariant throws under `removedNodes()` and "Neighbor lookups", and invariant 3 below.

**Tier 1 — `AvlVerifyError` thrown (8 codes; programmer errors only)**

Checked at the verifier's public entry points before any `VerifierCore` state is constructed (the batch functions and `BatchAVLVerifier`'s constructor), per operation on `BatchAVLVerifier`, and on `BatchAVLProver.performOneOperation`. These indicate bugs in calling code, not in the proof data.

```ts
export class AvlVerifyError extends Error {
  readonly code: AvlVerifyErrorCode
}

export type AvlVerifyErrorCode =
  | 'invalid-config-key-length'          // config.keyLength <= 0
  | 'invalid-config-value-length'        // config.valueLengthOpt < 0 when set
  | 'invalid-config-max-ops'             // maxNumOperations < 0, or maxDeletes > maxNumOperations
  | 'invalid-starting-digest-length'     // startingDigest.length !== 33
  | 'operation-key-length-mismatch'      // op.key.length !== config.keyLength
  | 'operation-value-length-mismatch'    // op.value.length !== config.valueLengthOpt when fixed
  | 'operation-delta-out-of-range'       // UpdateLongBy.delta outside signed i64 range (verify.ts::validateOperationShape; same check at the prover boundary, batch-prover.ts::validateShape)
  | 'operation-key-out-of-bounds'        // op key <= -inf sentinel (0x00×kl) or >= +inf sentinel (0xFF×kl) — thrown by BatchAVLProver's operations and neighbor lookups
```

The prover checks −inf, then +inf, then key length, in reference order
(`authenticated_tree_ops.rs` entry requires). Because `compareBytes`
length-tiebreaks, a *short all-zero* key fires the −inf gate
(`operation-key-out-of-bounds`) while a short non-zero key fires the length
gate (`operation-key-length-mismatch`) — the same caller mistake surfaces
under two codes depending on byte content. Reference-faithful; do not
reorder. Naming: the code deliberately parallels the verifier's internal
`'key-out-of-bounds'` fail reason — same condition, different tier (prover
throws = programmer error; verifier fails-and-poisons = adversarial input,
the references' own asymmetry).

**Tier 2 - `AvlVerifyFailReason` taxonomy (11 reasons; exposed via `BatchAVLVerifier.getLastFailReason()`)**

Tracked by `VerifierCore.lastFailReason` and exposed through `BatchAVLVerifier.getLastFailReason()`. The type is exported; the stateless batch functions return a bare `null`.

Eight reasons are produced somewhere. Three are never produced and stay in the union for stability:
- `'tree-poisoned'`: it is assigned only through `??=`, and every `root = null` site also sets its own reason, so the `??=` never assigns and a poisoned verifier keeps its first reason.
- `'empty-tree'`: it has no assignment site.
- `'operation-required-but-not-allowed'`: reserved.

```ts
type AvlVerifyFailReason =
  | 'proof-truncated'                    // OOB read during tree decode
  | 'proof-malformed'                    // invalid token byte, stack underflow, balance byte invalid, leaf value length > 4 MiB or > remaining proof (scrypto PR #117)
  | 'digest-mismatch'                    // reconstructed root.label !== startingDigest[0..32]
  | 'directions-exhausted'               // direction/replay bit read ran past proof.length
  | 'leaf-key-out-of-order'              // key below leaf.key, or above leaf.key and at or above leaf.nextLeafKey
  | 'max-nodes-exceeded'                 // node count crossed the KMZ17 DoS bound
  | 'operation-precondition-failed'      // updateFn rejected (Insert on existing, Update on absent, etc.)
  | 'key-out-of-bounds'                  // op key not STRICTLY inside the ±inf sentinels (0x00×kl / 0xFF×kl)
  | 'tree-poisoned'                      // never produced: a poisoned verifier keeps its first reason
  | 'empty-tree'                         // never produced: no assignment site
  | 'operation-required-but-not-allowed' // reserved for ABI stability (currently unreachable)
```

**Invariants on the boundary:**

1. Shape validation is comprehensive at the public entry points (the batch functions, `BatchAVLVerifier`'s constructor, and each `BatchAVLVerifier` operation). After construction, `VerifierCore` trusts shapes and operates on bytes, with one reference-mandated exception: the engine enforces the two strict ±inf bounds per op (`ensure!(key > -inf)`, `ensure!(key < +inf)` - `authenticated_tree_ops.rs:267-268` @568e7c3; scrypto's identical requires). An out-of-bounds key is a Tier-2 verification failure (`'key-out-of-bounds'`, fail-and-poison), not a thrown shape error. The third entry check (key length) remains a Tier-1 wrapper throw (`'operation-key-length-mismatch'`); on the Ergo consensus path, `@ergots/ergoscript`'s `savltree` pre-scans op shapes (`keyShapeBad`/`firstShapeBadOpIndex`) and matches the JVM per-op failure index and charging.
2. No throws from inside `VerifierCore` to the consumer. Verification failures set `root = null` (tree poisoned) and `performOneOperation` returns `{ failed: true }` on this and every subsequent call. One engine-level exception (stack exhaustion on a pathologically deep proof) is carved out under "No throws on verification failures" below and leaves a `BatchAVLVerifier` indeterminate (see "Fail-stop after an engine throw").
3. Internal panics from `@noble/hashes` bubble as plain `Error` - those are contract violations inside a dependency, not consumer-input issues.

## Extension surface

The extension surface lets a downstream verifier share this package's engine without copying its code. **Not Ergo consensus:** a subclass is for a downstream verifier (such as `@dagsocial/avltree`, which implements neighbor-reporting and strict-consumption checks outside this package), never for an Ergo validation path.

Exports:

- `VerifierCore` — the shipped engine class, subclassable from outside.
  Members `state` and `buildCallbacks(onLeaf?)` are `protected`; so is
  `perform(op, onLeaf?)`, which returns `Uint8Array | null | { failed: true }`
  (the old value, `null` for absent, or a verification failure that poisoned
  the verifier). The constructor calls no overridable method, so a subclass's
  fields are safe to initialize after `super()` returns.
- `BatchAVLProver` — `perform(op, onLeaf?, method?)`, `assertCycleUsable(method)`,
  `cycleIndeterminate` and `validateKey(key)` are `protected`. The existing
  public `root` getter serves the subclass's root read. A subclass's recorded
  entry point names itself in `method` (a plain `string`), so the fail-stop
  error points at the right call.
- `AvlTreeOpsCallbacks`, `LeafCallback`, `KeyMatchesResult` — callback types,
  for a subclass that reads or wraps the engine's callbacks. `LeafCallback`
  is `(leaf: LeafNode, matches: boolean) => void`.
- `validateConfig`, `validateOperationShape`, `validateStartingDigest` — the
  shipped validators, exported so a subclass's constructor and
  `performOneOperation`-of-its-own can enforce the same shapes.
- `compareBytes(a, b)` — the lexicographic byte comparator the engine uses.
- `negInfKey(keyLength)`, `posInfKey(keyLength)` — sentinel-key helpers:
  fresh buffers of `keyLength` zero or `0xff` bytes, matching the engine's
  ±inf gate. Every valid key sorts strictly between the two.

The exports listed above form the package's extension surface; `packages/avltree/src/index.ts` defines the complete public surface.

### Lazy-node access invariant

The prover and the verifier engine read a node's children (`left`, `right`)
through plain property access, and only when descending into or labeling
that node. An unvisited sibling's `left` / `right` is not read. Other
fields the engine does read — `kind`, `key`, `balance`, `labelCache` — on
any node it touches, including an unvisited sibling that gets labeled.

A caller may back a tree with nodes whose `left` and `right` are getters
that materialize on first access, provided unvisited siblings carry a
precomputed label (via `labelCache` or a `LabelNode` stub). All public
lookups, neighbor lookups, inserts and removes produce byte-identical
proofs and digests to a fully loaded tree.

Pinned by `test/lazy-node-access.test.ts`, which drives a 2 000-leaf tree
backed by a Variant-A loader (65-byte keys, 40-byte values, lazy children,
preset `labelCache`) through five workloads — one present-key Lookup, one
absent-key Lookup, one neighbor Lookup, a 513-neighbor-lookup page, and an
insert + remove pair — asserting proof + digest byte equality against a
fully loaded reference prover for each, and bounding the single-key
materialization at `height * 2 + 10` rows.

## Cross-cutting guarantees

- **Determinism.** All functions are pure: no I/O, no clock, no PRNG, no `globalThis` reads. Same inputs always produce the same output. Byte-equality with `ergo_avltree_rust` is the load-bearing invariant; every fixture in the corpus asserts it.
- **Synchronous.** No async surface. Verification hits blake2b-256 in tight inner loops; an async boundary would only add overhead without enabling concurrency.
- **No throws on verification failures.** `verifyAvlBatch` / `verifyAvlLookup` return `null` on verification failure; throws indicate programmer errors only. `label()` labels internal subtrees iteratively via `labelSubtree` (an explicit heap stack mirroring `Node::label_subtree`, `batch_node.rs:130-157` @568e7c3), so deep proof spines decode and digest-check without stack overflow (`verifier-adversarial-recursion.test.ts`, `label-deep-spine.test.ts`). One engine-level carve-out exists: `modifyHelper` / `deleteHelper` per-operation descent (`modify.ts` / `delete.ts`) and prover walks (`containsLabel`, `packTree`, `deepCloneNode`, `lookupWalk`, `removedNodes`) are recursive, so a pathologically deep proof combined with a deep operation descent can still exhaust the JS call stack and escape as `RangeError`. Both references share this per-operation recursion exposure (Rust's iterative fix is label-only; JVM scrypto's `scala.util.Try` does not catch `StackOverflowError`, and script evaluation sets no `maxNumOperations`), so adding a TS-only node cap would risk an accept/reject fork. Callers processing untrusted proofs can set `config.maxNumOperations` (enforcing a pre-reconstruction node bound) or catch `RangeError` as an **indeterminate** error (abort or propagate, never treat as invalid proof). `BatchAVLVerifier` enters fail-stop after an escaping `RangeError`: subsequent operations and `digest()` throw, while `getLastFailReason()` remains readable.
- **Browser-compat.** Runtime support: Node >= 20, evergreen browsers with native ESM. Never `Buffer`. Never `globalThis.crypto`. No `process`, `fs`, `path`, `os`, or `node:*` imports in `packages/avltree/src/`. Hashing via `@noble/hashes@2.5.0` only.
- **ESM-only.** Bundle deliberately omits CJS entry points.
- **No top-level await** in published code.
- **No WASM** direct or transitive. The all-TS approach is this project's identity.
- **`bigint` for `UpdateLongBy.delta`.** Represents a signed 64-bit integer (i64 equivalent). Browsers support `bigint` natively since 2020; no polyfill ships.

## Test corpus

Test suites run under both `node` and `jsdom` via Vitest:

1. **Per-component fixture tests** (`verify-batch.test.ts`, `verify-lookup.test.ts`, `operations.test.ts`, `proof-decode.test.ts`): per-Operation-variant coverage with byte-equality on `newDigest` and per-op `results[]`.
2. **Bulk corpus** (`corpus.test.ts`): 50 fixtures across all 8 Operation variants asserting byte-equality against `ergo_avltree_rust` across varied tree shapes, multi-op batches, edge cases, config variations, and malformed inputs.
3. **Mutation testing** (`mutation.test.ts`): single-byte flips at varied offsets (>= 90% kill rate per Operation variant per fixture); each mutation either fails verification (`null`) or falls in an explicitly documented padding region.
4. **Adversarial rejection** (`verifier-adversarial-rotation.test.ts`, `verifier-adversarial-recursion.test.ts`, `verifier-adversarial-i64-overflow.test.ts`): crafted proofs covering double-rotation non-internal grandchildren (clean `null`, no throw), 100,000-level deep spines (iterative `labelSubtree` returns clean `null`), and `UpdateLongBy` i64 overflow (`Math.addExact` semantics).
5. **Prover, verifier, and surface suites**: `node-key-ownership.test.ts`, `prover-failure-state.test.ts`, `batch-avl-verifier.test.ts`, `proof-routes.test.ts`, `serialize-keylength-65.test.ts`, `public-surface-0.5.test.ts`, `public-surface-0.7.test.ts`, and `lazy-node-access.test.ts` (2,000-leaf lazy-getter tree bounding single-key materialization at `height * 2 + 10` rows).
6. **Removed-nodes corpus** (`removed-nodes/`): 7 Rust-emitted `removedNodes()` label-set vectors (emitter source in `EMITTER.rs`, generated against `ergo_avltree_rust` `568e7c3`).

## Coverage

All 8 `Operation` variants are implemented and covered by fixtures:

| Variant | Leaf-match behavior | Leaf-gap behavior |
|---|---|---|
| `Lookup` | return old value; no structural change | return null; no structural change |
| `UnknownModification` | return old value; no structural change | return null; no structural change |
| `Insert` | fail (`key-already-exists`) | split leaf; heightDelta = +1 |
| `Update` | replace value; no height change | fail (`key-not-found`) |
| `InsertOrUpdate` | replace value (match path) | split leaf (gap path) |
| `UpdateLongBy` | add delta to i64 (a sum overflowing i64 fails the op — JVM `addExact` semantics); result=0 → delete | insert with delta (positive) or fail (negative) |
| `Remove` | signal `needsDelete`; delete pass | fail (`key-not-found`) |
| `RemoveIfExists` | signal `needsDelete`; delete pass | no-op (absent key; no change) |

**Documented JVM divergence - `UnknownModification`.**
scrypto 3.0.0 models this op as a case *object* (`key()` returns a static
zero-length array; `updateFn` is `old => Success(old)`), so on the JVM the
caller's key never reaches it, the zero-length key fails `key > -inf`, and the
op always poisons the verifier. ergots follows the `ergo_avltree_rust` model
instead: keyed and Lookup-equivalent (table above). Nothing in scrypto 3.0.0
constructs the object, it has no wire encoding, and sigmastate never references
it, so the divergence is not script-consensus-reachable. SANTA's `authds` tier
tracks this known divergence in `docs/findings/authds-unknownmodification-jvm-vs-rust.md`.

Prover support: `BatchAVLProver` and `PersistentBatchAVLProver` share the same mutation engine (`modify.ts` / `delete.ts`) with the verifier through `AvlTreeOpsCallbacks`. Prover and `removedNodes()` corpora are generated by `test/fixtures/prover/EMITTER.rs` and `test/fixtures/removed-nodes/EMITTER.rs` against `ergo_avltree_rust` at pin `568e7c3`.

## Source mapping to `ergo_avltree_rust`

Pinned at [`ergo_avltree_rust`](https://github.com/ergoplatform/ergo_avltree_rust) commit `568e7c3` (upstream PRs #10/#11/#13 included).

| Rust function (file:lines) | TS function(s) (file) | Note |
|---|---|---|
| `batch_avl_verifier.rs::BatchAVLVerifier::new` (59-77 @568e7c3) | `VerifierCore` constructor (`batch-verifier.ts`) | 1:1 port; proof-decode delegated to `parseProofPackedTree` |
| `batch_avl_verifier.rs::reconstruct_tree` (80-181 @568e7c3) | `parseProofPackedTree` (`proof-decode.ts`) | 1:1 port; bounds-checks added (TS OOB returns undefined, not panic); token constants from `batch_node.rs:14-16` @568e7c3; max-nodes DoS formula from `batch_avl_verifier.rs:86-109` @568e7c3 |
| `batch_avl_verifier.rs::perform_one_operation` (195-210 @568e7c3) | `VerifierCore.performOneOperation` -> protected `perform` (`batch-verifier.ts`) | 1:1 port plus orchestration from `authenticated_tree_ops.rs::return_result_of_one_operation` (261-288 @568e7c3); `needsDelete` two-phase dispatch; height bookkeeping; strict ±inf bounds `ensure!`s (`:267-268`) fail and poison (`'key-out-of-bounds'`), while key-length mismatch (`:269`) remains a wrapper throw |
| `batch_avl_verifier.rs::next_direction_is_left` (230-241 @568e7c3) | `nextDirectionIsLeft` (`tree-traversal.ts`) | 1:1 port; LSB-first bit indexing (`1 << (i & 7)`) confirmed |
| `batch_avl_verifier.rs::key_matches_leaf` (251-265 @568e7c3) | `keyMatchesLeaf` (`tree-traversal.ts`) | 1:1 port; returns discriminated-union result instead of throwing on out-of-order |
| `batch_avl_verifier.rs::replay_comparison` (277-289 @568e7c3) | `replayComparison` (`tree-traversal.ts`) | 1:1 port; three-way return (-1/0/1); advances `state.replayIndex` |
| `authenticated_tree_ops.rs::double_left_rotate` (156-198 @568e7c3) | `doubleLeftRotate` (`rotation.ts`) | 1:1 port; fresh `newInternal` allocations instead of Rc<RefCell> in-place update (labelCache invariant). Its two `TypeError` preconditions (`node.right`, `node.right.left`) are a PROVER-side programmer-error backstop only: both verifier call sites (`delete.ts::rebalanceShrinkLeft`, `modify.ts::rotateRightDescent`) guard both operands ahead of the call, so neither throw is reachable from `verifyAvlBatch` |
| `authenticated_tree_ops.rs::double_right_rotate` (205-240 @568e7c3) | `doubleRightRotate` (`rotation.ts`) | 1:1 port (mirror); same allocation policy; same backstop-only status for its `node.left` / `node.left.right` preconditions (guarded by `delete.ts::rebalanceShrinkRight` and `modify.ts::rotateLeftDescent`) |
| `authenticated_tree_ops.rs::modify_helper` (302-431 @568e7c3) | `modifyHelper` + `handleLeafNode` + `handleLeafMatch` + `handleLeafGap` + `handleInternalNode` + `addNode` + `rebalanceLeftDescent` + `rebalanceRightDescent` + `rotateLeftDescent` + `rotateRightDescent` (`modify.ts`) | Decomposed into 10 helpers; `needsDelete` signal for two-phase dispatch; handles Lookup/UnknownModification/Insert/Update/InsertOrUpdate/UpdateLongBy (`Remove`/`RemoveIfExists` live in `delete.ts`). `rotateLeftDescent` / `rotateRightDescent` guard the promoted grandchild (`newLeftm.right` / `newRightm.left`) and return `proof-malformed`, matching `double_left_rotate` / `double_right_rotate` (`authenticated_tree_ops.rs:171-175,215-219` @568e7c3) |
| `authenticated_tree_ops.rs::add_node` (245-259 @568e7c3) | `addNode` (`modify.ts`) | 1:1 port; splits the leaf-gap into (modifiedOriginal, newLeaf) under a new InternalNode with balance=0 |
| `authenticated_tree_ops.rs::delete_helper` (492-699 @568e7c3) | `deleteHelper` + `deleteInner` + `tryEasyDeleteRightLeaf` + `tryEasyDeleteLeftLeaf` + `hardDeleteLeftDescent` + `hardDeleteRightDescent` + `rebalanceShrinkLeft` + `rebalanceShrinkRight` (`delete.ts`) | Decomposed into 8 helpers; `saved_node` out-param emulated via `SavedNodeRef` (`{ node: LeafNode \| null }`); second-pass deletion via `replayComparison`. `rebalanceShrinkLeft` / `rebalanceShrinkRight` guard both child and promoted grandchild (`rootRight.left` / `rootLeft.right`) and return `proof-malformed`, matching `ergo_avltree_rust` `@568e7c3` |
| `authenticated_tree_ops.rs::change_next_leaf_key_of_max_node` (446-461 @568e7c3) | `changeNextLeafKeyOfMaxNode` (`delete.ts`) | 1:1 port; traverses rightmost path to update `nextLeafKey` of the max node |
| `authenticated_tree_ops.rs::change_key_and_value_of_min_node` (463-479 @568e7c3) | `changeKeyAndValueOfMinNode` (`delete.ts`) | 1:1 port; traverses leftmost path to promote in-order successor |
| `authenticated_tree_ops.rs::digest` (133-149 @568e7c3) | `VerifierCore.digest()` (`batch-verifier.ts`) | 1:1 port; returns 32-byte root label `||` 1-byte height; height clamped to u8 via `& 0xff` |
| `batch_node.rs::Node::label` (83-121 @568e7c3) + `Node::get_label` / `Node::label_subtree` (79-81, 130-157 @568e7c3) | `label` + `cachedLabel` + `labelSubtree` (`node.ts`) | Dispatch on `node.kind`: `LeafNode` = `0x00 \|\| key \|\| value \|\| nextLeafKey`; `InternalNode` = `0x01 \|\| balance \|\| leftLabel \|\| rightLabel` (balance precedes child labels per `batch_node.rs:111-114`); `LabelNode` returns stored label directly. Internal children are labeled iteratively via `labelSubtree` before reading via `cachedLabel` |
| `batch_node.rs::LeafNode::new` (347-353 @568e7c3) | `newLeaf` (`node.ts`) | 1:1 port; defensive copies on all byte args |
| `batch_node.rs::InternalNode::new` (277-284 @568e7c3) | `newInternal` (`node.ts`) | 1:1 port; children kept by reference; `key` defensively copied |
| `batch_node.rs::Node::new_label` (211-216 @568e7c3) | `newLabel` (`node.ts`) | 1:1 port; defensive copy; RangeError if label !== 32 bytes |
| `batch_node.rs::AVLTree::pack` (655-680 @568e7c3) | `serializeNode` (`serialize.ts`) | 1:1 port dispatch on leaf/internal; throws `RangeError` instead of Rust's panic on a `LabelOnly` node; adds key-length, child-label-length, and balance checks the reference does not perform (deliberate divergence — see "Storage codec" below) |
| `batch_node.rs::AVLTree::unpack` (682-715 @568e7c3) | `deserializeNode` (`serialize.ts`) | 1:1 port dispatch on `INTERNAL_NODE_PREFIX`/`LEAF_NODE_PREFIX`; children decode as `LabelNode` stubs via `newLabel`, mirroring Rust's `new_label_persisted`; adds a balance-range check the reference does not perform (deliberate divergence) |
| `operation.rs::Operation` enum (13-22 @568e7c3) | `Operation` discriminated union (`operation.ts`) | Rust `KeyValue { key, value }` and `KeyDelta { key, delta }` structs flattened inline on variants — TS-idiomatic; intentional structural divergence |
| `operation.rs::Operation::update_fn` (64-115 @568e7c3) | `updateFn` (`operation.ts`) | 1:1 port (`modifyHelper` short-circuits `Lookup` before calling `updateFn`). `UpdateLongBy` checks signed i64 overflow (`'result-out-of-i64-range'`), matching `checked_add` (`operation.rs:103` @568e7c3) and JVM scrypto `Math.addExact` |
| `operation.rs::ADKey / ADValue / ADDigest` type aliases (7-9 @568e7c3) | `ADKey / ADValue` type aliases (`types.ts`); 33-byte digests flow as `Uint8Array` | Documentation-only aliases on `Uint8Array` |
| (TS-only) | `verifyAvlBatch` + `verifyAvlLookup` (`verify.ts`) | Public functional wrappers over `verifyAvlBatchPartial` adding shape validation (7 of 8 `AvlVerifyError` codes; `operation-key-out-of-bounds` is prover-only) and clean `null`-on-failure returns |
| (TS-only) | `verifyAvlBatchPartial` (`verify.ts`) | Partial-success variant wrapping `VerifierCore.performOneOperation` with pre-op `digest()` snapshots to return state after the last successful op; backs `@ergots/ergoscript`'s V3+ `SAvlTree.insert`/`update` handlers |
| (TS-only) | `AvlVerifyError` class + `AvlVerifyErrorCode` type (`errors.ts`) | Programmer-error throws (8 codes); Rust uses `anyhow::Result` throughout |
| (TS-only) | `AvlVerifyFailReason` type (`errors.ts`) | Verification-failure taxonomy (11 reasons, three never produced); tracked on `VerifierCore.lastFailReason` and exposed via `BatchAVLVerifier.getLastFailReason()` |
| `batch_avl_prover.rs::BatchAVLProver::removed_nodes` (146-153 @568e7c3) | `removedNodes()` (`batch-prover.ts`) | Output-contract port (derived walk over the immutable old tree). Same output, safer on remove-then-reinsert (see divergence table) |
| `batch_node.rs::AVLTree::contains` + `contains_recursive` (519-525, 535-607 @568e7c3) | `containsLabel` (module-level, `batch-prover.ts`) | Behavioral port: descend current tree by candidate key, label-compare each node, `LabelNode` -> fail-safe present; key-less candidate throws |
| `batch_avl_verifier.rs::BatchAVLVerifier`, public face (`new` 59-77, `perform_one_operation` 195-210; trait `digest`, `authenticated_tree_ops.rs:133-149` @568e7c3) | `BatchAVLVerifier` (`verify.ts`) | Thin wrapper over `VerifierCore`: validation, defensive copies, and engine-throw fail-stop. Bad proofs poison from construction (as in scrypto 3.0.0) while shape errors throw |
| `batch_avl_prover.rs::perform_one_operation` (120-141 @568e7c3) | `BatchAVLProver.performOneOperation` -> protected `perform` + `validateShape` / `validateKey` + `runOperation` (`batch-prover.ts`) | Deliberate safety hardenings: `found` cleared at each operation entry, proof-cycle fail-stop after engine throws, and key-less internal node throws in found mode too |

## Node types and constructors

```ts
export type AvlNode = LeafNode | InternalNode | LabelNode

export interface LeafNode {
  readonly kind: 'leaf'
  readonly key: ADKey
  readonly value: ADValue
  readonly nextLeafKey: ADKey
  labelCache: Uint8Array | null
}

export interface InternalNode {
  readonly kind: 'internal'
  readonly key?: Uint8Array
  readonly left: AvlNode
  readonly right: AvlNode
  readonly balance: Balance
  labelCache: Uint8Array | null
}

export interface LabelNode {
  readonly kind: 'label'
  readonly label: Uint8Array
}

export type Balance = -1 | 0 | 1

function newLeaf(key: ADKey, value: ADValue, nextLeafKey: ADKey): LeafNode
function newInternal(left: AvlNode, right: AvlNode, balance: Balance, key?: Uint8Array): InternalNode
function newLabel(label: Uint8Array): LabelNode
function label(node: AvlNode): Uint8Array
```

Ported from `ergo_avltree_rust`'s `batch_node.rs::Node` enum plus the
`LeafNode`/`InternalNode`/`LabelOnly` structs and `Node::label()`.

- **`AvlNode`** is a discriminated union on `kind`. `LeafNode` holds a real
  key/value/next-leaf-key triple. `InternalNode` holds `left`/`right` children
  (each an `AvlNode`) and an AVL `balance`. `LabelNode` is a stub carrying only
  a 32-byte digest — it stands in for a subtree the holder doesn't have full
  data for (e.g. a proof-decoded sibling, or one of a `deserializeNode`d
  internal node's children; see "Storage codec" below).
- **`InternalNode.key`** is optional: the shared prover/verifier engine
  (`modify.ts`/`delete.ts`) sets it on every `newInternal` call it makes, but
  `proof-decode.ts` reconstructs verifier-only internal nodes without one. All
  data fields on all three node kinds are `readonly`; `labelCache` stays
  mutable (lazy memo). `readonly` prevents *reassignment*, not buffer
  mutation — the aliasing hole is closed by the defensive copies above, not by
  `readonly`.
- **`LeafNode`** fields `key`, `value`, `nextLeafKey`, and `kind` are all
  `readonly`; only `labelCache` is mutable.
- **`Balance`** is the literal union `-1 | 0 | 1`. Rust's equivalent
  (`batch_node.rs`'s `pub type Balance = i8`) is an unchecked `i8`; see
  "Deliberate divergences from the reference" in the Storage codec section for
  why the TS type is narrower.
- **`newLeaf(key, value, nextLeafKey)`** — constructs a `LeafNode`. Defensively
  copies all three byte arguments so caller-side mutation can't corrupt the
  node or invalidate an already-computed label.
- **`newInternal(left, right, balance, key?)`** - constructs an `InternalNode`.
  `key` is optional (see above) and defensively copied with `new Uint8Array(key)`
  when given. `left` and `right` are stored by reference.
- **`newLabel(label)`** — constructs a `LabelNode`. Defensively copies `label`.
  **Throws `RangeError`** if `label.length !== 32`.
- **`label(node)`** — returns the node's 32-byte blake2b-256 digest.
  `LabelNode` returns its stored digest directly. `LeafNode`/`InternalNode`
  compute `blake2b256(0x00 || key || value || nextLeafKey)` or
  `blake2b256(0x01 || balance || label(left) || label(right))` respectively
  (balance precedes the child labels), **memoise the result into
  `labelCache`**, and return a defensive copy — the cache itself is never
  handed out directly, so callers cannot corrupt it. A cache hit skips
  recomputation and still returns a fresh copy.

**Node immutability invariant.** Nodes are never mutated after construction —
every operation on the tree builds new nodes via `newLeaf` / `newInternal` /
`newLabel`. The single exception is `labelCache`, a memo of a pure function of
otherwise-immutable fields. Consumers must not mutate a node obtained from this
package; doing so invalidates cached labels on every ancestor and silently
corrupts subsequent digests and proofs.

## Storage codec

```ts
serializeNode(node: AvlNode, config: AvlTreeConfig): Uint8Array
deserializeNode(bytes: Uint8Array, config: AvlTreeConfig): AvlNode
```

Byte-identical to `ergo_avltree_rust`'s `AVLTree::pack` (`batch_node.rs:655-680` @568e7c3)
and `AVLTree::unpack` (`batch_node.rs:682-715` @568e7c3) for well-formed input — four
checks are intentionally stricter than the reference; see "Deliberate
divergences from the reference" below. Only `config.keyLength` and
`config.valueLengthOpt` are read; `maxNumOperations` and `maxDeletes` are
ignored.

**Format.** Big-endian.

```
internal: 0x00 || balance(i8, 1B) || key(keyLength) || leftLabel(32) || rightLabel(32)
leaf:     0x01 || key(keyLength) || [valueLen(u32) iff valueLengthOpt === null] || value || nextLeafKey(keyLength)
```

- **Precondition (throws `RangeError`):** on encode — `node.kind !== 'label'`
  (label stubs are not storable, matching Rust, which panics); for an internal
  node, `node.key !== undefined`; every key-position field is exactly
  `config.keyLength` bytes; each child label is exactly 32 bytes; the balance
  is an integer, one of `-1 | 0 | 1`; when `valueLengthOpt` is non-null, the
  leaf value is exactly that many bytes. On decode — input is long enough for
  every field, the leading tag is `0x00` or `0x01`, and the balance byte
  decodes to `-1 | 0 | 1`. Four of these checks are stricter than the
  reference — see "Deliberate divergences from the reference" immediately
  below.
- **Deliberate divergences from the reference.** Four checks are stricter
  than `ergo_avltree_rust`, which performs none of them — three on encode,
  one on decode:
  - **Key length (encode).** Rust's `pack` writes the key without checking
    its length, producing a record whose every subsequent field mis-parses
    on read; we reject at write time instead.
  - **Child label length (encode).** Rust's child-label field is `Digest32`
    (`operation.rs`'s `pub type Digest32 = [u8; DIGEST_LENGTH]`), a
    fixed-size array — the type itself makes any other length
    unrepresentable, so `pack` has nothing to check. Our equivalent is a
    plain `Uint8Array`, which carries no length in its type: a hand-built
    `LabelNode` object literal such as `{ kind: 'label', label: new
    Uint8Array(16) }` type-checks with no cast. Left unguarded,
    `serializeNode` would write an undersized digest into the fixed 32-byte
    slot with no padding, silently producing a record that decodes back as a
    different node.
  - **Balance (encode).** Rust's `Balance` is a bare `i8` (`batch_node.rs`'s
    `pub type Balance = i8`), and `pack` writes it with `put_i8`
    unconditionally — every `i8` bit pattern is a valid `i8`, so there is
    nothing to check. Our `Balance` is the narrower numeric union
    `-1 | 0 | 1`, and — like the label case above — a hand-built
    `InternalNode` can set `balance` to anything a plain `number` allows: out
    of `{-1, 0, 1}`, fractional, or `NaN`, all with no cast. Range alone is
    not a sufficient guard: `NaN < -1` and `NaN > 1` are both false, and
    fractional values such as `0.5` sit inside `[-1, 1]` too, so the encode
    check additionally requires the value to be an integer. Left unguarded, a
    fractional or `NaN` balance silently truncates to byte `0x00` when
    written (the pack step's `& 0xff` coercion maps both to 0).
  - **Balance range (decode).** Rust's `unpack` reads the byte as a bare
    `i8` and accepts it unconditionally; our `Balance` union is narrower, and
    admitting an out-of-range decoded value would be a type lie that
    silently corrupts every ancestor label.

  None of the four checks alters the bytes produced for valid input, so the
  format itself remains byte-identical to the reference.
- **Postcondition:** `deserializeNode(serializeNode(n, c), c)` reproduces `n`,
  except that an internal node's children come back as `LabelNode` stubs
  carrying the encoded digests — the parent record stores child *labels*, not
  child subtrees. This mirrors Rust's `unpack`, which builds the internal node
  via `InternalNode::new_persisted(key, &Node::new_label_persisted(&left),
  &Node::new_label_persisted(&right), balance)` — `new_label_persisted` builds
  each *child* as a label-only stub, while `new_persisted` builds the internal
  node itself. The `_persisted` family additionally marks the node `is_new =
  false` so a later in-place `update()` takes Rust's copy-on-write branch
  instead of mutating a node shared with `oldTopNode`; the TS port has no
  `is_new` concept since its engine is fully immutable. Storage backends relink
  real children by label lookup.
- **Invariant:** no I/O, no clock, no PRNG. Encoding an internal node memoises
  child labels into `labelCache` as a side effect, matching Rust's
  `borrow_mut().label()`.
- **Not self-describing.** Key and value lengths come from `config`, so a
  writer/reader config mismatch is not generally detectable (same as Rust). The
  fixed-value-length check catches the common case.

## Cross-references

- [`facts/ergoscript-eval.md`](./ergoscript-eval.md) - upstream consumer (`SAvlTree.*` method handlers)
- [`CLAUDE.md`](../CLAUDE.md) - workspace conventions and rules
- [`ergo_avltree_rust`](https://github.com/ergoplatform/ergo_avltree_rust) - Rust reference implementation at pin `568e7c3` (verifier and prover)
- KMZ16 paper: <https://eprint.iacr.org/2016/994> - AVL+ authenticated dictionary; KMZ17 Appendix B documents leaf matching and absent-key successor bounds (`keyMatchesLeaf`)
