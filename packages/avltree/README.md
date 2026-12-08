# @ergots/avltree

Pure-TypeScript AVL+ authenticated dictionary verifier and prover. Runs in evergreen browsers and Node.js >= 20.19.0 with no WASM and no `Buffer`. ESM only.

- **Verifier:** `verifyAvlBatch`, `verifyAvlBatchPartial`, `verifyAvlLookup`, and `BatchAVLVerifier` reconstruct the authenticated tree from a starting 33-byte digest and serialized AD proof, check leaf hashes, and return the resulting 33-byte digest and old values (or `null` / failure reason on invalid proofs).
- **Prover:** `BatchAVLProver` applies authenticated operations in memory and produces serialized AD proofs byte-identical to `ergo_avltree_rust` and the JVM `scrypto` reference. `PersistentBatchAVLProver` wraps the prover with versioned storage and rollback via the `VersionedAVLStorage` interface.

## Install

```bash
npm install @ergots/avltree
```

## Usage

### Batch verification

```ts
import { BatchAVLProver, verifyAvlBatch, type AvlTreeConfig } from '@ergots/avltree';

const config: AvlTreeConfig = { keyLength: 32, valueLengthOpt: null };
const key = new Uint8Array(32).fill(0x42); // valid keys lie strictly between all-0x00 and all-0xFF
const ops = [
  { tag: 'Lookup' as const, key },
  { tag: 'Insert' as const, key, value: new Uint8Array([0x01, 0x02, 0x03]) },
];

const prover = new BatchAVLProver(config.keyLength, config.valueLengthOpt);
const startingDigest = prover.digest(); // 33-byte starting digest (32-byte root label + 1-byte height)
const batch = prover.generateProofForOperations(ops);

if (batch.success) {
  const result = verifyAvlBatch(startingDigest, batch.proof, config, ops);
  if (result !== null) {
    console.log(result.newDigest); // 33-byte Uint8Array matching batch.digest
    console.log(result.results);   // (Uint8Array | null)[]
  }
}
```

### Step-by-step verification

`BatchAVLVerifier` executes operations one at a time against a single proof:

```ts
import { BatchAVLVerifier } from '@ergots/avltree';

const verifier = new BatchAVLVerifier(startingDigest, proof, config);
const res = verifier.performOneOperation({ tag: 'Lookup', key });
if (!res.success) {
  throw new Error(`proof rejected: ${verifier.getLastFailReason()}`);
}
console.log(res.value); // old value at key, or null if absent
```

A `{ success: false }` result poisons the verifier instance, and the prover omits failed operations from its proof. Treat any operation failure as fatal to the batch.

### Prover

```ts
import { BatchAVLProver } from '@ergots/avltree';

const prover = new BatchAVLProver(32, null); // 32-byte keys, variable-length values

prover.performOneOperation({
  tag: 'Insert',
  key: new Uint8Array(32).fill(0x42),
  value: new Uint8Array([1, 2, 3, 4]),
});

const proof = prover.generateProof();
const digest = prover.digest(); // 33 bytes
const current = prover.unauthenticatedLookup(new Uint8Array(32).fill(0x42));
```

### Node storage codec and garbage collection

`serializeNode` and `deserializeNode` encode single tree nodes for persistence. Internal nodes store child labels rather than subtrees, so `deserializeNode` returns internal nodes with `LabelNode` stubs. Relink children by label lookup after loading, then call `BatchAVLProver.restoreRoot(root, height)`.

```ts
import { serializeNode, label, type AvlNode, type AvlTreeConfig } from '@ergots/avltree';

export function store(
  node: AvlNode,
  config: AvlTreeConfig,
  write: (key: Uint8Array, value: Uint8Array) => void,
) {
  write(label(node), serializeNode(node, config));
}
```

`BatchAVLProver.removedNodes()` returns nodes from the previous cycle whose labels are no longer reachable from the current root. Call it after applying a batch and before `generateProof()` or `restoreRoot()`. `PersistentBatchAVLProver.generateProofAndUpdateStorage()` enforces this order automatically.

### Extension surface

`VerifierCore` and `BatchAVLProver` expose `protected` engine state and callbacks alongside shape validators, `compareBytes`, `negInfKey(keyLength)`, and `posInfKey(keyLength)` so downstream packages can build custom verifiers.

Downstream verifiers such as `@dagsocial/avltree` build neighbor-reporting lookups and strict proof consumption on top of this surface. The engine only reads a node's `left` and `right` children when descending into or labeling that node, allowing lazy child getters backed by storage.

## Browser compatibility

Runs unchanged in evergreen browsers and Node.js >= 20.19.0. Pure and synchronous: no `Buffer`, no `node:*` imports, no I/O, no clock, and no WASM.

## Out of scope

- **Script cost accounting.** Ergo per-operation AVL+ cost charges live in `@ergots/ergoscript`.
- **Concrete storage backends.** Consumers implement `VersionedAVLStorage` for their chosen store (IndexedDB, SQLite, redb, etc.).
- **Protocol validation.** The verifier checks proof integrity and digest transitions, not Ergo transaction rules.

## Documentation

- [`API.md`](./API.md): Complete export reference, signatures, error codes, and storage codec layout.
- [`facts/avltree.md`](../../facts/avltree.md): Interface contract and reference mapping.

## License

MIT
