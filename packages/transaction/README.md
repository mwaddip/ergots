# @ergots/transaction

Pure-TypeScript Ergo transaction and block-transactions wire codec and validator. Runs in evergreen browsers and Node.js >= 20.19.0 with no WASM and no `Buffer`. ESM only.

Part of [`ergots`](https://github.com/mwaddip/ergots), validated against the JVM `ergo-core` and `sigma-state` references through [SANTA](https://github.com/mwaddip/santa).

## Install

```bash
npm install @ergots/transaction
```

## Quick start

```ts
import {
  parseTransaction,
  serializeTransaction,
  transactionId,
  blockVersionContext,
} from '@ergots/transaction';

function inspectTransaction(txBytes: Uint8Array, headerId: Uint8Array, blockVersion = 4) {
  // Parse under the block's VersionContext (matching JVM BlockTransactions).
  const tx = parseTransaction(txBytes, blockVersionContext(blockVersion, headerId));

  // Derive the 32-byte transaction ID.
  const idBytes = transactionId(tx);
  const idHex = Array.from(idBytes, b => b.toString(16).padStart(2, '0')).join('');

  // Re-serialize to canonical wire bytes.
  const encoded = serializeTransaction(tx);
  return { tx, idHex, encoded };
}
```

## Capabilities

### Wire codec

- `parseTransaction(bytes, versions)`: parses a transaction under the caller's `VersionContext` (`{ activated, ergoTree }`). Trailing bytes are ignored. Each output tree is parsed under box rules and checked for re-encodability (`TxParseError('output-tree-not-reencodable')`), while `ergoTreeBytes` retains the received bytes.
- `serializeTransaction(tx)`: serializes a transaction to canonical wire bytes, enforcing input, data-input, and output count bounds and writing each output tree re-encoded.
- `signingMessage(tx)` and `transactionId(tx)`: computes the proof-stripped signing pre-image and its 32-byte `blake2b256` transaction ID.
- `parseBlockTransactions(bytes)` and `serializeBlockTransactions(section)`: parses and serializes a block's transactions section under `blockVersionContext(blockVersion, headerId)`.
- `blockVersionContext(blockVersion, headerId?)` and `unconfirmedVersionContext(blockVersion)`: constructs the JVM `VersionContext` pair for block-section parsing and peer/mempool parsing respectively.
- `parseContextExtension(r, treeVersion, valDefTypes)`: reads a single `ContextExtension` from a shared `ByteReader` using the caller's scope-wide `ValDef` type map, decoding each entry with `parseEvaluatedValue` and checking rule 1019 with `violatesEvaluatedValueCheckV6Type`.

### Validation

- `validateStateless(tx)`: checks transaction count bounds, input box-ID uniqueness, non-negative output values, and signed 64-bit output value sum without external state (token checks run in stateful validation).
- `validateStateful(tx, deps)`: validates a transaction against its input boxes, data-input boxes, and block state context:
  - Enforces input box provisioning, ERG and token conservation, output rules (including output box serializability at tree version 1), storage rent, and the JVM cumulative block-cost model.
  - Requires `stateContext.parameters.blockVersion` (the voted block version), accepts optional prior `accumulatedCost` (default `0`), and returns the cumulative block cost (`accumulatedCost + txCost`).
  - Expects `stateContext.headers` to contain up to nine preceding headers in newest-first order, projected through `Header.toSigma` (`deriveHeaderId(..., { format: 'sigma' })`, empty `unparsedBytes`), while keeping `preHeader.parentId` as the current block's node `parentId`.
  - Checks context header linkage (`headers[i - 1].parentId === headers[i].id` and `headers[0].id === preHeader.parentId`) before the per-input loop, and uses `genesisStateDigest` when `headers` is empty.
  - Evaluates scripts and verifies sigma proofs via `@ergots/ergoscript`, applying `checkSoftForkCondition` before each input's reduction.

### Errors

- **`TxParseError`** codes: `'token-table-index-out-of-range'`, `'count-out-of-range'`, `'extension-id-out-of-range'`, `'extension-unsupported-expr'`, `'extension-v6-type'`, `'output-tree-not-reencodable'`.
- **`TxValidationError`**: structured validation failure with `.code` and optional input/output location (documented in [`API.md`](./API.md)).
- Trees above the activated version propagate `ErgoTreeParseError('tree-version-above-activated')` from `@ergots/ergoscript`; invalid `VersionContext` pairs throw `RangeError`.

## Browser compatibility

Runs unchanged in evergreen browsers and Node.js >= 20.19.0. Pure and synchronous: no `Buffer`, no `node:*` imports, and no WASM.

## Out of scope

- **Signing.** Generating `SpendingProof.proofBytes` requires a sigma prover.
- **Transaction construction.** Box selection, fee calculation, and change outputs belong in wallet builders.
- **Network transport.** Submit transactions through an Ergo node REST endpoint.

## Documentation

- [`API.md`](./API.md): Full function signatures, types, error codes, and worked examples.
- [`facts/transaction.md`](../../facts/transaction.md): Interface contract, wire bounds, and JVM reference mapping.

## License

MIT
