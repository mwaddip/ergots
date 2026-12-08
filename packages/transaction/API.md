# API — `@ergots/transaction`

Pure-TypeScript Ergo transaction wire codec and validator: parse, serialize, signing message, transaction id, plus stateless and stateful transaction validation. See `facts/transaction.md` in the repo root for the load-bearing interface contract.

All exports are ESM. The package targets Node.js >= 20.19.0 and evergreen browsers; no `Buffer`, `node:crypto`, WASM, or other Node built-ins.

---

## Primary export

```ts
import {
  // Wire codec
  parseTransaction,
  serializeTransaction,
  signingMessage,
  transactionId,
  parseContextExtension,
  blockVersionContext,
  unconfirmedVersionContext,
  parseBlockTransactions,
  serializeBlockTransactions,
  TxParseError,
  type TxParseErrorCode,
  type ErgoLikeTransaction,
  type Input,
  type SpendingProof,
  type DataInput,
  type ErgoBoxCandidate,
  type VersionContext,
  type BlockTransactions,
  type ArrayClass,
  type CollClass,
  type CollValue,
  // Validation
  validateStateless,
  validateStateful,
  TxValidationError,
  type TxValidationErrorCode,
  type TxValidationLocation,
  type StatefulDeps,
  type StateContext,
  type ChainParameters,
  DEFAULT_PARAMETERS,
} from '@ergots/transaction';
```

---

## Entry points

| Export | Kind | Description |
|---|---|---|
| `parseTransaction` | function | Parse wire bytes → `ErgoLikeTransaction` under the JVM's `VersionContext`, a pair the caller names; ignores bytes after the transaction, as the JVM's `parseBytes` does |
| `serializeTransaction` | function | `ErgoLikeTransaction` → wire bytes |
| `signingMessage` | function | Full envelope with proofs zeroed; pre-image of transaction id |
| `transactionId` | function | `blake2b256(signingMessage(tx))`; 32-byte id |
| `parseContextExtension` | function | Read one `ContextExtension` from a `ByteReader` at a given tree version, as the JVM's `ContextExtension.serializer.parse` does (sigma-state 6.0.7 `ContextExtension.scala:52-66`) |
| `blockVersionContext` | function | The `VersionContext` a node parses a block's transactions under (ergo 6.0.8 `BlockTransactions.scala:184-202`) |
| `unconfirmedVersionContext` | function | The `VersionContext` a node parses a peer's or mempool transaction under (ergo 6.0.8 `ErgoNodeViewSynchronizer.scala:830`) |
| `parseBlockTransactions` | function | Parse a block's transactions section → `BlockTransactions` (header id, block version, transactions) |
| `serializeBlockTransactions` | function | `BlockTransactions` → section wire bytes |
| `validateStateless` | function | Stateless checks (non-empty, no dup inputs, output sum no overflow) |
| `validateStateful` | function | Full structural + per-input verify; requires `StatefulDeps` with `stateContext.parameters.blockVersion` and optional `accumulatedCost` (default 0); returns the cumulative block cost (`accumulatedCost + tx cost`) |
| `TxParseError` | class | Typed parse / serialize error; `.code: TxParseErrorCode` |
| `TxParseErrorCode` | type | `'token-table-index-out-of-range' \| 'count-out-of-range' \| 'extension-id-out-of-range' \| 'extension-unsupported-expr' \| 'extension-v6-type' \| 'output-tree-not-reencodable'` |
| `TxValidationError` | class | Typed validation error; `.code: TxValidationErrorCode`; `.location?: TxValidationLocation` |
| `TxValidationErrorCode` | type | Typed union of stateless, structural, context-header, and per-input validation error codes (see Error handling section) |
| `TxValidationLocation` | type | `{ inputIndex?, outputIndex?, boxId?, cause? }` |
| `StatefulDeps` | interface | Input boxes + data-input boxes + state context + optional `accumulatedCost` (block cost so far, default 0) |
| `StateContext` | interface | Script-visible headers, genesis state digest, pre-header, and chain parameters with required `blockVersion` |
| `ChainParameters` | interface | The voted `blockVersion` and the cost/size constants (the latter default in `DEFAULT_PARAMETERS`) |
| `DEFAULT_PARAMETERS` | const | `Omit<ChainParameters, 'blockVersion'>` — the seven economic defaults; a caller always names `blockVersion` |
| `ErgoLikeTransaction` | interface | Root transaction type |
| `Input` | interface | Spending input (boxId + proof) |
| `SpendingProof` | interface | Sigma proof bytes + context extension |
| `DataInput` | interface | Read-only input (boxId only) |
| `ErgoBoxCandidate` | interface | Output box before assignment of txId/index |
| `VersionContext` | interface | `{ activated, ergoTree }`, each an integer from −128 to 127 — the JVM's version context (sigma-state 6.0.7 `VersionContext.scala:17`) |
| `BlockTransactions` | interface | `{ headerId, blockVersion, transactions }` — a block's transactions section |
| `ArrayClass` / `CollClass` / `CollValue` | types | The class the JVM's `Coll[A]` object carries beyond its items (`ArrayClass` / `CollClass`) and the narrowed `SValue` of `kind: 'Coll'` (`CollValue`), re-exported from `@ergots/ergoscript`. `cls?` on `CollValue` is read by the evaluator wherever the JVM reads the class. See `@ergots/ergoscript`'s API.md |

---

## Functions

### `parseTransaction(bytes, versions)`

```ts
function parseTransaction(bytes: Uint8Array, versions: VersionContext): ErgoLikeTransaction
```

Parse a complete `ErgoLikeTransaction` from sigma-serialized wire bytes under the JVM's `VersionContext` (sigma-state 6.0.7 `VersionContext.scala:17`), a pair of signed bytes the caller names:
- `versions.activated` is set on the transaction's reader (`@ergots/scorex`, `ByteReader.activatedVersion`), so every output tree, and every tree nested in a register, an extension value or a Box constant, meets the parse's tree-version check — a tree whose version is above `versions.activated` from 2 onwards rejects as `ErgoTreeParseError('tree-version-above-activated')`.
- `versions.ergoTree` is the version the codec reads output-box registers and context-extension values at (`parseAdditionalRegisters(r, versions.ergoTree, store)` and `parseContextExtension(r, versions.ergoTree, store)`), as the JVM reads them under the context's tree-version half. A shared `valDefTypes` map is created once before any input is parsed and threaded through `parseInput` -> `parseContextExtension` -> `parseEvaluatedValue`, and passed to `parseBoxCandidate` for outputs.

For a block section the pair is `blockVersionContext(blockVersion, headerId)`; for a peer's or a mempool transaction it is `unconfirmedVersionContext(blockVersion)`. A hand-written pair the JVM cannot build (`ergoTree > activated >= 2`, `VersionContext.scala:20`), or a missing pair, is a `RangeError`.

Bytes after the transaction are ignored, as the JVM's `parseBytes` ignores them (ergo-core `avldb/.../ErgoSerializer.scala:27-30`; sigma-state `SigmaSerializer.fromBytes:81-83`): in a block section the JVM parses the transactions back to back on one reader, so the bytes after one transaction are the next one, and a hand-written call with one trailing byte parses too. A transaction's verdict can depend on the bytes that follow it (`facts/ergoscript-wire.md`, "Value read order"): a tree whose last read peeks at the very end of its bytes rejects as `'truncated'`, where the same tree in a block section sees the next transaction's first byte and degrades on the window check.

Each output's ergoTree is parsed under the box rules (`parseErgoTreeBytes` from `@ergots/ergoscript`), on the transaction's reader, as the JVM parses a box's tree: its declared size is used only if it degrades, and rule 1001 applies. Once every output is parsed, `parseTransaction` re-encodes each output tree, as the JVM's eager transaction id does, and rejects the transaction if one cannot be written.

**Returns:** `ErgoLikeTransaction` satisfying all type invariants. `serializeTransaction(parseTransaction(b, v))` is byte-equal to `b`'s transaction prefix for every accepted input that is canonically encoded and whose register and context-extension values can all be written. Non-canonical encodings re-serialize canonically, and an output tree whose declared size differs from its body re-serializes with its true size. An AvlTree flags byte keeps its received bits where the JVM keeps only bits 0-2 (`facts/transaction.md`), and a caller-built register supplying `opaqueBytes` writes those bytes verbatim. Each output's `ergoTreeBytes` keeps the tree's bytes as received.

**Throws:**
- `RangeError` — `versions` is missing, or holds non-signed-byte halves, or is a pair the JVM cannot build (`ergoTree > activated >= 2`).
- `ErgoTreeParseError('tree-version-above-activated')` — an output tree, or a tree nested in a register, an extension value or a Box constant, carries a version above `versions.activated` from 2 onwards. Not in the degrade set, so no enclosing tree degrades on it (`@ergots/ergoscript`'s API.md, `parseTree` and `ErgoTreeParseError`).
- `TxParseError('token-table-index-out-of-range')` — an output candidate references a token-table index beyond the transaction's distinct-token table.
- `TxParseError('count-out-of-range')` — an io count violates the io-count bounds (inputs `[1, 65535]`, dataInputs `{0}∪[1, 65535]`, outputs `[1, 32767]` enforced after reading all output candidates to match JVM `ErgoLikeTransaction`'s constructor), an input's proof is longer than `0xFFFF` bytes (the JVM's `getUShort`), or an input's context-extension entry-count byte is ≥ `0x80`.
- `TxParseError('extension-id-out-of-range')` - an input's context-extension variable-id byte is >= `0x80` (see `SpendingProof`).
- `TxParseError('extension-unsupported-expr')` - a context-extension expression fails the `EvaluatedValue` cast (outside `Const`, `GroupGenerator`, `Tuple`, `Collection`).
- `TxParseError('extension-v6-type')` - an input's context-extension value has a type containing `Option`, `Header` or `UnsignedBigInt` (see `SpendingProof`).
- `TxParseError('output-tree-not-reencodable')` — an output tree parses but cannot be written back, for example one holding a 1-item tuple type or a FuncValue argument id of 2^31 or more; the write error is the `cause`. The JVM rejects such a transaction at parse. This check runs once every output is parsed.
- `ReaderError` (from `@ergots/scorex`) for truncated / malformed VLQ bytes, or `'max-tree-depth-exceeded'` for a context-extension value nested deeper than the JVM allows.
- Inner ergoscript errors if a candidate's ergoTree or register bytes are malformed or fail the box rules, unwrapped: for example `ErgoTreeParseError('soft-fork-without-size-bit')` for an unsized output tree whose root is not SigmaProp, or `ExprTpeError` for a root type the JVM cannot build. Every node of an output tree passes the JVM's construction checks as it is parsed, so an `ExprParseError` construction code or an `ExprTpeError` can come from any node, a hard reject in a size-flagged tree too (`@ergots/ergoscript`'s API.md, "`ExprParseError` codes").

---

### `serializeTransaction(tx)`

```ts
function serializeTransaction(tx: ErgoLikeTransaction): Uint8Array
```

Serialize an `ErgoLikeTransaction` to sigma wire bytes. Enforces all io-count bounds — it is safe to call on a programmatically-constructed transaction and rely on it to reject invalid counts.

**Returns:** `Uint8Array` byte-equal to the JVM sigma-state serializer's output for the same transaction. Each output's tree is written re-encoded (`reencodeTreeBytes` from `@ergots/ergoscript`), as the JVM's candidate serializer writes it: a parsed tree from its structure, with its true size, and an unparsed one as received.

**Throws:** `TxParseError('count-out-of-range')` when io counts or the distinct-token table exceed their bounds, an input's proof is longer than `0xFFFF` bytes, or an input's context extension holds more than 127 entries. The write errors of a value or tree that cannot be written propagate unwrapped. For an output tree that happens only for a constructed candidate, whose tree is parsed under the box rules on first use; a transaction from `parseTransaction` has re-encodable output trees. A register or context-extension value that cannot be written (for example of a 1-item tuple type) throws whether the transaction was parsed or constructed.

---

### `signingMessage(tx)`

```ts
function signingMessage(tx: ErgoLikeTransaction): Uint8Array
```

Produce the Fiat–Shamir signing message: the full transaction envelope with every input's proof replaced by an empty proof. The empty proof serializes as `VLQ(0)` (one zero byte for the length, then no proof bytes) — the field is NOT omitted; the explicit zero-length VLQ is load-bearing for the blake2b256 txId hash.

This is the exact value sigma-rust's `bytes_to_sign` produces for canonical trees. Output trees are written re-encoded, as in `serializeTransaction` and as the JVM's `bytesToSign` writes them, so an output tree whose declared size differs from its body gives the same signing message, and the same transaction id, as its canonical twin.

**Throws:** Same shape as `serializeTransaction`.

---

### `transactionId(tx)`

```ts
function transactionId(tx: ErgoLikeTransaction): Uint8Array
```

Compute the transaction id: `blake2b256(signingMessage(tx))`, returning exactly 32 bytes. The node-reported transaction id is the lowercase base16 encoding of these bytes.

Confirmed byte-correct: `transactionId(parseTransaction(b, v))` equals the node-reported id for every fixture in the test corpus.

**Throws:** Same as `signingMessage`.

---

### `parseContextExtension(r, treeVersion, valDefTypes)`

```ts
function parseContextExtension(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): ContextExtension
```

Read one `ContextExtension` from a shared `@ergots/scorex` `ByteReader` as the JVM's `ContextExtension.serializer.parse` does (sigma-state 6.0.7 `ContextExtension.scala:52-66`): a one-byte count below `0x80`, then for each entry a one-byte id below `0x80` and a complete expression decoded via `parseEvaluatedValue(r, treeVersion, valDefTypes)` (accepting `Const`, `GroupGenerator`, `Tuple`, and `Collection`, rejecting other nodes with `TxParseError('extension-unsupported-expr')`), with rule-1019 `CheckV6Type` applied via `violatesEvaluatedValueCheckV6Type`. `treeVersion` is the version the expression's types and data are read at (`facts/ergoscript-wire.md`, "Type reads"): the context's tree-version half, which `parseTransaction` passes from its `versions.ergoTree`. The reader's own `activatedVersion` field carries the activated version of a Box constant's tree. `valDefTypes` is a shared scope-wide `Map<number, SType>` created before any input is parsed and threaded through `parseInput` -> `parseContextExtension` -> `parseEvaluatedValue`, and passed to `parseBoxCandidate` for outputs, so ValDefs in input trees are visible to output trees. Exposed for consumers that rebuild a transaction's context from raw bytes outside the `Input` envelope.

**Throws:**
- `TxParseError('count-out-of-range')` - the entry count byte is >= `0x80`.
- `TxParseError('extension-id-out-of-range')` - a variable id byte is >= `0x80`.
- `TxParseError('extension-unsupported-expr')` - the parsed expression is not an `EvaluatedValue` (`Const`, `GroupGenerator`, `Tuple`, or `Collection`).
- `TxParseError('extension-v6-type')` - a value's type contains `Option`, `Header` or `UnsignedBigInt` (rule-1019 `CheckV6Type`, checking `Tuple` item types in order).
- Inner codec errors unwrapped: `STypeParseError`, `SValueParseError`, `ExprParseError`, `ExprTpeError`, `ReaderError` and the ergoscript parse classes for a malformed expression, type, or value.

---

### `blockVersionContext(blockVersion, headerId?)`

```ts
function blockVersionContext(blockVersion: number, headerId?: Uint8Array): VersionContext
```

The `VersionContext` a node parses a block's transactions section under (ergo 6.0.8 `BlockTransactions.scala:184-202`, `Header.scala:154-155`): `(blockVersion − 1, blockVersion − 1)` from block version 4 compared as a signed byte, and `(1, 1)` below it and for the testnet block of `BlockTransactions.scala:189-193` (header id `3f5a4acb…6e9398`), which `headerId` selects. `blockVersion` is an integer the JVM reads as `Byte` (`(x << 24) >> 24`), so 128 to 255 wrap below 4. `parseBlockTransactions` passes the pair it builds this way to each transaction's parse.

**Throws:** `TypeError` when `blockVersion` is not an integer.

---

### `unconfirmedVersionContext(blockVersion)`

```ts
function unconfirmedVersionContext(blockVersion: number): VersionContext
```

The `VersionContext` a node parses a peer's transaction, or a transaction entering its mempool, under (ergo 6.0.8 `ErgoNodeViewSynchronizer.scala:830`, `ErgoMemPool.scala:319-325`): `(blockVersion − 1, blockVersion − 1)` of its state's voted block version, at every block version. At block version 3 it is `(2, 2)`, where a block's own is `(1, 1)`.

**Throws:** `TypeError` when `blockVersion` is not an integer.

---

### `parseBlockTransactions(bytes)`

```ts
function parseBlockTransactions(bytes: Uint8Array): BlockTransactions
```

Parse a block's transactions section (ergo 6.0.8 `BlockTransactions.scala:138-206`): the 32-byte header id, a VLQ `verOrCount` (`r.getUInt().toIntExact`) — above 10,000,000 it is a marker, the block version is `(verOrCount − 10,000,000)` as a signed byte, and the count follows; exactly 10,000,000 is the count itself, with block version 1 — and then that many transactions. Each transaction is parsed on a fresh reader over the rest of the section, under `blockVersionContext(blockVersion, headerId)`, as the JVM wraps each in a fresh `SigmaByteReader` (`ErgoTransaction.scala:538-544`): no nesting level and no `ValDef` type carries from one transaction to the next. A count of 0 rejects. Nothing is allocated by the count: a count beyond what the bytes hold fails at the transaction that runs out. Bytes after the last transaction are ignored.

A JVM node also compares the marker with its header's version (`Header.isCorrespondingModifier`, `Header.scala:104-108`, applied as `bsCorrespondsToHeader` from ergo 6.0.8); that comparison is a caller's, and no API of this package does it. `parseBlockTransactions` returns the marker's version, and a caller that holds the header compares the two.

**Returns:** `BlockTransactions` with `headerId`, `blockVersion` (signed byte) and `transactions` (at least one).

**Throws:**
- `TxParseError('count-out-of-range')` — `verOrCount` or the count does not fit an `Int`, or the count is 0.
- Everything `parseTransaction` throws on the section's transactions.

---

### `serializeBlockTransactions(section)`

```ts
function serializeBlockTransactions(section: BlockTransactions): Uint8Array
```

Serialize to section wire bytes (ergo 6.0.8 `BlockTransactions.scala:142-161`): the 32 header-id bytes, then `putUInt(10,000,000 + blockVersion)` when the block version is above 1 as a signed byte (so a section of version 1 or below writes without a marker and reads back as version 1), then the count, then each transaction through `serializeTransaction`.

**Throws:** `RangeError` for an empty transaction list, a block version outside −128 to 127, or a header id that is not 32 bytes. The write errors `serializeTransaction` raises propagate unwrapped.

---

### `validateStateless(tx)`

```ts
function validateStateless(tx: ErgoLikeTransaction): void
```

Stateless (transaction-alone) checks. Mirrors JVM `ErgoTransaction.validateStateless` (`ErgoTransaction.scala:91-101`, rules 100-107).

**Rule set (in order):**
1. `inputs-empty` - no inputs (rule 100).
2. `outputs-empty` - no outputs (rule 101).
3. `inputs-too-many` - `inputs.length > 32767` (rule 102).
4. `data-inputs-too-many` - `dataInputs.length > 32767` (rule 103).
5. `outputs-too-many` - `outputCandidates.length > 32767` (rule 104).
6. `output-value-negative` - an output has `value < 0n` (rule 105; sets `location.outputIndex`).
7. `output-sum-overflow` - an output's value or the cumulative output value sum exceeds `i64::MAX` (`2^63 - 1`, rule 106; sets `location.outputIndex` to the overflowing output).
8. `duplicate-input` - two inputs share the same `boxId` (rule 107; sets `location.inputIndex`).

**Returns:** `undefined` on success.

**Throws:** `TxValidationError` with one of the codes above. `location.outputIndex` / `location.inputIndex` present as noted.

---

### `validateStateful(tx, deps)`

```ts
function validateStateful(tx: ErgoLikeTransaction, deps: StatefulDeps): number
```

Full stateful validation: structural/accounting checks followed by the per-input verify loop. Mirrors sigma-rust `TransactionContext::validate()` (`tx_context.rs:148-268`).

**`deps` shape:**

```ts
interface StatefulDeps {
  inputBoxes: ErgoBox[];       // ordered to match tx.inputs (same length)
  dataInputBoxes: ErgoBox[];   // ordered to match tx.dataInputs (same length)
  stateContext: StateContext;
  accumulatedCost?: number;    // prior block cost in block-cost units; defaults to 0
}
interface StateContext {
  headers: Header[];           // 0 to 9 preceding headers, newest-first
  genesisStateDigest: Uint8Array; // chain's 33-byte state digest before the first block
  preHeader: PreHeader;        // the block being built
  parameters: Partial<ChainParameters> & { blockVersion: number };  // REQUIRED; blockVersion REQUIRED
}
interface ChainParameters {   // sigma-rust parameters.rs:157-168, plus the voted blockVersion
                              // (ergo ErgoStateContext.scala:114, settings/Parameters.scala:80, parameter 123).
  maxBlockCost: number;       // 1_000_000
  storageFeeFactor: number;   // 1_250_000
  minValuePerByte: number;    // 360
  inputCost: number;          // 2_000
  dataInputCost: number;      // 100
  outputCost: number;         // 100
  tokenAccessCost: number;    // 100
  blockVersion: number;       // the voted block version, the JVM's signed byte. REQUIRED
}
const DEFAULT_PARAMETERS: Omit<ChainParameters, 'blockVersion'>;  // the seven economic defaults;
                                                                  // a caller always names blockVersion
```

Supply the exact headers the script sees. For a confirmed block, drop the block's own header from the node's window of up to ten. For an upcoming block, take up to nine from the current tip. Project each preceding node header through the JVM's `Header.toSigma` conversion (`Header.scala:162-179`: fresh header without retained input bytes, empty `unparsedBytes`, and `id = deriveHeaderId(header, { format: 'sigma' })`), while setting `preHeader.parentId` to the current block's node `parentId` (`deriveHeaderId(parentNodeHeader, { format: 'node' })`, or 32 zero bytes when `headers` is empty). For a v1 predecessor header with `powDistance = 0n`, the node ID (over `01 00`) and sigma ID (over `00`) differ, so the context header linkage check rejects with `'preheader-parent-id-mismatch'`, matching JVM `ErgoLikeContext.scala:86-89`. The library passes the sequence through to `CONTEXT.headers` and uses its first header's state root. An empty sequence is valid and uses `genesisStateDigest` as the previous state root (ergo 6.0.8 `ErgoStateContext.scala:89-101,138,165,252`).

**Rule set (in order):**
1. `stateContext.parameters.blockVersion`: read as the JVM's `Byte`, an integer wrapped as `.toByte` wraps it. A non-integer throws a `TypeError` before anything is validated. `activatedVersionOfBlock(blockVersion)` (from `@ergots/ergoscript`) is the activated script version for the spend check and each input's `activatedScriptVersion`, and the signed byte decides the height rules.
2. Input/data-input box provisioning: the count, and each box's id, `boxIdOf(box)` from `@ergots/ergoscript`, which hashes a parsed box's bytes as received, as the JVM's `ErgoBox.id` does.
3. Input value sum no-overflow.
4. Value conservation (`Σ inputs === Σ outputs`).
5. Per-output well-formedness: dust, future height, monotonic height (post-v3), negative height (post-v1), box/script size ≤ 4096, and the output's bytes written at tree version 1 (`output-not-serializable`, see "Error handling"). The box size (for the dust minimum and the size cap) is the output box's serialization, with its tree re-encoded; the script size is the tree's bytes as received.
6. Token conservation: amount overflow, not-conserved, invalid minted token.
7. `accumulatedCost` (default `0`, must be a non-negative safe integer) plus init/structural cost (block units) seeds the cumulative block-cost accumulator (`runningBlock`); reject if `accumulatedCost + initBlock` exceeds `maxBlockCost`.
8. Context header linkage (`ErgoLikeContext.scala:86-89`, built at `ErgoTransaction.scala:133` before storage-rent and spend checks): adjacent script headers must satisfy `headers[i - 1].parentId === headers[i].id` (`'invalid-header-chain'`), and when `headers` is non-empty `headers[0].id === preHeader.parentId` (`'preheader-parent-id-mismatch'`).
9. Per-input (block-cost, JVM-faithful), either:
   - **Storage rent** (the rent branch of the JVM's `ErgoInterpreter.verify`, ergo v6.0.6). It applies when the box is at least 1,051,200 blocks old, the proof is empty, and the extension holds var 127. If var 127 is not a `Short` or does not index an output, the input falls back to the spend check. Otherwise `checkExpiredBox`'s verdict is final: false throws `script-reduced-false` without consulting the script; true costs 50 block units (then `runningBlock > maxBlockCost` rejects). The recreation's registers are compared as the JVM compares stored register nodes: a Box-valued register by the nested box's id over its original bytes, and a `Tuple` expression never equal to a Constant. The storage fee is `storageFeeFactor × box bytes` as a 32-bit `Int` product, so it wraps for boxes of 1718 bytes and more at the default factor, as in the JVM. The box bytes are `boxBytesOf(box)`: a parsed box's bytes as received, as the JVM's `ErgoBox.bytes`.
   - **Spend check**, after the rent branch and `boxTreeOf(selfBox.ergoTreeBytes)`: `checkSoftForkCondition(tree, activatedVersionOfBlock(blockVersion))` from `@ergots/ergoscript`. On `'accept-unverified'` the input adds 0 to `runningBlock` (the JVM returns `(true, context.initCost)` and ergo-core starts each input at `initCost = 0`), runs no reduction, verifies no proof, and the loop continues. On `'proceed'` the input takes the **script path**: the box's tree under the box rules → reduce (`reduceWith` from `@ergots/ergoscript`, the JVM's `Interpreter.fullReduction`; for a tree with a Deserialize node its cost includes the interpreter's charges for the tree's bytes and for each decoded script; the context's `activatedScriptVersion` is set to the same activated version so the reduction-time readers follow the voted version) → `SigmaProp` check → accumulate `floor(reductionJit/10) + floor(estimateCryptoCost(result.value)/10)` (reject if `runningBlock > maxBlockCost`) → `verifySignature`. A tree whose version is above the activated version at or below 3 raises `EvalError('tree-version-above-activated')` from `checkSoftForkCondition`; a tree that degraded cannot be evaluated: the spend rejects with `EvalError('unparsed-ergotree')`, as in the JVM.

**Errors surface unwrapped:** Only the validator's own structural verdicts are `TxValidationError`. `EvalError` (incl. `'cost-limit-exceeded'` fired during eval, and `'tree-version-above-activated'` from the spend check), `VerifyError`, and wire-parse errors propagate as-is. See the "Error handling" section.

**Returns:** the cumulative block cost (`accumulatedCost + transaction cost`), matching the JVM's `ErgoTransaction.validateStateful` (`ErgoTransaction.scala:356-364`). For a single transaction (`accumulatedCost` omitted or `0`), this equals the transaction's own block cost (init cost plus every input's cost). To validate a block as the JVM does (`ErgoState.scala:140-157`), keep `stateContext.parameters.maxBlockCost` at the block's full limit, start `accumulatedCost` at `0`, and pass each call's returned cost as the next transaction's `deps.accumulatedCost`.

**Throws:** `TypeError` when `stateContext.parameters.blockVersion` is not an integer; `RangeError` when `accumulatedCost` is supplied and is not a non-negative safe integer; `TxValidationError` (structural, including `'output-not-serializable'`); `EvalError` (script eval / cost overrun, `'unparsed-ergotree'`, or `'tree-version-above-activated'` from the spend check); `ExprTpeError` (a type read at an eval-time `checkType` site); `VerifyError` (crypto layer); `ReaderError` / ergoscript parse and serialize errors (malformed ergoTree bytes, or a value that cannot be written; see "Unwrapped errors").

---

## Worked example: parse, derive id, re-serialize

```ts
import {
  parseTransaction,
  transactionId,
  serializeTransaction,
  blockVersionContext,
} from '@ergots/transaction';

function inspectTransaction(txBytes: Uint8Array, headerId: Uint8Array, blockVersion = 4) {
  // Parse under the block's version context (as the JVM parses a block section).
  const tx = parseTransaction(txBytes, blockVersionContext(blockVersion, headerId));

  // Derive the transaction id (32 bytes; base16-encode to get the string form).
  const idBytes = transactionId(tx);
  const idHex = Array.from(idBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  console.log('txId:', idHex);

  // Inspect inputs and outputs.
  console.log('inputs:', tx.inputs.length, 'outputs:', tx.outputCandidates.length);
  for (const out of tx.outputCandidates) {
    console.log('  value:', out.value, 'nanoErg, tokens:', out.tokens.length);
  }

  // Re-serialize (byte-identical to txBytes when canonically encoded; an output tree
  // whose declared size differs from its body is written with its true size).
  const reBytes = serializeTransaction(tx);
  console.log('round-trip ok:', reBytes.every((b, i) => b === txBytes[i]));
}
```

---

## Worked example: parse → validate → submit

```ts
import {
  parseTransaction,
  validateStateless,
  validateStateful,
  blockVersionContext,
  DEFAULT_PARAMETERS,
  TxValidationError,
  type StatefulDeps,
  type StateContext,
} from '@ergots/transaction';
import { EvalError, VerifyError, type ErgoBox, type PreHeader } from '@ergots/ergoscript';
import { deriveHeaderId, type Header } from '@ergots/scorex';

function validateIncomingTransaction(params: {
  txBytes: Uint8Array;
  blockVersion: number;
  headerId: Uint8Array;
  inputBoxes: ErgoBox[];
  dataInputBoxes: ErgoBox[];
  window: Header[];           // block's own node header and up to nine predecessors, newest-first
  genesisStateDigest: Uint8Array;
  preHeader: PreHeader;
}) {
  const {
    txBytes,
    blockVersion,
    headerId,
    inputBoxes,
    dataInputBoxes,
    window,
    genesisStateDigest,
    preHeader,
  } = params;

  // 1. Parse the raw bytes under the block's version context.
  const tx = parseTransaction(txBytes, blockVersionContext(blockVersion, headerId));

  // 2. Stateless checks (requires nothing but the transaction itself).
  validateStateless(tx);   // throws TxValidationError on failure

  // 3. Build StatefulDeps (supply the UTXO set + chain context).
  // Project preceding node headers through Header.toSigma (sigma Header.id, empty unparsedBytes)
  // while keeping preHeader.parentId as the current block's node parentId.
  const headers = window.slice(1).map((h) => {
    const sigma: Header = { ...h, id: new Uint8Array(32), unparsedBytes: new Uint8Array(0) };
    sigma.id = deriveHeaderId(sigma, { format: 'sigma' });
    return sigma;
  });

  const stateContext: StateContext = {
    headers,
    genesisStateDigest,
    preHeader,
    // blockVersion is required; the economic fields default from DEFAULT_PARAMETERS.
    parameters: { ...DEFAULT_PARAMETERS, blockVersion },
  };

  const deps: StatefulDeps = { inputBoxes, dataInputBoxes, stateContext };

  // 4. Full stateful validation.
  try {
    const cost = validateStateful(tx, deps);
    console.log(`transaction valid, block cost ${cost}: safe to submit`);
  } catch (e) {
    if (e instanceof TxValidationError) {
      // Structural verdict from the validator.
      console.error('validation failed:', e.code, e.location);
    } else if (e instanceof EvalError) {
      // Script evaluation failure (incl. cost-limit-exceeded).
      console.error('eval error:', e.code);
    } else if (e instanceof VerifyError) {
      // Sigma proof structure error (distinct from script-reduced-false).
      console.error('sigma verify error:', e.code);
    } else {
      // ReaderError / parse error from malformed ergoTree bytes, or an eval-time
      // ExprTpeError (a type read at a JVM checkType site; see "Unwrapped errors").
      throw e;
    }
  }
}
```

---

## Types

### `ErgoLikeTransaction`

```ts
export interface ErgoLikeTransaction {
  inputs: Input[];
  dataInputs: DataInput[];
  outputCandidates: ErgoBoxCandidate[];
}
```

### `Input`

```ts
export interface Input {
  boxId: Uint8Array;          // 32 bytes — the UTXO being spent
  spendingProof: SpendingProof;
}
```

### `SpendingProof`

```ts
export interface SpendingProof {
  proofBytes: Uint8Array;       // serialized sigma proof; empty (length 0) for
                                // storage-rent / TrivialProp spends
  contextExtension: ContextExtension;
  // ContextExtension from @ergots/ergoscript:
  // { values: Map<number, EvaluatedValueEntry> }
}
```

`contextExtension.values` is an **insertion-ordered `Map`**, and serialization
emits entries in that order with **no re-sort**. The order is
consensus-observable because the extension is re-serialized into
`bytes_to_sign` (the signing message), and sigma-rust
(`ContextExtension.values: IndexMap`) preserves the received wire order.
`parseTransaction` preserves the on-chain entry order so a non-ascending
extension round-trips byte-identically.

The entry count and each variable id are single bytes that the JVM reads as
signed (`ContextExtension.scala:52-66`, sigma-state v6.0.6). `parseTransaction`
rejects a count byte >= `0x80` (`count-out-of-range`) and an id byte >= `0x80`
(`extension-id-out-of-range`, before the value is read), so a parsed extension
holds at most 127 entries with ids in `[0, 127]`. `serializeTransaction`
rejects an extension with more than 127 entries; it writes ids unchecked, as
the JVM serializer does.

Each value is parsed through `@ergots/ergoscript`'s `parseEvaluatedValue`
(accepting `Const`, `GroupGenerator`, `Tuple`, and `Collection` expressions and
rejecting non-`EvaluatedValue` expressions with `'extension-unsupported-expr'`),
with one reader depth level for the value itself (`ReaderError('max-tree-depth-exceeded')`
past the cap) and rule-1019 `CheckV6Type` on its declared type
(`extension-v6-type` when the type contains `Option`, `Header`, or
`UnsignedBigInt`, even for an empty `Coll[Option[Int]]`). A repeated id keeps
its first position and its last value, as the JVM map does, so such an
extension re-serializes without the repeat. One known difference from the JVM
remains: an extension with 5 or more distinct ids keeps its received order where
the JVM re-orders it by hash. See `facts/transaction.md` § "Context-extension
bounds".

### `DataInput`

```ts
export interface DataInput {
  boxId: Uint8Array;            // 32 bytes — read-only reference, no proof
}
```

### `ErgoBoxCandidate`

```ts
export interface ErgoBoxCandidate {
  value: bigint;                // nanoErg; u64 on wire
  ergoTreeBytes: Uint8Array;    // the tree's bytes as received (R1, propositionBytes), declared size
                                // included; serialization writes the tree re-encoded
  creationHeight: number;       // u32 on wire
  tokens: { id: Uint8Array; amount: bigint }[];  // id 32 bytes; amount u64
  registers: Record<number, EvaluatedValueEntry>; // { tpe: SType; value: SValue; expr?: Expr; opaqueBytes?: Uint8Array }
}
```

`registers` keys are R4..R9 (`4`..`9`). For `GroupGenerator`, `Tuple`, and `Collection` register expressions, `parseAdditionalRegisters` populates `expr` and computes `value` lazily on first access; `serializeEvaluatedValue` writes `expr` when present, or caller-supplied `opaqueBytes` when present. The `SType`, `SValue`, `Expr`, and `EvaluatedValueEntry` types come from `@ergots/ergoscript`.

---

## Error handling

### `TxParseError`

Typed parse / serialize error.

```ts
class TxParseError extends Error {
  readonly code: TxParseErrorCode;
  // cause?: unknown — the standard Error.cause; set for 'output-tree-not-reencodable'
}
type TxParseErrorCode =
  | 'token-table-index-out-of-range'
  | 'count-out-of-range'
  | 'extension-id-out-of-range'
  | 'extension-unsupported-expr'
  | 'extension-v6-type'
  | 'output-tree-not-reencodable';
```

`parseTransaction` ignores bytes after a structurally complete transaction, as the JVM's `parseBytes` does (ergo-core `avldb/.../ErgoSerializer.scala:27-30`), so the union carries no `'trailing-bytes'` code.

| Code | When |
|---|---|
| `'token-table-index-out-of-range'` | An output candidate references a token-table index beyond the transaction's distinct-token table. Parse only. |
| `'count-out-of-range'` | inputs outside `[1, 65535]`; dataInputs outside `{0}∪[1, 65535]`; outputCandidates outside `[1, 32767]`; distinct-token count > 65535×255; an input's proof longer than `0xFFFF` bytes; a context-extension entry count ≥ 128 (count byte ≥ `0x80` on parse, more than 127 entries on serialize); a section's `verOrCount` or transaction count does not fit an `Int`, or the count is 0. Parse and serialize. |
| `'extension-id-out-of-range'` | A context-extension variable-id byte is ≥ `0x80`. Parse only. |
| `'extension-unsupported-expr'` | A context-extension value expression is not an `EvaluatedValue` node. Parse only. |
| `'extension-v6-type'` | A context-extension value's type contains `Option`, `Header` or `UnsignedBigInt` (rule-1019 `CheckV6Type`). Parse only. |
| `'output-tree-not-reencodable'` | An output tree parsed but cannot be written back; `cause` is the write error. The JVM rejects such a transaction at parse, since its transaction id writes every output tree. Parse only. |

A tree whose version is above the context's `activated` from 2 onwards rejects as `ErgoTreeParseError('tree-version-above-activated')` from `@ergots/ergoscript`, propagated unwrapped — see `parseTransaction`.

```ts
try {
  const tx = parseTransaction(bytes, blockVersionContext(blockVersion, headerId));
} catch (e) {
  if (e instanceof TxParseError) {
    switch (e.code) {
      case 'token-table-index-out-of-range':
        console.error('output candidate referenced a missing token');
        break;
      case 'count-out-of-range':
        console.error('io or context-extension count out of range');
        break;
      case 'extension-id-out-of-range':
        console.error('context-extension variable id >= 0x80');
        break;
      case 'extension-unsupported-expr':
        console.error('context-extension expression is not an EvaluatedValue');
        break;
      case 'extension-v6-type':
        console.error('context-extension value of a v6-only type');
        break;
      case 'output-tree-not-reencodable':
        console.error('an output tree cannot be written back:', e.cause);
        break;
    }
  }
}
```

---

### `TxValidationError`

Typed validation error. Only the validator's own structural verdicts are wrapped here; errors from the layers below propagate **unwrapped** (see "Unwrapped errors" below).

```ts
class TxValidationError extends Error {
  readonly code: TxValidationErrorCode;
  readonly location?: TxValidationLocation;
}
interface TxValidationLocation {
  inputIndex?: number;   // present when the error is localized to an input
  outputIndex?: number;  // present when the error is localized to an output
  boxId?: Uint8Array;    // the input's tx.inputs[i].boxId when inputIndex is present
  cause?: unknown;       // the underlying error, for 'output-not-serializable'; also the standard Error.cause
}
type TxValidationErrorCode =
  // stateless (ErgoTransaction.scala:91-101, rules 100-107)
  | 'inputs-empty'
  | 'outputs-empty'
  | 'inputs-too-many'
  | 'data-inputs-too-many'
  | 'outputs-too-many'
  | 'output-value-negative'
  | 'duplicate-input'
  | 'output-sum-overflow'
  // stateful structural (ErgoTransaction.scala:402-451 + verifyOutput)
  | 'input-box-count-mismatch'
  | 'input-box-id-mismatch'
  | 'data-input-box-mismatch'
  | 'duplicate-data-inputs'
  | 'duplicate-rent-output-index'
  | 'input-sum-overflow'
  | 'value-not-conserved'
  | 'output-below-min-value'
  | 'creation-height-in-future'
  | 'creation-height-below-max-input'
  | 'creation-height-negative'
  | 'box-size-exceeded'
  | 'script-size-exceeded'
  | 'output-not-serializable'
  | 'token-not-conserved'
  | 'invalid-minted-token'
  | 'token-amount-invalid'
  // context header linkage (ErgoLikeContext.scala:86-89; checked before per-input verify)
  | 'invalid-header-chain'
  | 'preheader-parent-id-mismatch'
  // per-input / cost
  | 'non-sigmaprop-result'
  | 'script-reduced-false'   // also a false storage-rent verdict (the JVM fails the same rule)
  | 'cost-limit-exceeded';   // accumulatedCost+initCost overrun OR per-input block-cost (eval+crypto, or 50 for rent) overrun; see note
```

**Context header linkage (`'invalid-header-chain'`, `'preheader-parent-id-mismatch'`).** Before the per-input verify loop (and inside `buildInputContext`), the validator mirrors sigma-state's `ErgoLikeContext` constructor (`ErgoLikeContext.scala:86-89`, built at `ErgoTransaction.scala:133` before storage-rent and `checkSoftForkCondition`): adjacent script headers must satisfy `headers[i - 1].parentId === headers[i].id`, and when non-empty `headers[0].id === preHeader.parentId`.

**The voted `blockVersion`.** `validateStateful` reads `stateContext.parameters.blockVersion` as the JVM's `Byte` (settings/Parameters.scala:80), an integer wrapped as `.toByte` wraps it. A call whose `blockVersion` is not an integer throws a `TypeError` before anything is validated: a caller compiled without the types meets the missing field there. The byte decides the height rules (`creation-height-in-future`, `creation-height-below-max-input`, `creation-height-negative`), and `activatedVersionOfBlock(blockVersion)` from `@ergots/ergoscript` arms the spend check and each input's `activatedScriptVersion`.

**The spend check** runs after the storage-rent branch and `boxTreeOf(selfBox.ergoTreeBytes)`: `validateStateful` calls `checkSoftForkCondition(tree, activatedVersionOfBlock(blockVersion))` (`@ergots/ergoscript`'s exported helper). On `'accept-unverified'` that input is done (no cost added, no reduction run, no proof verified), and the loop continues; on `'proceed'` the input takes the script path with the context's `activatedScriptVersion` set to the same activated version. A tree whose version is above the activated version at or below 3 raises `EvalError('tree-version-above-activated')` from `checkSoftForkCondition`, which propagates unwrapped.

**`'output-not-serializable'`.** An output's bytes must be writable at tree version 1 (the JVM's default write of an output's bytes, outside any version context): `validateStateful` calls `serializeBoxAtTreeVersion(box, 1)` from `@ergots/ergoscript` on every output. Any failure wraps as this code with `location.outputIndex` and `location.cause` set. It covers a register whose declared type contains an `SFunc` (the JVM's writer has no case for an `SFunc` below tree version 3, `STypeSerializeError('sfunc-tree-version-too-low')`), a creation height whose bit 31 is set (`SValueSerializeError('sbox-creation-height-out-of-range')`), and the write-side carve-outs ergots refuses on hand-built values. Checked before the dust rule, so a sized output whose register carries a function type rejects here before it would be dusted.

**Note on `cost-limit-exceeded`:** This code appears in `TxValidationError` when `accumulatedCost + initCost` exceeds `maxBlockCost` (or overflows safe integers), OR when the per-input block-cost accumulator (eval + sigma-verification cost, each `floor(jit/10)`; 50 for a storage-rent input) exceeds `maxBlockCost` after an input. A mid-reduction overrun instead propagates `EvalError('cost-limit-exceeded')` unwrapped (from inside `reduceWith`). Callers must catch both.

### Unwrapped errors

`validateStateful` lets these propagate as-is (not caught or re-typed):

| Error class | Source | When |
|---|---|---|
| `EvalError` | `@ergots/ergoscript` | Script evaluation failure; includes `'cost-limit-exceeded'` for per-input cost overrun, `'unparsed-ergotree'` for an input box whose tree degraded, and `'tree-version-above-activated'` from the spend check when a tree's version is above `activatedVersionOfBlock(blockVersion)` at or below 3 |
| `ExprTpeError` (at evaluation) | `@ergots/ergoscript` | A node's type read at one of the JVM's eval-time `checkType` sites throws, as the JVM's `ClassCastException` does there (a class-cast register default that the Deserialize substitution put in untyped is the case). A deliberate reject of a well-formed spend, not malformed bytes |
| `VerifyError` | `@ergots/ergoscript` | Sigma proof structure error (distinct from `script-reduced-false`) |
| `ReaderError` | `@ergots/scorex` | Truncated / malformed VLQ in ergoTree bytes |
| `ErgoTreeParseError` / `ExprParseError` / `SValueParseError` / `ExprTpeError` | `@ergots/ergoscript` | Malformed ergoTree or register bytes in a box whose tree `boxTreeOf` parses on a cache miss (a box not parsed by `@ergots/ergoscript`), including `ErgoTreeParseError('box-context-required')` and `'trailing-bytes'` |
| `ErgoTreeSerializeError` / `ExprSerializeError` / `STypeSerializeError` / `SValueSerializeError` / `SigmaBooleanSerializeError` | `@ergots/ergoscript` | A tree or value that cannot be written: a constructed output's tree (the size checks, the signing message), a register or context-extension value of a parsed or constructed transaction, or the tree of an input box that carries no bytes as received |

---

## Conventions

- **All byte sequences are `Uint8Array`.** Never `Buffer`.
- **`bigint` for `value` and token `amount`.** Both are u64 on the wire; JS `Number` cannot hold the full u64 range.
- **No async surface.** Every function is synchronous.
- **No I/O, no globals.** Pure functions: same inputs always produce the same output.
- **Round-trip invariant.** `serializeTransaction(parseTransaction(b, v))` is byte-equal to `b`'s transaction prefix for every accepted input that is canonically encoded and whose register and context-extension values can all be written (see `parseTransaction`).

---

## See also

- `facts/transaction.md` (repo root) - load-bearing interface contract: count bounds, wire-format layout, and full error taxonomy (wire codec and validation)
- `facts/ergoscript-wire.md` - `parseErgoTreeBytes` / `parseAdditionalRegisters`; box-body grammar shared with `@ergots/ergoscript`'s SBox data parser
- `facts/scorex.md` - `ByteReader` / `ByteWriter` / `blake2b256`; shared codec layer
- `facts/ergoscript-eval.md` - `EvalError` codes; `SValue` / `SType` discriminated unions
- `facts/ergoscript-sigma.md` - `VerifyError` codes; sigma-proof verifier surface
