# API — `@ergots/ergoscript`

Public surface for the ErgoTree wire-format package. The wire format and serialization semantics this implements come from `ergotree-ir` (sigma-rust, branch `integration/ergots`); see [`facts/ergoscript.md`](../../facts/ergoscript.md) in the repo root for the load-bearing interface contract.

## Entry points

| Import path | Purpose |
|---|---|
| `@ergots/ergoscript` | Parse + serialize ErgoTree; address ↔ ErgoTree conversion |

All exports are ESM. The package targets Node ≥ 20 and evergreen browsers; no `Buffer`, `node:crypto`, or other Node built-ins. No WASM.

## Scope

This package ships (as of v0.3.0, published to npm as `@ergots/ergoscript@0.2.0`):

- **Wire format (phase 2a).** Full `parseTree` / `serializeTree` round-trip; byte-identical against sigma-rust on ~63 MIR variants.
- **Evaluator.** `evaluate` / `evaluateWith` / `reduceWith` cover **71 of 71 implementable `Expr` arms** plus a **148-entry method-call handler registry** and **91 `EvalError` codes**. AVL+ membership-proof verification ships via `@ergots/avltree`. Cost validation is complete: the mainnet walk reached tip (h≈1,797,470) with zero unhandled halts. V3 (ErgoTree v6) methods are fully implemented, first-class functions included (lexical closures; `FunDef` as a `ValDef`; type-var-apply reject). Each entry rejects a parsed tree whose version is above the context's known activated script version with `EvalError('tree-version-above-activated')`.
- **Sigma-protocol verifier (phases 2g-medium, 2g-combinators).** `verifySignature` covers the full `SigmaBoolean` 6-variant surface (`TrivialProp`, `ProveDlog`, `ProveDhTuple`, `Cand`, `Cor`, `Cthreshold`).
- **Sigma-verification cost.** `estimateCryptoCost(sb: SigmaBoolean): number` returns the ahead-of-time sigma-protocol verification cost (JitCost units) of a reduced proposition — the cost-companion of `verifySignature`, consumed by `@ergots/transaction`'s block-cost model. Constants are JVM-faithful (`Interpreter.estimateCryptoVerifyCost`): ProveDlog 3980, ProveDhTuple 7140, Cand/Cor `15 + Σ`, Cthreshold `(10+10·nCoefs)+(3+3·nCoefs)·n + 15 + Σ` (the `+15` that the vendored sigma-rust `crypto_cost.rs` omits). See `facts/ergoscript-sigma.md`.

What this package is NOT:

- **NOT a substitute for sigma-rust or a JVM node** on any binding decision. Use this package for tooling (parse / address derivation / simulators / dev frontends) and for unsigned-side prep / preview of script evaluation. For consensus-grade acceptance, combine with sigma-rust.
- **NOT fully free of `'not-implemented-yet'` paths.** 2 defensive `EvalError` sites remain (`eval.ts:240`, `global-vars.ts:136`) — see the `evaluate` coverage caveat below. (The third, the raw BitOp shifts in `bin-op/bit.ts`, left on 2026-09-30: every raw BitOp now rejects with `'unsupported-eval-node'`, as the JVM gives the node no eval.) The wire layer no longer emits `'not-implemented-yet'`: 16 reserved opcodes parse-reject (`ExprParseError 'opcode-reserved'`, mirroring the JVM `CheckValidOpCode` reject), including `FlatMap`/`TrivialPropFalse`/`TrivialPropTrue`. The six opcodes the JVM parses — `TaggedVariable` (`71`), `TrueLeaf` (`7f`), `FalseLeaf` (`80`), `ModQ` (`e7`), `PlusModQ` (`e8`), `MinusModQ` (`e9`) — parse in ergots too: `7f` and `80` as the Boolean constants, and `ModQ` / `ModQArith` / `TaggedVariable` as three `Expr` variants that reject at eval (see the coverage caveat below).

A `evaluate(tree)` success means: the tree parses, the implemented arms hit by execution all returned the documented SValue, and `jitCost` stayed within `jitCostLimit` (if set). It does NOT mean "the script would be accepted by an Ergo full node."

---

## Primary export

```ts
import {
  parseTree, serializeTree, treeByteLength,
  isP2PK, p2pkPublicKey,
  addressFromErgoTree, ergoTreeFromAddress,
  base58Encode, base58Decode,
  parseSValue, serializeSValue,
  parseSType, serializeSType, isTypeWrittenAt, serializeBoxAtTreeVersion,
  parseErgoTreeBytes, parseAdditionalRegisters,
  boxTreeOf, reencodeTreeBytes, seedBoxTree, boxBytesOf, boxIdOf,
  violatesCheckV6Type, sValueStructuralEq,
  parseSigmaBoolean, serializeSigmaBoolean,
  tupleColl,
  isUnparsedTree,
  evaluate, evaluateWith, reduceWith, makeContext,
  activatedVersionOfBlock, checkSoftForkCondition,
  verifySignature, estimateCryptoCost,
  MAX_TREE_SIZE, MAX_PROPOSITION_SIZE, VERSION,
  type ErgoTree, type ParsedErgoTree, type UnparsedErgoTree, type TreeHeader,
  type ParseTreeOptions, type SType, type SValue, type Expr, type ErgoBox,
  type PreHeader, type ContextExtension, type AdditionalRegisters,
  type ArrayClass, type CollClass, type CollValue,
  type Network, type AddressType,
  type EvalOpts, type EvalContext, type SigmaBoolean, type VerifyErrorCode,
  ErgoTreeParseError, ErgoTreeSerializeError, AddressDecodeError,
  ExprParseError, ExprSerializeError, ExprTpeError,
  STypeParseError, STypeSerializeError,
  SValueParseError, SValueSerializeError,
  SigmaBooleanParseError, SigmaBooleanSerializeError,
  EvalError, VerifyError,
} from '@ergots/ergoscript';
```

### `parseTree(bytes, opts?)`

```ts
function parseTree(bytes: Uint8Array, opts?: ParseTreeOptions): ErgoTree;
interface ParseTreeOptions {
  checkType?: boolean;         // rule 1001: the root must type as SigmaProp; default false (lenient)
  activatedVersion?: number;   // the activated script version the tree is parsed under; a signed byte
                               // (-128..127) or omitted (no version context). parseTree sets it on its
                               // reader for the duration of the parse; a tree whose version is above it
                               // from 2 onwards rejects with ErgoTreeParseError('tree-version-above-activated')
  allowTrailingBytes?: boolean; // tolerate bytes after the parsed tree (JVM ErgoTreeSerializer.scala:141-214);
                                // default false (rejects trailing bytes after an unsized tree or beyond a sized tree's declared span)
}
```

Parse the ErgoTree wire format — header byte, optional VLQ-u32 body size, optional segregated constants section, body Expr — into an `ErgoTree`. It mirrors the JVM's `deserializeErgoTree`: the tree is read under a 4096-byte window (`MAX_PROPOSITION_SIZE`), and a size-flagged tree's declared size is used only if the tree degrades.

- **Precondition:** `1 ≤ bytes.length ≤ MAX_TREE_SIZE` (1 MB).
- **Options:** `checkType` applies rule 1001 (the JVM's `CheckDeserializedScriptIsSigmaProp`). It is off by default, as in the JVM's lenient parse, which reads arbitrary-root trees; `{ checkType: true }` is the JVM's `ErgoTree.fromBytes`. Box ingest and address decoding set it. `activatedVersion` is the JVM's `VersionContext.activatedVersion` (sigma-state 6.0.7 `VersionContext.scala:17`): `parseTree` sets it on the fresh reader it parses with, so the tree-version check runs between the size and the constants read (`ErgoTreeSerializer.scala:150-154`), and a nested tree (a Box constant's tree) inherits it. A tree alone has no block, so the option is optional. `@ergots/transaction`'s `parseTransaction` sets this value on its reader before every output tree is parsed. `allowTrailingBytes` (default `false`) skips the envelope `'trailing-bytes'` rejection, matching JVM `ErgoTreeSerializer.deserializeErgoTree` on a reader (`ErgoTreeSerializer.scala:141-214`); use `treeByteLength(tree)` to read the exact byte length consumed by the parse.
- **Returns:** A `ParsedErgoTree`, or, for a size-flagged tree whose constants, body or root check fails soft-forkably (the JVM's `ValidationException`, for example a reserved or unknown opcode, an Option in a pre-v3 tree, a read past the window, rule 1001 with `checkType`, or a method or a type the JVM does not know at the tree's version, rules 1010, 1016, 1017 and 1018, or SFunc data, rule 1009), an `UnparsedErgoTree` holding the tree's declared span as received. Narrow with `isUnparsedTree`. For a canonically encoded tree, `serializeTree` gives the input back (see "Round-trip invariant" below). A tree whose declared size differs from its body parses its whole body and re-serializes with its true size. With default `allowTrailingBytes: false`, bytes after the parse end are tolerated only within a size-flagged tree's declared span (and any trailing byte after an unsized tree rejects); with `allowTrailingBytes: true`, trailing bytes after the consumed span are ignored. The tree-version check is NOT in the degrade set: a size-flagged tree above the activated version throws `'tree-version-above-activated'` and nothing in an enclosing tree degrades on it.
- **Throws:** `ErgoTreeParseError` for the envelope (`'empty'`, `'oversized'`, `'trailing-bytes'`) and the tree parse (`'tree-version-above-activated'`, `'header-version-requires-size'`, `'body-size-overflow'`, `'too-many-constants'`, `'soft-fork-without-size-bit'`, `'nested-tree-truncated'`). Two of those wrap an earlier error, kept as `cause`: a soft-forkable failure in a tree without the size flag throws `'soft-fork-without-size-bit'` (whose `cause` is the inner code, for example `ExprParseError('opcode-reserved')`), and a nested tree (a Box constant's tree) that runs out of input while reading its constants or body, or whose degrade span runs past the end, throws `'nested-tree-truncated'`. A nested tree reads its header and size before that, so a run-out there counts as a run-out of the enclosing tree, not of the nested one. Every other failure surfaces unwrapped from the layer that rejected the bytes: `ExprParseError`, `STypeParseError`, `SValueParseError`, `SigmaBooleanParseError`, `ExprTpeError`, or scorex's `ReaderError` (`'truncated'`, `'vlq-overflow'`, `'max-tree-depth-exceeded'`). **Node construction (2026-09-30):** every node is built as the JVM builds it, with its constructor's, its builder's and its serializer's checks, as soon as its own bytes are read. A failure is an `ExprParseError` construction code (see "`ExprParseError` codes" below) or the `ExprTpeError` of a type read the JVM makes there (a class cast, or `SelectField`'s index out of range), and it is a hard reject, in a size-flagged tree too, with or without `checkType`. Before, an `ExprTpeError` escaped only a root type read under `checkType`. A read past the 4096-byte window, or past a Box constant's candidate window (rule 1014, `'position-limit-exceeded'`), degrades a sized tree and is wrapped for an unsized one, so it never surfaces on its own. Full taxonomy: `facts/ergoscript-wire.md`.

```ts
const tree = parseTree(treeBytes);
if (!isUnparsedTree(tree)) console.log(tree.header.version, tree.constants.length, tree.body.tag);
const boxRules = parseTree(treeBytes, { checkType: true }); // as the JVM parses a box's tree
```

### `treeByteLength(tree)`

```ts
function treeByteLength(tree: ErgoTree): number;
```

Returns the byte length of `tree`, matching JVM `ErgoTree.bytes.length` (`ErgoTree.scala:123-131`):

- For an `UnparsedErgoTree`: `tree.unparsedBytes.length`.
- For a `ParsedErgoTree` returned by `parseTree` or `boxTreeOf`: the exact byte span consumed by the parse (including segregated constants and over-long VLQs as received).
- For a hand-constructed `ParsedErgoTree`: `serializeTree(tree).length` (throws whatever `serializeTree` throws if the hand-built tree is not serializable).

### `serializeTree(tree)`

```ts
function serializeTree(tree: ErgoTree): Uint8Array;
```

Inverse of `parseTree`, written as the JVM's `serializeErgoTree` writes a tree: an `UnparsedErgoTree` as its bytes, a parsed tree from its structure, with the header byte as stored and, for a size-flagged tree, the size of the constants and body actually written. For a canonically encoded `b`, `serializeTree(parseTree(b))` equals `b` byte-for-byte (see "Round-trip invariant" below).

- **Precondition:** `tree` was either returned from `parseTree` or constructed satisfying the type invariants below. Bits 0–4 of `header.rawHeader` (version, size flag, segregation flag) MUST match `header.version`, `header.hasSize` and `header.constantSegregation` (checked at serialize time); bits 5–7 are free and written as stored. `constantTypes.length === constants.length` is required.
- **Returns:** `Uint8Array` of length ≤ `MAX_TREE_SIZE`.
- **Throws:** `ErgoTreeSerializeError` with `code` `'header-inconsistent'` (bits 0–4 of rawHeader do not match the derived `(version, hasSize, segregation)` triple), `'constants-arity-mismatch'`, `'oversized'` (the result would exceed `MAX_TREE_SIZE`) or `'too-many-constants'` (more than 100000 constants, the parse bound). Body-serialize failures surface unwrapped as `ExprSerializeError` (notably `'not-supported'` for the un-encodable `ZkProofBlock` variant), `STypeSerializeError`, `SValueSerializeError` or `SigmaBooleanSerializeError`. Some trees parse but cannot be written, in ergots as in the JVM, so `serializeTree` throws for them: an arity-0/1 tuple type (`'tuple-too-short'`), a FuncValue argument id or ValUse id of 2^31 or more (`'func-value-arg-id-out-of-range'`, `'val-use-id-out-of-range'`), an AvlTree constant's `keyLength` or `valueLengthOpt` of 2^31 or more (`'savltree-key-length-out-of-range'`, `'savltree-value-length-out-of-range'`), an `STypeVar` name whose re-encoding exceeds 255 bytes (`'stypevar-name-length'`), a Box constant whose index is 0x8000 or more (`'sbox-index-out-of-range'`: the JVM holds the index as a Short), and a Boolean-constant collection holding a constant of another type (`'collection-item-not-boolean-constant'`, a tree the JVM already rejects at parse). Hand-built MIR can also reach `ExprSerializeError 'tagged-variable-id-out-of-range'` — a `TaggedVariable` whose `varId` is outside [0, 255], the range the parser reads as a raw byte.

### `isP2PK(tree)` / `p2pkPublicKey(tree)`

```ts
function isP2PK(tree: ErgoTree): boolean;
function p2pkPublicKey(tree: ErgoTree): Uint8Array | null;
```

Recognize a canonical P2PK guarding script and extract its public key.

- **`isP2PK`:** Returns `true` iff the tree's body is `Const(SSigmaProp, ProveDlog(EcPoint))` — or a `ConstPlaceholder` resolving to the same — matching sigma-rust's `Address::P2Pk.script()` recognition (`ergotree-ir/src/chain/address.rs:206-218`).
- **`p2pkPublicKey`:** Returns a fresh defensive copy of the 33-byte compressed secp256k1 public key when `isP2PK(tree)` is true, else `null`. The returned buffer is mutation-safe.
- **Invariant:** Trees whose body is `CreateProveDlog(GroupElement)` (a derived form) are NOT classified as P2PK — sigma-rust only recognizes the canonical `Const(SSigmaProp, _)` form. Using a non-canonical shape would break the address → tree → address round-trip against any other Ergo implementation.

### `addressFromErgoTree(tree, network)` / `ergoTreeFromAddress(address)`

```ts
function addressFromErgoTree(tree: ErgoTree, network: Network): string;
function ergoTreeFromAddress(address: string): ErgoTree;
```

Convert between an `ErgoTree` and a base58check Ergo address.

- **`addressFromErgoTree`:**
  - **Precondition:** `tree` is a valid `ErgoTree`; `network` is `'mainnet'` or `'testnet'`.
  - **Returns:** Base58check Ergo address. If `isP2PK(tree)`, the address is P2PK (content bytes are the 33-byte EcPoint only, NOT the serialized tree); otherwise the address is P2S (content bytes are the full serialized ErgoTree).
  - **Throws:** `AddressDecodeError('unknown-network')` for a `network` other than `'mainnet'` / `'testnet'`.
- **`ergoTreeFromAddress`:**
  - **Precondition:** `address` is a base58check Ergo address with valid checksum and a supported address type.
  - **Returns:** The `ErgoTree` encoded by the address. P2PK addresses are reconstructed by synthesizing canonical bytes (`0x00 0x08 0xcd <33 bytes pubkey>`) and parsing them through `parseTree`, so every returned tree satisfies the same type invariants as a directly parsed one. A P2S address's tree is parsed under the box rules, `parseTree(bytes, { checkType: true })`, as the JVM's address decoder parses it: a root that is not SigmaProp rejects a tree without the size flag (`'soft-fork-without-size-bit'`) and degrades a sized one, so a P2S address can decode to an `UnparsedErgoTree`.
  - **Throws:** `AddressDecodeError` with `.code` in `'bad-base58' | 'too-short' | 'too-long' | 'checksum-mismatch' | 'invalid-p2pk-length' | 'p2sh-unsupported' | 'unknown-type'`. A P2S address carrying malformed tree bytes throws what `parseTree` throws, unwrapped.
- **Round-trip invariant:** For any tree `t` that passes rule 1001 and whose re-parse stays inside the 4096-byte window, and matching network `n`, `ergoTreeFromAddress(addressFromErgoTree(t, n))` parses to a structurally equivalent `ErgoTree`. P2SH addresses are NOT round-trippable through this function (they are derived from a 24-byte hash, not a serialized tree) and decoding one throws `'p2sh-unsupported'`.

### `base58Encode(bytes)` / `base58Decode(s)`

```ts
function base58Encode(bytes: Uint8Array): string;
function base58Decode(s: string): Uint8Array;
```

Base58 (Bitcoin alphabet) codec. Exposed primarily for testing and tooling; address users should prefer `addressFromErgoTree` / `ergoTreeFromAddress` which include the prefix byte and checksum.

- **`base58Encode`:** Leading zero bytes map to leading `'1'` characters (the standard Bitcoin convention). Empty input yields the empty string. Throws `AddressDecodeError` with `code: 'too-long'` if input exceeds the max address byte length.
- **`base58Decode`:** Throws `AddressDecodeError` with `code: 'bad-base58'` on any non-alphabet character or `code: 'too-long'` if input exceeds the max address string length. Empty input yields an empty `Uint8Array`.

### `parseSValue` / `serializeSValue` / `parseSType` / `serializeSType`

```ts
function parseSValue(tpe: SType, treeVersion: number, r: ByteReader, valDefTypes: Map<number, SType>): SValue;
function serializeSValue(tpe: SType, v: SValue, treeVersion: number, w: ByteWriter): void;
function parseSType(r: ByteReader, treeVersion: number): SType;
function serializeSType(tpe: SType, w: ByteWriter): void;
```

**Breaking (2026-09-30): `parseSType` takes a required `treeVersion`,** the tree version in force at the read, as the JVM's `TypeSerializer` reads a type under it (`docs/specs/2026-09-30-jvm-node-construction-design.md` §4a): a tree's header version for its own constants and body, the enclosing tree's for a nested box's registers, and 3 at the top level (the ergo node reads a transaction's registers and context extension at (3, 3) since 6.0). Below 3, type code 9 (UnsignedBigInt, as a primitive id anywhere in a type) fails the JVM's rule 1017 and code 112 (SFunc) rule 1018; primitive ids 10 and 11, and codes 107–111 and 113–255, fail at every version. These are `STypeParseError` `'type-code-primitive-unknown'` (1017) and `'type-code-unknown'` (1018), soft: a size-flagged tree degrades on them. Code 0 is `'type-prefix-invalid'` (the JVM's `InvalidTypePrefix`), hard. `'invalid-type-code'`, which covered all of these, is retired. `parseSValue`'s `treeVersion` is, in the same way, the version the data and a Box value's registers are read at, types included. Two data rules came with it: SFunc data throws the soft `SValueParseError('data-type-not-serializable')` (rule 1009), and a `Coll` whose element type the JVM's `stypeToRType` refuses (an `STypeVar`, or an SFunc of other than one argument or with type parameters, anywhere in it; a tuple element of other than two items is not checked) throws the hard `'coll-elem-type-no-rtype'` before any item, an empty `Coll` included.

Wire-layer SValue and SType codecs. Exposed for downstream consumers that need to parse canonical box / register bytes outside the `ErgoTree` envelope (e.g. the mainnet-validate harness reading per-output `ErgoBox::sigma_serialize` bytes and per-input `ContextExtension` constant blobs). `ByteReader` / `ByteWriter` are from `@ergots/scorex`. Throws `SValueParseError` / `SValueSerializeError` / `STypeParseError` / `STypeSerializeError` on failure. Notably, `SValueParseError 'group-element-invalid-point'` (F5 batch 4): a `GroupElement` payload whose lead byte is non-`0x00` must curve-decode (SEC1 compressed secp256k1) or the parse throws — applies wherever GE data parses (body/segregated constants, box registers, `deserializeTo[GroupElement]`, and the `deserializeTo[Header]` hydration leg's minerPk/powOnetimePk); `0x00`-lead payloads normalize to the canonical 33-zero identity instead. Notably also (F5 batch 5): `SBox` payloads parse under a **4096-byte lazy candidate window** — the candidate span (value → registers; `txId`/`index` outside) arms `positionLimit = position + 4096` (JVM `ErgoBox.MaxBoxSize`; `ErgoBoxCandidate.scala:191-192`/`:235`; rule 1014 `CheckPositionLimit`), and a read beginning past the window surfaces as scorex `ReaderError('position-limit-exceeded')` from `parseSValue`; inside a tree (a Box constant) that is rule 1014, which degrades a sized tree and is wrapped as `'soft-fork-without-size-bit'` by an unsized one. An `SBox`'s tree is parsed under the box rules and its registers in the JVM's order (see `parseErgoTreeBytes` / `parseAdditionalRegisters` below), so their errors surface too, unwrapped: `ErgoTreeParseError`, `ExprParseError`, `ExprTpeError` and scorex `ReaderError` among them. A register whose data is malformed rejects with its data's error (for example `ReaderError('truncated')`), before rule 1019 (`'register-v6-type'`) runs on the complete value. There is NO token-count parse rule — the raw-u8 count's natural ceiling (255) is the only count bound (the former >122 gate, mirroring sigma-rust's `BoundedVec` cap, is removed); serialize-side, `SValueSerializeError 'sbox-tokens-out-of-range'` is re-scoped to >255 (the u8 wire ceiling; JVM `putUByte`). Full taxonomy in `facts/ergoscript-wire.md`.

`serializeSValue` writes the length of a `Coll[Byte]` or `Coll[Boolean]` slot before requiring the matching primitive backing array. An array of a different class, even one of length zero, raises `SValueSerializeError('type-value-mismatch')` (`CoreDataSerializer.scala:57-62`, sigma-state 6.0.7).

### `isTypeWrittenAt` / `serializeBoxAtTreeVersion`

```ts
function isTypeWrittenAt(t: SType, treeVersion: number): boolean;
function serializeBoxAtTreeVersion(box: ErgoBox, treeVersion: number): Uint8Array;
```

The JVM's version-aware write of a type and of a full box inside a version context.

- **`isTypeWrittenAt`:** `false` for a function type below tree version 3 (the JVM's `TypeSerializer.scala:112` has no case for `SFunc` below v3), in a collection's or an Option's element and in a tuple's items too. The predicate `serializeBoxAtTreeVersion` consults for each of a box's R4–R9 registers, and for every Box nested in a register's value.
- **`serializeBoxAtTreeVersion`:** the JVM's write of a full box at the given tree version. It checks the type of each of R4 to R9 with `isTypeWrittenAt`, in every Box nested in a register's value too, throws `STypeSerializeError('sfunc-tree-version-too-low')` where the predicate refuses, and then writes the box. `@ergots/transaction`'s `validateStateful` calls `serializeBoxAtTreeVersion(box, 1)` on every output (the JVM's default write of an output, outside any version context), and wraps a failure as `TxValidationError('output-not-serializable')` with the serializer's error as `cause`. `serializeSType` keeps its no-version signature: a boxed callsite checks the type with `isTypeWrittenAt` first.

### `parseErgoTreeBytes` / `parseAdditionalRegisters`

```ts
function parseErgoTreeBytes(r: ByteReader, valDefTypes?: Map<number, SType>): Uint8Array;
function parseAdditionalRegisters(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): AdditionalRegisters;
type EvaluatedValueEntry = { tpe: SType; value: SValue; expr?: Expr; opaqueBytes?: Uint8Array };
type AdditionalRegisters = Record<number, EvaluatedValueEntry | undefined>;
```

Reader-based ErgoBox sub-structure readers, factored out of the `SBox` data parser and consumed by `@ergots/transaction`'s ErgoBoxCandidate codec so the box-body grammar lives in one place. Both advance the shared `ByteReader` in place.

- **`parseErgoTreeBytes`** parses one ergoTree on the reader it arrives on, under the box rules: the parse of `parseTree(…, { checkType: true })`, as the JVM's box parser parses a box's tree, so rule 1001 applies here where the bare `parseTree` is lenient. It returns the tree's span as received, a detached copy, declared size included: a box's R1 and `propositionBytes`. It leaves the cursor where the JVM continues reading the box: the parse end for a tree that parses, whatever its declared size says, and the end of the declared span for a tree that degrades. It seeds the box-tree cache with the tree it parsed, so `boxTreeOf` and `reencodeTreeBytes` on the returned bytes reuse this parse. It throws what the tree parse throws, including `ExprTpeError`; an unsized tree whose root is not SigmaProp rejects with `ErgoTreeParseError('soft-fork-without-size-bit')`.
- **`parseAdditionalRegisters`** reads a raw `u8` count followed by evaluated values for R4 through R9. Constants carry their decoded data. Group generators, tuples and collections carry their expression in `expr` and compute `value` on first access. Rule 1019 checks each node after expression parsing finishes (`ErgoBoxCandidate.scala:226-234`).

`parseEvaluatedValue(r, treeVersion, valDefTypes)` exposes the shared decoder used by registers and extensions. `serializeEvaluatedValue(entry, w, treeVersion)` writes the expression or constant. A caller-built entry can supply legacy `opaqueBytes`.

Full shape and failure surface in `facts/ergoscript-wire.md` § "ErgoBox sub-structure readers".

### `boxTreeOf` / `reencodeTreeBytes` / `seedBoxTree` / `boxBytesOf` / `boxIdOf`

```ts
function boxTreeOf(ergoTreeBytes: Uint8Array): ErgoTree;
function reencodeTreeBytes(ergoTreeBytes: Uint8Array): Uint8Array;
function seedBoxTree(ergoTreeBytes: Uint8Array, tree: ErgoTree): void;
function boxBytesOf(box: ErgoBox): Uint8Array;
function boxIdOf(box: ErgoBox): Uint8Array;
```

The JVM keeps a box's tree bytes as received for R1 and `propositionBytes`, and writes the tree re-encoded from its parsed structure wherever it re-serializes the box. `ErgoBox` carries only the bytes (`ergoTreeBytes`), so the parsed tree lives in a cache beside them, keyed by the `Uint8Array` instance.

- **`boxTreeOf(ergoTreeBytes)`** returns the box's tree under the box rules: the tree box ingest (`parseErgoTreeBytes`) parsed for these bytes, or, for bytes that did not come through box ingest, one standalone parse with `checkType: true`. On such a miss, a size-flagged tree whose own reads run out of input (a nested tree's header and size reads count as its own) is an `UnparsedErgoTree` over the bytes when they are its declared span (`bodyPos + declared` bytes; with a size that is negative as an Int, that span can end inside the size field, and bytes that end there are a span only when some size the JVM reads begins with them: `09 fe ff ff`, not `09 fe`), and otherwise the run-out propagates; a nested tree that runs out of input while reading its constants or body, or whose degrade span runs past the end, throws `ErgoTreeParseError('box-context-required')`, since the result depends on the bytes after this tree in its box; bytes after the parse end throw `'trailing-bytes'`; any other failure propagates. The result is shared by every caller and must not be mutated.
- **`reencodeTreeBytes(ergoTreeBytes)`** is `serializeTree(boxTreeOf(ergoTreeBytes))`, cached: the bytes the JVM writes for the tree when it re-serializes the box. A parsed tree is written with its true size, an unparsed one as received. It throws what `boxTreeOf` and `serializeTree` throw; a failure is not cached. The result must not be mutated.
- **`seedBoxTree(ergoTreeBytes, tree)`** attaches a tree you parsed yourself to those bytes, as a JVM box built from an `ErgoTree` object carries its tree.
- **`boxBytesOf(box)` / `boxIdOf(box)`** are the JVM's `ErgoBox.bytes` and `ErgoBox.id`: for a box that came off the wire, the bytes the parser retained, as received; otherwise the box re-serialized, with its tree re-encoded. The id is `blake2b256` of those bytes, memoized per box.

Every box serialization in this package (`serializeSValue` of an `SBox`, and a constructed box's bytes and id) writes `reencodeTreeBytes(box.ergoTreeBytes)`; `ergoTreeBytes`, R1, `propositionBytes` and a parsed box's bytes and id stay as received. Keep the bytes a box was parsed with: a copy (for example from `slice()`) misses the cache, and although a miss re-parses most spans to the same tree, it throws for an empty span and for one whose nested tree read past its end. To copy, seed the copy: `seedBoxTree(copy, boxTreeOf(original))`. Never mutate `ergoTreeBytes` after first use. See `facts/ergoscript-wire.md` § "Box trees".

### `violatesCheckV6Type` / `sValueStructuralEq`

```ts
function violatesCheckV6Type(tpe: SType): boolean;
function sValueStructuralEq(a: SValue, b: SValue): boolean;
```

`violatesCheckV6Type` implements rule-1019 `CheckV6Type`. It returns true when a type contains `SOption`, `SHeader` or `SUnsignedBigInt`, including inside tuples and collections. `sValueStructuralEq` implements uncosted Scala value equality for storage-rent register equality (`ErgoInterpreter.scala:47-51`), applying the ErgoTree v3+ pair-collection rule (`scalaBoxedEqual(a, b, 3)`): boxed integral values compare across widths; collections check equal length and runtime item type and dispatch by shape (`CollsOverArrays.scala:142-154`, `:162-176`, `:276-288`: array vs array via `Objects.deepEquals`, pairs vs pairs recursively on `ls`/`rs`, and pairs vs `Tuple2[]` array via component-wise `Objects.deepEquals` under the tree v3+ rule, verdict-identical for registers read from bytes); boxes compare by id; group elements compare by point. `@ergots/transaction` uses it for storage-rent register equality after checking the declared register types. See `facts/ergoscript-wire.md` § "Shared rules for `@ergots/transaction`".

### `parseSigmaBoolean` / `serializeSigmaBoolean`

```ts
function parseSigmaBoolean(r: ByteReader): SigmaBoolean;
function serializeSigmaBoolean(sb: SigmaBoolean, w: ByteWriter): void;
```

Bare `SigmaBoolean` wire round-trip (opcode + payload — the inner proposition tree, NOT an `SSigmaProp` SValue). Exposed for wire-conformance consumers that round-trip canonical `SigmaBoolean` bytes directly. Throws `SigmaBooleanParseError` / `SigmaBooleanSerializeError` on failure. Notably, `SigmaBooleanParseError 'ec-point-invalid'` (F5 batch 4): `ProveDlog.h` and `ProveDhTuple` `g`/`h`/`u`/`v` leaf points get the same validate+normalize as the SValue GE arm — `0x00`-lead → canonical identity, non-`0x00`-lead must curve-decode or the parse throws (the serializer checks the 33-byte length, `SigmaBooleanSerializeError('ec-point-length')`). A CTHRESHOLD's `k` and child count are checked where the JVM checks them: each above 0xFFFF as it is read, and `k` against the count, and the count against 255, after the children.

### Constants

| Name | Value | Meaning |
|---|---|---|
| `MAX_TREE_SIZE` | `1_048_576` | Max input bytes for `parseTree` (1 MB; defensive cap against adversarial input) |
| `MAX_PROPOSITION_SIZE` | `4096` | The tree's read window (JVM `SigmaConstants.MaxPropositionBytes`): a read that begins past `start + 4096` degrades a size-flagged tree and rejects an unsized one |
| `VERSION` | `'0.5.0'` | Package version string |

---

## Round-trip invariant

For any canonically encoded byte sequence `b` accepted by `parseTree`:

```
serializeTree(parseTree(b)) === b   (byte-equal)
```

This holds for every ErgoTree variant the package ships. The corpus test asserts this on 255 passing fixtures plus 1 mainnet-fixture stub plus 6 fixtures flagged `known_unstable` (sigma-rust itself does not round-trip them; tracked inline in the fixture JSON).

The exceptions, all adversarial-only, are in `facts/ergoscript-wire.md` § "Round-trip invariant":
- **Non-canonical encodings** re-serialize canonically, as the JVM's writer does: an Option tag above `0x01`, an identity GroupElement with a non-zero tail, a declared size that differs from the body, and a node read under another opcode than the one its JVM companion writes (a Boolean-constant collection read as `0x83` is written `0x85`, a method call without arguments read as `0xdc` is written `0xdb`). The JVM's pre-v3 builder also rewrites arithmetic operands (inserting and dropping `Upcast`s), which ergots does not model (residual 11). One does not: an AvlTree value's flags byte is written as received, where the JVM keeps only bits 0–2 (`facts/transaction.md` Known residual 3). The declared size does not bound the parse: a tree declaring more ("over") or fewer ("under") bytes than its body parses the whole body and re-serializes with its true size, so `09 03 08 d3` and `09 01 08 d3` both give `09 02 08 d3`. `parseTree` tolerates bytes after the parse end that lie within a size-flagged tree's declared span; a byte beyond it throws `'trailing-bytes'`.
- **Trees that parse but cannot be written** throw from `serializeTree`, as the JVM's writer does (see `serializeTree` above).

A box keeps its tree's bytes as received on `ErgoBox.ergoTreeBytes`, and every box re-serialization writes the tree re-encoded (see `boxTreeOf` / `reencodeTreeBytes` above).

---

## Types

### `ErgoTree`

```ts
type ErgoTree = ParsedErgoTree | UnparsedErgoTree;   // narrow with isUnparsedTree(tree)

interface ParsedErgoTree {
  header: TreeHeader;
  constantTypes: SType[];   // parallel to `constants`; required for byte-exact re-serialize
  constants: SValue[];      // empty when header.constantSegregation === false
  body: Expr;               // root expression
}

interface UnparsedErgoTree {  // a size-flagged tree that failed soft-forkably: kept, not parsed
  header: TreeHeader;
  unparsedBytes: Uint8Array;  // the tree's declared span as received; serializeTree writes it back
  error: Error;               // the failure that degraded it (diagnostic only)
}
```

An `UnparsedErgoTree` cannot be evaluated: `evaluate` / `evaluateWith` / `reduceWith` throw `EvalError('unparsed-ergotree')`, so a box locked by one cannot be spent.

### `TreeHeader`

```ts
interface TreeHeader {
  version: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7; // bits 0..2 of rawHeader
  hasSize: boolean;                        // bit 3: VLQ-u32 body size follows
  constantSegregation: boolean;            // bit 4: segregated constants section
  rawHeader: number;                       // original byte; bits 0–4 match the fields above, bits 5–7 are free
}
```

`rawHeader` is the on-wire byte. The `version`, `hasSize`, `constantSegregation` fields are derived projections kept on the struct so callers don't need to re-decode bits. `serializeTree` writes `rawHeader` as stored, bits 5–7 included (the JVM writes the header byte as stored and never inspects them), but validates that its bits 0–4 match the derived fields — a hand-constructed `ErgoTree` with inconsistent fields is rejected at serialize time with `'header-inconsistent'`.

### `SType`

```ts
type SType =
  | { tag: 'SBoolean' } | { tag: 'SByte' } | { tag: 'SShort' }
  | { tag: 'SInt' }     | { tag: 'SLong' } | { tag: 'SBigInt' }
  | { tag: 'SUnsignedBigInt' }                     // v6 P2a — type code 9; read from tree v3 (rule 1017 below it)
  | { tag: 'SGroupElement' } | { tag: 'SSigmaProp' } | { tag: 'SBox' }
  | { tag: 'SAvlTree' } | { tag: 'SUnit' } | { tag: 'SAny' }
  | { tag: 'SHeader' }  | { tag: 'SPreHeader' } | { tag: 'SContext' }
  | { tag: 'SGlobal' }  | { tag: 'SString' }
  | { tag: 'SColl';     elem: SType }
  | { tag: 'STuple';    items: SType[] }
  | { tag: 'SOption';   elem: SType }
  | { tag: 'SFunc';     args: SType[]; result: SType; tpeParams: STypeVar[] }
  | { tag: 'STypeVar';  name: string };
```

Closed discriminated union over the ErgoScript type system. Mirrors sigma-rust's `ergotree-ir/src/types/stype.rs`. `SUnsignedBigInt` (v6 P2a, type code 9) and `SFunc` (type code 112) are first-class variants, which the wire parser reads only at tree version 3 or later, as the JVM's type deserialization does (see `parseSType` above).

### `SValue`

```ts
type SValue =
  | { kind: 'Boolean';      value: boolean }
  | { kind: 'Byte';         value: number }    // i8 range, but stored as number
  | { kind: 'Short';        value: number }    // i16 range
  | { kind: 'Int';          value: number }    // i32 range
  | { kind: 'Long';         value: bigint }    // i64 range
  | { kind: 'BigInt';       value: bigint }    // signed-256 constants. Evaluation below tree v3 can produce wider values.
  | { kind: 'UnsignedBigInt'; value: bigint }  // v6 P2a — unsigned-256 range [0, 2^256-1]; distinct codec from BigInt
  | { kind: 'GroupElement'; value: Uint8Array }    // 33-byte compressed secp256k1
  | { kind: 'SigmaProp';    value: SigmaBoolean }  // structural 6-variant union
  | { kind: 'Box';          value: ErgoBox }
  | { kind: 'AvlTree';      value: AvlTreeData }
  | { kind: 'Unit' }
  | { kind: 'Coll';         elem: SType; items: SValue[]; cls?: CollClass }
  | { kind: 'Tuple';        items: SValue[] }    // holds exactly two items; a tuple value of any other arity is a Coll[Any], per facts/ergoscript-eval.md "Tuples and non-pair tuple values"
  | { kind: 'Option';       elem: SType; value: SValue | null }
  | { kind: 'Lambda';       closure: Closure }
  | { kind: 'Context' }                        // phase 2g.5 — Context Expr arm sentinel
  | { kind: 'Global' }                         // phase 2g.6 — Global Expr arm sentinel
  | { kind: 'PreHeader'; value: PreHeader }    // phase 2g.6 — chain-state PreHeader value carrier
  | { kind: 'Header'; value: Header };         // phase 2h-c.1 — chain-state Header value carrier
```

Runtime-value discriminated union. Composite kinds (`Coll`, `Option`) carry their element type explicitly because the wire format does not always encode it unambiguously (empty `Coll`, `None` for `SOption`). `Context`/`Global`/`PreHeader`/`Header` are evaluator-internal sentinels never produced at the top level by honest trees; they appear as intermediate values when evaluating context-access methods.

A `Coll` value carries an optional `cls: CollClass` — the class of the JVM's `Coll[A]` object the value stands for (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala`): array shape over a primitive or reference array, or a pair of two sides. Every value built inside this package has `cls` set, and the evaluator reads it where the JVM reads the class (`getOrElse` on a specialised or pair receiver, `patch` / `updated` / `updateMany` / `append` stores, `startsWith` / `endsWith` casts, `map` / `flatMap` through the result's array). A `Coll` handed in without `cls` reads as the data reader's class for its `elem` (`CoreDataSerializer.deserializeColl`, `:166-191`): `Coll[Boolean]` and `Coll[Byte]` specialised over the primitive array, a pair-item type as `PairOfCols` with plain sides, every other item type as the plain class over its item's class tag. A consumer building a `Coll` by hand for a context (a register value, a context-extension value) may leave `cls` out: the evaluator reads the data reader's class, as the JVM does for a value that reaches an evaluation through its data codec. The two error codes a class decision raises, `'coll-class-cast'` (a value or array cast to another class) and `'coll-array-store'` (an array refuses a store), live in `facts/ergoscript-eval.md`.

A `Tuple` value holds exactly two items, as the JVM's `Tuple2` does. A tuple value of any other arity is a `Coll` with `elem` the JVM's `SAny` (`SANY_JVM`) and `cls: { shape: 'array', specialised: false, array: 'Object' }` — the plain class over `Object[]` that the JVM's `Colls.fromArray(arr)(sigma.AnyType)` gives (`CoreDataSerializer.scala:139-144`, `Evaluation.toDslTuple` `core/shared/src/main/scala/sigma/Evaluation.scala:99-102`). A collection of non-pair tuples takes `elem: SColl(SAny)` (`CoreDataSerializer.scala:179-180`). A `Tuple` expression in a register gives this `Coll[Any]` at every arity, two included, when the value is read (`values.scala:818-822`); the context-extension reader (`@ergots/transaction`'s `parseContextExtension`) reads a Constant only, so an extension value that is a `Tuple` expression is refused at the read. The two routes that give a script such a value — a data constant and a `Tuple` expression in a register — are the inputs to the readers that cast a collection's array (`AtLeast`, the hashes, `ByteArrayToBigInt`, the AvlTree key and proof arguments, `Global.powHit`'s byte arguments, and `Append` against a primitive-backed operand); each refuses a `Coll[Any]` with `'coll-class-cast'`. `AvlTree.updateDigest` stores the collection unread (`CAvlTree.scala:31-34`), so `'coll-class-cast'` surfaces at the first byte consumer — verifier creation (`CAvlTreeVerifier.scala:55-59`) or serialization (`AvlTreeData.scala:73-79`). `SelectField` answers on a `kind: 'Tuple'` value only; a `Coll[Any]` is a type error (`'select-field-non-pair'`). At each JVM `checkType` site, a value whose runtime class disagrees with the node's concrete static type (`SType.scala:187-213`, including a `Coll[Any]` under a pair type or an erased primitive read from a non-byte `SAvlTree.digest`) is `'checked-value-class'`; a declared type of the JVM's `SAny` or `NoType`, a non-pair `STuple`, a non-unary `SFunc`, `SString`, or `SUnsignedBigInt` in a tree below version 3 (`SType.scala:194`, `:200-205`, `:212`) at those sites is `'unsupported-value-type'`. See `facts/ergoscript-eval.md`, "Tuples and non-pair tuple values", for the full rule and the writer's `fromDslTuple` behaviour.

`SigmaProp.value` is a structural `SigmaBoolean` (6-variant discriminated union — see `facts/ergoscript-sigma.md`). Wire parse + serialize is byte-identical against sigma-rust; structural access is consumed by `verifySignature` and by the `SigmaPropBytes` evaluator arm.

### `tupleColl(items)`

```ts
function tupleColl(items: SValue[]): CollValue;
```

Build the `Coll[Any]` the JVM data reader gives for a tuple of another arity than two (`CoreDataSerializer.scala:139-144` through `Evaluation.toDslTuple` `core/shared/src/main/scala/sigma/Evaluation.scala:99-102`). The `CollValue` is `Extract<SValue, { kind: 'Coll' }>` — a narrowing of the `SValue` union to its `Coll` member — with `elem: SANY_JVM`, `items` as given, and `cls: { shape: 'array', specialised: false, array: 'Object' }` (the plain class over `Object[]`). `SANY_JVM` is the one `SAny` object the readers recognise by identity (told from ergots' own `SAny` by `===`).

A caller that binds a tuple value of another arity than two at an extension or register position uses this builder: the collection's `elem` is identity-sensitive, and this is the one API that produces it. `items` is one `SValue` per tuple item, in order (`items[0]` is `t._1`, `items[1]` is `t._2`, and so on). A pair stays `{ kind: 'Tuple', items }` — the builder is for non-pair arities.

A tuple collection is told by the identity of its `elem` object: the one `SANY_JVM` object `tupleColl` places on it. A `kind: 'Coll'` whose `elem` is a structural `{ tag: 'SAny' }` object (not `SANY_JVM` by `===`) is not a tuple collection to the evaluator. Consequences for such a value, each pinned by a unit test in `packages/ergoscript/test/coll/structural-sany-elem.test.ts`:

- The value writer (`serializeSValue` at an `STuple` type, `wire/serialize-svalue.ts`) refuses with `SValueSerializeError('type-value-mismatch')` — `tupleItems` matches by the object identity of `SANY_JVM` and returns `null` on any other `SAny` object.
- The five lambda-applying Coll arms (Filter / Exists / ForAll / MapColl / SColl.flatMap) check each item per lambda application via `Value.checkType` (`values.scala:1074`, `SType.scala:187-213`), raising `'unsupported-value-type'` on a non-pair `STuple` parameter type and `'checked-value-class'` on a runtime class mismatch.
- `SelectField` refuses with `EvalError('select-field-input-not-tuple')` — its class check for a non-pair-value input fires first on a `kind: 'Coll'`, before the tupleColl-identity branch that gives `'select-field-non-pair'`.
- `SizeOf` and `ByIndex` still answer — they iterate on `items` and have no `elem` identity test.

`makeContext` does not normalise: a register or extension entry whose declared type is a non-pair `STuple` and whose value is a `Coll` built outside `tupleColl` with a structural `SAny` keeps that structural `elem`. A caller that builds a tuple collection for a harness binding uses `tupleColl`.

### `CollClass` / `ArrayClass`

```ts
type PrimitiveArrayClass = 'boolean' | 'byte' | 'short' | 'int' | 'long'
type ReferenceArrayClass =
  | 'Object' | 'Coll' | 'Tuple2' | 'Option' | 'BigInt' | 'UnsignedBigInt' | 'GroupElement' | 'SigmaProp'
  | 'Box' | 'AvlTree' | 'Header' | 'PreHeader' | 'String' | 'Unit' | 'Context' | 'Global' | 'Function1'
type ArrayClass = PrimitiveArrayClass | ReferenceArrayClass
type CollClass =
  | { shape: 'array'; specialised: boolean; array: ArrayClass }   // CollOverArray
  | { shape: 'pairs'; ls: CollClass; rs: CollClass }              // PairOfCols
  | { shape: 'unknown' }                                          // an empty collection whose array ergots cannot name
```

The JVM's `Coll[A]` is either `CollOverArray[A]` (`CollsOverArrays.scala:11`) — the plain class, or the specialised subclass for one primitive item type, over an array of a primitive kind or of one reference class — or `PairOfCols[L, R]` (`:274`) — two collections, one per side, each with its own `CollClass`. `ArrayClass` is the runtime class of the underlying array, as `stypeToRType` reports it: `'Object'` for a `Coll[Any]`, `'byte'` for `Coll[Byte]`, and so on. `elem` is the JVM's `tItem`, the runtime item type, which can differ from the static type of the expression that produced the value (an empty left operand of `append` returns the right operand unread, whatever its item type). The `'unknown'` member marks one empty collection whose array ergots cannot name: a `map` or `flatMap` whose mapper's static range ergots types as `SAny` (no signature entry for the body's method call) and whose input is empty. Every reader by class takes it by the rule an empty collection of the receiver's own class gives — `append`, `patch`, `startsWith`, `endsWith`, `updateMany` as an operand, and by each operation's empty-receiver rule as a receiver. The JVM has the real range at that call and gives the collection its array; ergots carries the marker, so a well-typed script with a fallback-typed empty operand is accepted by every reader. See `facts/ergoscript-eval.md`, "A collection's class", for the full rule.

### `Expr`

`Expr` is a 72-variant discriminated union keyed on `tag` over MIR nodes. Each variant's payload mirrors sigma-rust's `mir/<variant>.rs` struct fields, except four JVM-only ones with no sigma-rust MIR counterpart: `LastBlockUtxoRootHash` (the bare `0xa6` op-form), and the three node kinds the JVM parses and never evaluates — `ModQ { input }`, `ModQArith { op: 'PlusModQ' | 'MinusModQ', left, right }` and `TaggedVariable { varId, tpe }` (see `facts/ergoscript-wire.md`, `The six opcodes the JVM parses`). `ModQ`'s one operand and `ModQArith`'s two are read with no operand check; the static type of `ModQ` and `ModQArith` is `SBigInt`, and the static type of `TaggedVariable` is the `tpe` read after the `varId` byte. Full per-variant shapes live in `packages/ergoscript/src/mir/types.ts`. The variants are:

`Append`, `Const`, `ConstPlaceholder`, `SubstConstants`, `ByteArrayToLong`, `ByteArrayToBigInt`, `LongToByteArray`, `Collection`, `Tuple`, `CalcBlake2b256`, `CalcSha256`, `Context`, `Global`, `GlobalVars`, `LastBlockUtxoRootHash`, `FuncValue`, `Apply`, `MethodCall`, `PropertyCall`, `BlockValue`, `ValDef`, `ValUse`, `If`, `BinOp`, `And`, `Or`, `Xor`, `Atleast`, `LogicalNot`, `Negation`, `BitInversion`, `OptionGet`, `OptionIsDefined`, `OptionGetOrElse`, `ExtractAmount`, `ExtractRegisterAs`, `ExtractBytes`, `ExtractBytesWithNoRef`, `ExtractScriptBytes`, `ExtractCreationInfo`, `ExtractId`, `ByIndex`, `SizeOf`, `Slice`, `Fold`, `Map`, `Filter`, `Exists`, `ForAll`, `SelectField`, `BoolToSigmaProp`, `Upcast`, `Downcast`, `CreateProveDlog`, `CreateProveDhTuple`, `SigmaPropBytes`, `SigmaPropIsProven`, `ZkProofBlock`, `DecodePoint`, `SigmaAnd`, `SigmaOr`, `GetVar`, `DeserializeRegister`, `DeserializeContext`, `MultiplyGroup`, `Exponentiate`, `XorOf`, `TreeLookup`, `CreateAvlTree`, `ModQ`, `ModQArith`, `TaggedVariable`.

### `Network` / `AddressType`

```ts
type Network = 'mainnet' | 'testnet';
type AddressType = 'P2PK' | 'P2S';
```

P2SH addresses can be decoded for prefix inspection but are NOT representable as a parsable `ErgoTree` (they're derived from a 24-byte hash) and are rejected with `'p2sh-unsupported'`.

---

## Error classes

Every exported error class extends `Error` and carries a `.code: string` for programmatic dispatch.

```ts
class ErgoTreeParseError        extends Error { readonly code: string; cause?: unknown }  // cause: the standard Error.cause
class ErgoTreeSerializeError    extends Error { readonly code: string }
class ExprParseError            extends Error { readonly code: string }
class ExprSerializeError        extends Error { readonly code: string }
class STypeParseError           extends Error { readonly code: string }
class STypeSerializeError       extends Error { readonly code: string }
class SValueParseError          extends Error { readonly code: string }
class SValueSerializeError      extends Error { readonly code: string }
class SigmaBooleanParseError    extends Error { readonly code: string }
class SigmaBooleanSerializeError extends Error { readonly code: string }
class AddressDecodeError        extends Error { readonly code: string }
class ExprTpeError              extends Error { readonly code: string }
```

These surface from `parseTree` / `serializeTree` (and the `parseSType` / `serializeSType` / `parseSValue` / `serializeSValue` / `parseSigmaBoolean` / `serializeSigmaBoolean` codecs) UNWRAPPED — callers see the innermost typed failure and can classify it by `instanceof`. The tree parse wraps two failures in an `ErgoTreeParseError` whose `cause` is the original error: a soft-forkable failure in a tree without the size flag (`'soft-fork-without-size-bit'`) and a nested tree that runs out of input while reading its constants or body, or whose degrade span runs past the end (`'nested-tree-truncated'`). The mir-layer type-inference error `ExprTpeError` is root-exported since 2026-09-28: rule 1001 lets it escape a box-rules parse (`parseErgoTreeBytes`, `parseTree(bytes, { checkType: true })`) as a hard reject. Since 2026-09-30 it also escapes any parse, from a type read made while a node is built, and `evaluate` / `evaluateWith` / `reduceWith`, from a type read at one of the JVM's eval-time `checkType` sites (see `evaluate`). One typed error that can escape is NOT root-exported: scorex's `ReaderError` (imported from `@ergots/scorex`). The full wire-layer error taxonomy with every emitted code is documented in `facts/ergoscript-wire.md` § "Error taxonomy (wire-layer error classes)" (runtime/evaluator codes live in `facts/ergoscript-eval.md`).

### `ErgoTreeParseError` codes

| Code | Meaning |
|---|---|
| `'empty'` | Input bytes have length 0 |
| `'oversized'` | Input bytes exceed `MAX_TREE_SIZE` |
| `'tree-version-above-activated'` | The reader's `activatedVersion` is set and is 2 or more, and the tree's header version is above it. The JVM's `IllegalArgumentException` from `VersionContext`'s constructor (`VersionContext.scala:20`), which the serializer's inner catch turns into `SerializerException` (`ErgoTreeSerializer.scala:191-193`). Not in the degrade set: a size-flagged tree rejects, nothing in an enclosing tree degrades on it. A reader without `activatedVersion` set makes no check |
| `'trailing-bytes'` | Bytes after the parse end: after an unsized tree, or beyond a size-flagged tree's declared span (bytes within the span are tolerated). `boxTreeOf` rejects any |
| `'body-size-overflow'` | A size-flagged tree degrades, and its declared span (`bodyPos − start + declared`, as an Int) is negative or runs past the end of the input (for a nested tree, past the end is `'nested-tree-truncated'`). A declared size is otherwise ignored |
| `'too-many-constants'` | Segregated-constant count above 100000 (the JVM's `safeNewArray` bound); a count that wraps negative as an Int reads no constants |
| `'header-version-requires-size'` | Tree header with version > 0 and the size bit (0x08) clear (rule-1012 `CheckHeaderSizeBit`; all 3 ingresses: main, substConstants template, box-carried script) |
| `'soft-fork-without-size-bit'` | A tree without the size flag failed soft-forkably (for example a reserved opcode, or with `checkType` a root that is not SigmaProp); `cause` is the original error. The JVM's `SerializerException` for this case |
| `'nested-tree-truncated'` | A nested tree (a Box constant's tree) ran out of input while reading its constants or body, or its degrade span ran past the end; `cause` is the original error. A run-out in the nested tree's header or size read is not marked |
| `'box-context-required'` | `boxTreeOf` / `reencodeTreeBytes` on bytes that did not come through box ingest, whose nested tree ran out of input while reading its constants or body, or whose nested degrade span ran past the end: the result depends on the bytes after this tree in its box. Seed the tree, or parse the box |

`'root-not-sigma-prop'` (rule 1001) never escapes on its own: it degrades a sized tree (as `UnparsedErgoTree.error`) and is the `cause` of `'soft-fork-without-size-bit'` for an unsized one.

### `ErgoTreeSerializeError` codes

| Code | Meaning |
|---|---|
| `'header-inconsistent'` | Bits 0–4 of `rawHeader` do not match the derived `(version, hasSize, segregation)` triple (bits 5–7 are written as stored, as the JVM writes them) |
| `'constants-arity-mismatch'` | `constantTypes.length !== constants.length` |
| `'oversized'` | The serialized tree would exceed `MAX_TREE_SIZE` |
| `'too-many-constants'` | More than 100000 constants, the parse bound |

### `ExprParseError` codes: node construction and method lookups (2026-09-30)

The full list is in `facts/ergoscript-wire.md` § "Error taxonomy"; these are the codes the JVM's node construction and method lookup added (`docs/specs/2026-09-30-jvm-node-construction-design.md` §§3, 4a). Each construction code is a hard reject, a size-flagged tree included, and stands for the JVM exception in parentheses; the two lookup codes are soft, so a size-flagged tree degrades on them.

| Code | When thrown |
|---|---|
| `'numeric-cast-target-not-numeric'` | An `Upcast` or `Downcast` whose target type is not numeric (`asNumType`, a `ClassCastException`) |
| `'numeric-cast-input-not-numeric'` | An `Upcast` or `Downcast` whose input is not numeric, the JVM's `NoType` included (`IllegalArgumentException`) |
| `'negation-input-not-numeric'`, `'bit-inversion-input-not-numeric'` | A `Negation` or `BitInversion` input that is neither numeric nor the JVM's `NoType` (`IllegalArgumentException`) |
| `'bit-op-operand-not-numeric'` | A `BitOp` operand that is neither numeric nor the JVM's `NoType`; the right operand's type is read even when the left fails (`IllegalArgumentException`) |
| `'relation-operand-not-numeric'` | An `LT`, `LE`, `GT` or `GE` operand that is not numeric (`check2`, `ConstraintFailed`) |
| `'relation-operand-type-mismatch'` | Relation operands of different types; before tree v3 two numeric types pass, as the builder upcasts them (`check2`, `ConstraintFailed`) |
| `'collection-item-type-mismatch'` | A collection item whose type is not the element type, checked right after the item is read (`AssertionError`) |
| `'block-value-item-not-val-def'` | A `BlockValue` item that is not a `ValDef` (`ClassCastException`) |
| `'method-call-empty-args'` | A `MethodCall` without arguments in a tree of version 3 or later (`AssertionError`). An `EvalError` code, from a pre-eval pass, until 2026-09-30 |
| `'by-index-index-not-int'` | Before tree v3, a `ByIndex` index whose type is not Byte, Short or Int (`AssertionError`) |
| `'extract-register-as-id-out-of-range'` | An `ExtractRegisterAs` register id outside 0..9, checked before its type (`NoSuchElementException`) |
| `'method-type-no-methods'` | Soft, rule 1010: a `MethodCall` or `PropertyCall` whose type id has no methods at the tree's version (UnsignedBigInt's, 9, below v3) |
| `'method-unknown'` | Soft, rule 1016: a method id its type does not have at the tree's version (a v6-only method below v3, for one) |

Retired on 2026-09-30: `'val-def-rhs-tpe'` (a ValDef right-hand side's type read now throws its own error, often an `ExprTpeError`) and `'select-field-index-out-of-range'` (the constructor's cast, then its index, decide: see `ExprTpeError`). Three `ExprParseError` codes are class casts (`'numeric-cast-target-not-numeric'`, `'block-value-item-not-val-def'` and `'fun-def-tpe-arg-not-type-var'`): inside a script decoded at spend, each leaves the Deserialize node in place, as the JVM's substitution swallows a `ClassCastException`, and so does every `ExprTpeError` code below except `'select-field-out-of-range'`, `'type-subst-invalid-tpe-param'`, and the two defensive ones.

### `ExprTpeError` codes

`ExprTpeError` is the JVM's exception while it reads a node's type: a `ClassCastException` where the node casts its input's type, or `SelectField`'s index error.

| Code | When thrown |
|---|---|
| `'by-index-input-class-cast'`, `'option-get-input-class-cast'`, `'option-get-or-else-input-class-cast'`, `'select-field-input-class-cast'`, `'map-mapper-class-cast'`, `'filter-input-class-cast'`, `'slice-input-class-cast'`, `'append-input-class-cast'` | The node's input (for `Map`, its mapper) types as the JVM's `SAny` or `NoType`, which the JVM's cast refuses |
| `'by-index-input-not-scoll'`, `'option-get-input-not-soption'`, `'option-get-or-else-input-not-soption'`, `'select-field-input-not-stuple'`, `'map-mapper-not-sfunc'` | The input has another type that is not the class the node casts to |
| `'filter-input-not-scoll'`, `'slice-input-not-scoll'`, `'append-input-not-scoll'` | New on 2026-09-30: a `Filter`, `Slice` or `Append` input that is no collection or tuple (these passed any concrete type through before) |
| `'select-field-out-of-range'` | A `SelectField` index of 0, of 128 or more, or past the tuple's arity (`IndexOutOfBoundsException`) |
| `'type-subst-invalid-tpe-param'` | `applySubst`'s non-`SFunc` Kiama rewrite attempted to replace a nested `SFunc`'s `STypeParam` identifier with a non-`STypeVar` type (`Rewriter.scala:258-264` `RuntimeException`, not a `ClassCastException`) |
| `'bin-op-kind-unhandled'`, `'tpe-not-implemented'` | Defensive; unreachable for a parsed node |

Retired on 2026-09-30: `'apply-func-no-type'` (an `Apply` of a function that is neither an `SFunc` nor a collection types as the JVM's `NoType`, as in the JVM) and `'negation-input-jvm-sany'`, `'bit-inversion-input-jvm-sany'`, `'bit-op-operand-jvm-sany'` (the constructor's `require`s are construction checks now, the `ExprParseError` codes above).

### `STypeParseError` and `SValueParseError`: the 2026-09-30 codes

| Class, code | When thrown |
|---|---|
| `STypeParseError('type-code-primitive-unknown')` | Soft, rule 1017: a primitive type id the tree version's table lacks (10 and 11 always; 9, UnsignedBigInt, below v3) |
| `STypeParseError('type-code-unknown')` | Soft, rule 1018: a type code no version knows (107–111, 113–255), or 112 (SFunc) below v3 |
| `STypeParseError('type-prefix-invalid')` | Hard: type code 0 (the JVM's `InvalidTypePrefix`) |
| `SValueParseError('data-type-not-serializable')` | Soft, rule 1009: data of an SFunc type |
| `SValueParseError('coll-elem-type-no-rtype')` | Hard: a `Coll` whose element type the JVM's `stypeToRType` refuses, before any item |

Retired: `STypeParseError('invalid-type-code')`, which covered codes 0, 10, 11 and every unknown code as one hard reject. See `parseSType` above.

### `AddressDecodeError` codes

| Code | Meaning |
|---|---|
| `'bad-base58'` | Input contains a non-alphabet character |
| `'too-short'` | Decoded bytes shorter than (1-byte prefix + 4-byte checksum) minimum |
| `'too-long'` | The address string is longer than the longest address a `MAX_TREE_SIZE` tree can make (a bound for the base58 decoder) |
| `'checksum-mismatch'` | blake2b256-derived checksum disagrees with the trailing 4 bytes |
| `'invalid-p2pk-length'` | P2PK content is not exactly 33 bytes |
| `'p2sh-unsupported'` | Address type is P2SH (not representable as a parsable ErgoTree) |
| `'unknown-type'` | Address type nibble is not P2PK (0x01), P2SH (0x02), or P2S (0x03) |
| `'unknown-network'` | `addressFromErgoTree` was given a `network` other than `'mainnet'` / `'testnet'` |

---

## Evaluator

```ts
import {
  evaluate, evaluateWith, reduceWith, makeContext,
  EvalError,
  type EvalOpts, type EvalContext,
} from '@ergots/ergoscript';
```

### `evaluate(tree, opts?)`

```ts
function evaluate(tree: ErgoTree, opts?: EvalOpts): SValue;
```

Evaluate an `ErgoTree` under a freshly constructed `EvalContext`. `opts.constants`, when provided, overrides the tree's segregated constants for `ConstantPlaceholder` resolution. `opts.treeVersion` auto-derives from `tree.header.version`.

- **Precondition:** `tree` is a valid `ErgoTree` (typically returned by `parseTree`).
- **Postcondition (success):** Returns the `SValue` produced by evaluating `tree.body`. `jitCost` is available on the internally constructed `EvalContext` only via `evaluateWith`; use that overload to inspect cost after the call.
- **Postcondition (failure):** Throws `EvalError` with one of the 91 codes enumerated in `facts/ergoscript-eval.md`. An `UnparsedErgoTree` throws `'unparsed-ergotree'` before any work; a parsed tree above the context's known activated script version throws `'tree-version-above-activated'` before anything else. Errors raised in the recursive evaluator bubble up unwrapped: that includes an `ExprTpeError` from a node's type read at one of the JVM's eval-time `checkType` sites (below).
- **Behaviour changes (2026-09-30; `docs/specs/2026-09-30-jvm-node-construction-design.md`):**
  - **No pre-eval pass.** `evaluate` no longer runs `validateBinOpTypes`, `validateMethodCallArity` or `validateV6Types` over the tree before evaluating it. The JVM makes those checks only at parse, and so does `parseTree` now (see "`ExprParseError` codes"): a relation's operand types (`'relation-operand-not-numeric'`, `'relation-operand-type-mismatch'`, which were `EvalError`s `'bin-op-not-numeric'` and `'bin-op-kind-mismatch'` from the pass), a v3 `MethodCall` without arguments (`'method-call-empty-args'`, retired as an `EvalError` code) and a v6 type below v3 (see `parseSType`). So a relation rebuilt around a substituted script is not checked by `check2` again, as in the JVM. `evaluate` no longer rejects a v6 type (`SUnsignedBigInt`, `SFunc`) in a tree of version 0–2, and `EvalError('v6-type-in-pre-v3-tree')` is retired: a parsed tree below v3 cannot carry one (a size-flagged tree degrades, and its spend fails `'unparsed-ergotree'`; an unsized one rejects). Only MIR a caller builds by hand still can, and `evaluate` evaluates it as written, as it evaluates a relation or a method call it builds.
  - **Nodes the JVM does not evaluate.** Every raw `BitOp` (`BitOr`, `BitAnd`, `BitXor` and the three shifts) and `BitInversion` rejects when evaluated, with `'unsupported-eval-node'`, charging nothing and evaluating no operand, as `TreeLookup` and `CreateAvlTree` already did. Before, `BitOr`, `BitAnd`, `BitXor` and `BitInversion` evaluated and the shifts threw `'not-implemented-yet'`. A tree that holds one only in a branch never evaluated still evaluates. The v6 methods (`bitwiseOr`, `shiftLeft` and the rest) are unchanged. `ModQ` (`0xe7`), `ModQArith` (`0xe8` `PlusModQ`, `0xe9` `MinusModQ`) and `TaggedVariable` (`0x71`) reject the same way: `'unsupported-eval-node'`, nothing charged, no operand evaluated.
  - **`Apply` takes exactly one argument, and a lambda exactly one parameter.** An `Apply` with none, or with two or more, rejects with `'apply-arity-mismatch'` after its 30 is charged, before the function or any argument is evaluated, as the JVM's `Apply.eval` does. Before, a lambda of the same arity was applied (a two-argument lambda to two arguments, a zero-argument one to none). A `FuncValue` with other than one parameter rejects with the same code wherever it is evaluated, after its 5 is charged and before any closure is built, as the JVM's `FuncValue.eval` does: passed to `map`, `exists`, `forall` or `filter`, compared with `==`, or bound. Before, it evaluated to a closure (and such a lambda passed to `map` or `exists`, say, was accepted). Either node in a branch never evaluated still evaluates.
  - **The Deserialize substitution follows the JVM's.** A class cast while a script decoded at spend is parsed or typed leaves the node in place, as does a `DeserializeRegister` whose register is not a `Coll[Byte]`, so a dead branch holding one accepts and a live one rejects `'deserialize-not-substituted'`. R0–R3 are always present. A node the rewrite rebuilds passes its constructor's checks, else `'deserialize-rebuild-failed'`. They include, before tree v3, the check of the `Upcast` the JVM's parse puts over a relation's narrower numeric operand or a Byte or Short `ByIndex` index, which reads the rebuilt operand's type: the parse records where that `Upcast` is. A decoded script typed as the JVM's `NoType` does not match a declared `SAny`. A missing register substitutes its `default` expression untyped (`ErgoLikeInterpreter.scala:37`), and `reduceWith` runs `toValidScriptTypeJITC` on the substituted root (`Interpreter.scala:155, 598-602`).
  - **The eval-time type reads.** At each JVM `checkType` site (`EQ`/`NEQ` operands, the taken `If` branch, `Tuple` and collection items, `BlockValue` right-hand sides and result, a lambda's body at each application, `Fold`'s zero, `ByIndex`'s and `OptionGetOrElse`'s defaults), the node's type is read, and a read that throws rejects with its `ExprTpeError`, as the JVM's `ClassCastException` does.
  - **The pre-v3 `ByIndex` index.** Before tree v3, an index whose static type is Byte or Short evaluates through the `Upcast` the JVM's parse inserts, charged 10, where it threw `'coll-by-index-index-not-int'`; a statically Int index still takes an Int value only. The decision is made at parse, from the index's static type, and kept through a substitution rebuild.
- **Coverage caveat:** 71 of 71 implementable `Expr` variants have implemented arms. 16 reserved opcodes (`UnitConstant`, `Select1`–`Select5`, `CollShiftLeft` / `CollShiftRight` / `CollShiftRightZeroed`, `CollRotateLeft` / `CollRotateRight`, `SomeValue`, `NoneValue`, `FlatMap`, `TrivialPropFalse`, `TrivialPropTrue`) sit in sigma-rust's `OpCode` enum and unconditionally parse-reject — `ExprParseError 'opcode-reserved'`, mirroring the JVM `CheckValidOpCode` reject (no registered serializer). The six opcodes the JVM parses — `TaggedVariable` (`71`), `TrueLeaf` (`7f`), `FalseLeaf` (`80`), `ModQ` (`e7`), `PlusModQ` (`e8`), `MinusModQ` (`e9`) — parse in ergots too (`facts/ergoscript-wire.md`, `The six opcodes the JVM parses`): `7f` and `80` as the Boolean constants `true` / `false`, written back in the constant form (a non-identity wire round-trip); and `ModQ`, `ModQArith` and `TaggedVariable` as `Expr` variants that reject at eval with `'unsupported-eval-node'` ("Nodes the JVM does not evaluate" below). The bare `FlatMap`/`TrivialProp` opcodes' non-bare forms reach us elsewhere (`flatMap` as a method-call; the `TrivialProp` pair as a SigmaBoolean leaf inside a SigmaProp constant). Trees whose body reaches a not-yet-implemented method-call handler or one of 2 defensive `EvalError 'not-implemented-yet'` sites (`eval.ts:240`, `global-vars.ts:136`) still throw at runtime.

### `evaluateWith(tree, ctx)`

```ts
function evaluateWith(tree: ErgoTree, ctx: EvalContext): SValue;
```

Same evaluation pipeline as `evaluate` using a caller-supplied `EvalContext`. The context is mutated in-place — inspect `ctx.jitCost` after the call to read total cost charged. When `ctx.treeVersion` is unset, it is set to `tree.header.version` before any substitution or eval (2026-09-30), as the JVM runs a tree under its own version; before, the arms read an unset version as 0. A version the caller set is kept. Partial costs are NOT rolled back on failure; `ctx.jitCost` reflects cost up to and including the point of any throw.

`ctx.jitCost` after `evaluateWith` is the evaluator's cost (`CErgoTreeEvaluator.eval`, `CErgoTreeEvaluator.scala:556-590`): the operations it evaluated directly (`Const(SSigmaProp)` charges 5 JitCost; a non-deserialize segregated `ConstPlaceholder(SSigmaProp)` root charges 1 JitCost). To learn what a spend costs, call `reduceWith`.

### `reduceWith(tree, ctx)`

```ts
function reduceWith(tree: ErgoTree, ctx: EvalContext): SValue;
```

The reduction a spend is charged for: the JVM's `Interpreter.fullReduction`. It takes the same arguments as `evaluateWith` and mutates `ctx.jitCost` with the reduction cost. `@ergots/transaction`'s `validateStateful` calls it for each scripted input.

For a tree without a `DeserializeContext` or `DeserializeRegister` node, a root `SigmaProp` constant (or placeholder resolving to one) takes `fullReduction`'s `SigmaPropConstant` fast path at a flat 50 JitCost (5 block cost, `Interpreter.scala:210-217`, skipping self-extension validation), while any other tree evaluates at the same cost as `evaluateWith`. For a tree with a Deserialize node, `reduceWith` adds what the JVM's interpreter charges for the substitution:

| Charge | Amount | When |
|---|---|---|
| The tree's bytes | 20 JitCost per byte (2 block-cost units) | Added from activated script version 3 (block version 4, the V6 soft fork). Checked against `ctx.jitCostLimit` at every activation |
| Each decoded script | 20 JitCost per byte of the decoded array | At every activation, once the decode completes |

After substitution, `reduceWith` runs `toValidScriptTypeJITC` (`Interpreter.scala:148-156, 598-602`) using `rootStaticType` (full `methods.scala` return types): wrapping an `SBoolean` root in `BoolToSigmaProp` (+15 JitCost; at activated version 2+ `BoolToSigmaProp` rejects a runtime `SigmaProp` with `'bin-op-not-boolean'`), passing `SSigmaProp` unchanged, refusing to wrap a root whose pre-substitution `exprTpe` was ergots' own `SAny` solely because an uncatalogued method returned a non-`SSigmaProp` type (rule 1001, `ErgoTreeSerializer.scala:173-175`), and rejecting other concrete root types before evaluation with `EvalError('deserialize-tpe-mismatch')`. It then evaluates the resulting body via `evalExpr` (so a decoded `SigmaProp` constant costs 5 JitCost, matching `evaluateWith`), and requires the evaluated result to be a `SigmaProp` (rejecting non-`SigmaProp` results on the deserialize path with `EvalError('deserialize-tpe-mismatch')`; on non-deserialize trees `@ergots/transaction`'s `validateStateful` checks the result with `TxValidationError('non-sigmaprop-result')`).

- **The tree's bytes** are the bytes the tree was parsed from, as received. A tree built through the API counts the length of its serialization.
- **The activated version** is read through `activatedScriptVersion(ctx, caller)` (`eval/_activated-version.ts`): `ctx.activatedScriptVersion` when the field is set (the JVM's `ErgoLikeContext.activatedScriptVersion`, an integer from −128 to 127), otherwise `activatedVersionOfBlock(ctx.preHeader.version)` (the JVM's `(blockVersion − 1).toByte`). The JVM node reads the voted block version alone; the pre-header fallback equals the JVM's wherever the pre-header carries the voted version. A tree with a Deserialize node needs one of the two set; without either the three readers (`reduceWith`'s tree charge, `SContext.selfBoxIndex`, `BoolToSigmaProp` over a SigmaProp operand) throw `EvalError('context-field-missing')`.
- **Limits.** Pass `jitCostLimit` as the block-cost limit × 10, on a fresh context: `ctx.jitCost` at entry stands for the JVM's `initCost × 10`. Below activated version 3, a tree whose byte charge, added to `ctx.jitCost`, exceeds the limit rejects with `'cost-limit-exceeded'`, although the charge is never added.

```ts
import { boxTreeOf, makeContext, reduceWith, isUnparsedTree } from '@ergots/ergoscript';

const tree = boxTreeOf(box.ergoTreeBytes);
const ctx = makeContext({
  selfBox: box, inputs, outputs, dataInputs, headers, preHeader, height: preHeader.height,
  lastBlockUtxoRootHash, extension, inputExtensions,
  constants: isUnparsedTree(tree) ? [] : tree.constants,
  jitCostLimit: remainingBlockCost * 10,
});
const value = reduceWith(tree, ctx);              // EvalError on a reject
const blockCost = Math.floor(ctx.jitCost / 10);   // what the spend's reduction costs
```

### `makeContext(opts?)`

```ts
function makeContext(opts?: EvalOpts): EvalContext;
```

Construct a fresh `EvalContext` from `EvalOpts`. Pure constructor — same opts in, structurally equivalent context out.

### `activatedVersionOfBlock(blockVersion)` / `checkSoftForkCondition(tree, activatedVersion)`

```ts
function activatedVersionOfBlock(blockVersion: number): number;
function checkSoftForkCondition(tree: ErgoTree, activatedVersion: number): 'proceed' | 'accept-unverified';
```

- **`activatedVersionOfBlock`:** `(blockVersion − 1).toByte` as the JVM wraps it (ergo `settings/Parameters.scala:80`): block version 0 gives −1, 128 gives 127, and 129 to 255 give −128 to −2. Takes any integer and wraps a signed byte.
- **`checkSoftForkCondition`:** a port of the JVM's `Interpreter.checkSoftForkCondition` (`Interpreter.scala:298-331`). Above activated version 3 (the JVM's `MaxSupportedScriptVersion`) a tree whose version is above 3 gives `'accept-unverified'` and every other tree `'proceed'`. Otherwise a tree whose version is above the activated version throws `EvalError('tree-version-above-activated')` with the JVM's sentence as its message, and every other tree `'proceed'`. The tree's version is its header's for a parsed tree and 0 for an unparsed one. An `activatedVersion` that is no integer from −128 to 127 throws a `TypeError`. `@ergots/transaction`'s `validateStateful` runs it after the storage-rent branch.

### `EvalOpts` / `EvalContext`

```ts
interface EvalOpts {
  jitCostLimit?: number          // undefined = unlimited
  constants?: SValue[]           // overrides tree.constants for ConstPlaceholder
  treeVersion?: number           // 0..7; when unset, evaluate(), evaluateWith() and reduceWith() set it to tree.header.version
  activatedScriptVersion?: number // the JVM's ErgoLikeContext.activatedScriptVersion (ergo
                                 // nodeView/ErgoContext.scala:28): an integer from -128 to 127. When set, the
                                 // three readers (reduceWith's tree charge, SContext.selfBoxIndex,
                                 // BoolToSigmaProp over a SigmaProp operand) take it; otherwise they fall back
                                 // to activatedVersionOfBlock(preHeader.version)
  // Chain-state fields:
  height?: number                // current block height
  selfBox?: ErgoBox              // spending box
  inputs?: ErgoBox[]             // transaction inputs
  outputs?: ErgoBox[]            // transaction outputs
  preHeader?: PreHeader          // pre-header of current block
  extension?: ContextExtensionInput   // SELF context-extension; a ContextExtension (values: Map) OR a plain-object/Record (normalized to a Map by makeContext)
  inputExtensions?: ContextExtensionInput[]  // per-input extensions (v6 P7a), indexed by spending-transaction input position; same Map-or-Record input
  dataInputs?: ErgoBox[]         // transaction data-inputs
  headers?: Header[]             // block headers (up to 10; sigma-rust [Header; 10]); Header type from @ergots/scorex
  lastBlockUtxoRootHash?: AvlTreeData  // SContext.lastBlockUtxoRootHash (101:9) source — JVM ErgoLikeContext.lastBlockUtxoRoot; absent ⇒ 101:9 throws 'context-field-missing'
}

interface EvalContext extends EvalOpts {
  jitCost: number                // mutable accumulator; read after evaluateWith() or reduceWith()
  addCost(amount: number): void
  addPerItemCost(base: number, perChunk: number, chunkSize: number, nItems: number): void
}
```

- **`preHeader`** — read by `CONTEXT.preHeader`, `CONTEXT.minerPubKey` and the `MinerPubKey` global. The three readers of the activated script version — `reduceWith`'s tree charge, `CONTEXT.selfBoxIndex` and `sigmaProp(<SigmaProp>)` (`BoolToSigmaProp` over a SigmaProp operand) — take `ctx.activatedScriptVersion` first (the JVM's signed byte, `activatedVersionOfBlock(blockVersion)`), and fall back to `activatedVersionOfBlock(ctx.preHeader.version)` when the field is unset. Each throws `EvalError 'context-field-missing'` when both are unset. `sigmaProp(<SigmaProp>)` returns its operand as it is below activated version 2; from 2 it is `'bin-op-not-boolean'`.
- **`activatedScriptVersion`** — the JVM's `ErgoLikeContext.activatedScriptVersion` (ergo `nodeView/ErgoContext.scala:28`): an integer from −128 to 127 (`activatedVersionOfBlock(blockVersion)`, `(blockVersion − 1).toByte`), set directly by SANTA's eval tier and by `@ergots/transaction`'s `validateStateful`; a context without it falls back to the pre-header, as above. The entries (`evaluate`, `evaluateWith`, `reduceWith`) reject a parsed tree whose version is above this field, from activated 2 onwards, with `EvalError('tree-version-above-activated')` before anything else, and so do the reduction-time parses `substituteDeserialize`, `Global.deserializeTo` and `substituteConstantsBytes` (each sets the reader's `activatedVersion` for their nested parse, so a decoded script or template above the activated version from 2 onwards rejects at parse).
- `addCost` — saturating add; throws `EvalError 'cost-limit-exceeded'` if `jitCostLimit` is set and exceeded.
- `addPerItemCost` — composite charge: `addCost(base + chunks * perChunk)`, `chunks = trunc((nItems − 1) / chunkSize) + 1` (for no item: one chunk when `chunkSize` is 2 or more, none when it is 1).
- **`extension` / `inputExtensions` input shape** — both accept either a `ContextExtension` (`values` a `Map`) or the plain-object/`Record` form `{ values: { <varId>: { tpe, value } } }` that node-API JSON ingestion produces (the `ContextExtensionInput` type); `makeContext` normalizes a `Record` to a `Map`. Eval reads vars by key, so a `Record`'s lost key-order is irrelevant here; on-chain wire order matters only for the `@ergots/transaction` signing-message codec, which passes a `Map`.
- **`inputExtensions`** — per-input context extensions for `Context.getVarFromInput` (101:12, v6 P7a). Indexed by spending-transaction input position (mirrors JVM `spendingTransaction.inputs(i).extension`). May legitimately differ in length from `inputs` — the JVM's own blessed `getVarFromInput` vector has `tx.inputs.length = 0` while `ctx.inputs.length = 1`; never validate length equality. Absent field ⟹ every `getVarFromInput` lookup → `None`. Key domain is unsigned 0–255 (ContextExtension byte keys); JVM JSON ingestion normalizes signed `-1` to `255` — supply `255`, not `-1`, when constructing extensions from JVM JSON output.

### `EvalError`

```ts
class EvalError extends Error {
  readonly code: string;  // one of the 91 codes in facts/ergoscript-eval.md
  cause?: unknown;        // the standard Error.cause, where an arm wraps an error
                          // (e.g. 'global-serialize-failed' wraps the write's error)
}
```

All 91 `EvalError` codes and their semantics are documented in `facts/ergoscript-eval.md` § "EvalError taxonomy". Notable codes:

| Code | When thrown |
|---|---|
| `'not-implemented-yet'` | An `Expr` variant with no arm, or a defensive site in an arm |
| `'cost-limit-exceeded'` | `ctx.jitCost` exceeded `jitCostLimit` after a charge |
| `'unparsed-ergotree'` | The tree is an `UnparsedErgoTree` (a size-flagged tree that degraded, for example a box tree whose root failed rule 1001). Thrown before any work; nothing charged |
| `'arith-overflow'` | `BinOp.Arith` result outside signed range |
| `'arith-divide-by-zero'` | `BinOp.Arith` divide or modulo by zero |
| `'method-not-implemented'` | `MethodCall`/`PropertyCall` hit a `(typeId, methodId)` that is neither registered nor in the JVM-unbound set |
| `'method-call-type-mismatch'` | `MethodCall`/`PropertyCall` receiver, arity, or argument cannot convert to the reflected JVM parameter type |
| `'coll-length-limit-exceeded'` | Array-backed collection construction or `SigmaPropBytes` exceeded `MAX_ARRAY_LENGTH` (100,000 items) |
| `'tree-version-too-low'` | A V3-gated method handler reached in a `treeVersion < 3` evaluation, or a BigInt → BigInt `Upcast` or a BigInt-source `Downcast` below v3. The method gate is defensive since 2026-09-30: a parsed tree below v3 fails the method lookup at parse first (rule 1016 or 1010) |
| `'avl-tree-proof-failed'` | AvlTree proof verification failed where the JVM throws: `get`/`getMany` (≥1 key) on any failure, `insert` at treeVersion<3 with ≥1 op. `contains`→false, `update`/`remove`/`insertOrUpdate`→None instead (F4 JVM-canonical surface) |
| `'pow-hit-invalid-params'` | `Global.powHit` parameter guards: `k < 2`, `k > 32`, or `N < 16` |
| `'apply-unresolved-type-var'` | Applying a lambda whose arg type is an unresolved `STypeVar` (v6 P6; adversarial-only; mirrors JVM `stypeToRType(STypeVar)` failure) |
| `'unsupported-eval-node'` | Evaluating a node or method call the JVM gives no eval target: `TreeLookup`, `CreateAvlTree`, raw `BitOp`/`BitInversion`, `ModQ`/`ModQArith`/`TaggedVariable`, or catalogued methods with no JVM evaluator binding (`SCollection` 12:4–9, `SOption.getOrElse` 36:4, `SBox.getRegV5` 99:7 and `SBox.R0..R9` 99:9–18, `SContext.getVar` 101:11, numeric `toByte`..`toBigInt` 1–5, `SSigmaProp.propBytes` 8:1 and `SSigmaProp.isProven` 8:2) |
| `'coll-class-cast'` | A cast of a value or an array to another class. Thrown by: `getOrElse` on a specialised `CollOverArray` with a default of another class (in range and out), and on `PairOfCols` with a non-pair default at the method call (in range and out, through the bridge method's cast of `default: Object` to `Tuple2`); `startsWith` / `endsWith` on a specialised receiver whose argument's array is of another class (even empty), and on `PairOfCols` whose fallback casts a primitive-array non-pair argument to `Tuple2[]`; `patch` on a specialised receiver with a patch over another array; `updated` / `updateMany` on a specialised receiver with an item of another class, on `PairOfCols` with a non-pair item, and through a specialised pair side's own unbox; `append` on a specialised receiver with an operand of another array (even empty), and on `PairOfCols` through the `unzip` fallback whose component store on a primitive side casts (a left component of another class into a primitive left side, and the same for the right); `map` through the result array's per-item unbox on a primitive class, and the `ArrayBuilder.ofUnit.+=` call-site cast on a non-Unit; `flatMap` through the result array's per-item unbox on a primitive class; the pair-builder's component store on a specialised pair side with a component of another class (every producer that routes a pair-item type through `fromArray`); and the `Xor` arm's per-pair unbox on a non-byte item in the min-length range. Mirrors the JVM's `ClassCastException` |
| `'coll-array-store'` | A store a reference array refuses. Thrown by: `append` on a plain primitive receiver with an operand of another array (even empty), on a plain reference receiver with a primitive operand (even empty), and per-item on a plain reference receiver with a non-empty operand of another reference class; `updated`, `updateMany` and `patch` on a plain reference receiver whose array refuses the stored value (`Coll[Unit]` on direct aastore, `Coll[Coll[_]]` with a non-Coll item, a named reference class with an item of another class); `map` through the result array's per-item aastore (the `PairOfCols.map` direct store into `new Array[V]`, including `Array[BoxedUnit]`); `flatMap` through the result array's per-item aastore on a reference class; and the pair-builder's `storeComponent` on a plain reference pair side with a component of another class, and the pair-build itself on an item that is not a Tuple-of-2. Mirrors the JVM's `ArrayStoreException` |
| `'deserialize-rebuild-failed'` | New on 2026-09-30: a node the Deserialize substitution rebuilds, around a substituted script or default, fails its constructor's checks, as Kiama's `dup` runs them in the JVM (a class cast included); the check's error is the `cause` |
| `'unsupported-value-type'` | At a `checkType` site (`EQ`/`NEQ` operands, taken `If` branch, Tuple item, ConcreteCollection item, BlockValue, ValUse, ConstantPlaceholder, `Fold`/`ByIndex`/`OptionGetOrElse`/`Coll.getOrElse` default), the node's declared type has no value in JVM `isValueOfType` (a non-pair `STuple`, a non-unary `SFunc`, an unresolved `STypeVar`, the JVM's `SAny` or `NoType`, `SString`, or `SUnsignedBigInt` below tree version 3; `SType.scala:194`, `:200-205`, `:212`); or `Evaluation.stypeToRType` cannot resolve a requested runtime descriptor (refusing `NoType`, type variables, and functions with arity other than one or with type parameters, including in nested descriptors; JVM `SAny` converts to `AnyType`). See [runtime type conversion](../../facts/ergoscript-eval.md#runtime-type-conversion). |
| `'checked-value-class'` | At a checkType site under any concrete static type (`SType.scala:187-213`: primitives, object types, `Coll`, `Option`, pair `STuple`, unary `SFunc`), the evaluated value's runtime class does not match (`Value.typeError` at `values.scala:251-255`); adversarial-only |
| `'select-field-non-pair'` | `SelectField` input is a value of kind other than `'Tuple'` under a `STuple` type, or a `'Tuple'` value whose arity is not 2 — JVM `SelectField.eval` matches only `Tuple2` (`transformers.scala:297-308`, `Value.typeError`); adversarial-only |
| `'atleast-too-many-children'` | `Atleast` input collection holds >255 SigmaProps — JVM `CSigmaDslBuilder.atLeast` cap (`MaxChildrenCountForAtLeastOp = 255`); thrown after the per-item charge, before the degenerate-bound reductions (F5 batch 4; adversarial-only) |
| `'context-extension-key-out-of-range'` | SELF context-extension key outside `[0,127]` — the JVM keys the extension by signed `Byte`, so a wire key ≥0x80 is negative and crashes `toSigmaContext` before reduction (v6 batch-6; adversarial-only; per-input extensions unaffected) |

---

## V3 (ErgoTree v6) surface

The following method handlers and types are **V3-only** (they need `tree.header.version >= 3`). The parse decides it, as the JVM's does: below v3 such a method fails the method lookup (rule 1016, or 1010 for UnsignedBigInt's type, which has no methods there) and such a type fails its type read (rule 1017 or 1018), so a size-flagged tree degrades and an unsized one rejects. The handlers' own gate, `EvalError 'tree-version-too-low'` before the handler runs, stays as a defensive check on MIR a caller builds, or an evaluation version set below the tree's. All 148 registry entries are documented in full in `facts/ergoscript-eval.md`.

### Numeric methods (v6 P1) — 40 handlers

`Byte/Short/Int/Long/BigInt` gain 8 methods each (typeIds 2–6, methodIds 6–13), all `FixedCost(5)`:

| Method | Returns | Notes |
|---|---|---|
| `X.toBytes` | `Coll[Byte]` | BE two's-complement; 1/2/4/8 bytes for Byte/Short/Int/Long; minimal-width signed BE for BigInt |
| `X.toBits` | `Coll[Boolean]` | MSB-first bit expansion; 8/16/32/64/256 bits |
| `X.bitwiseInverse` | `X` | Bitwise NOT; signed-narrowed back to receiver kind |
| `X.bitwiseOr / .bitwiseAnd / .bitwiseXor` | `X` | Signed bitwise ops |
| `X.shiftLeft / .shiftRight` | `X` | Arithmetic shifts; `bits` outside `[0, width)` → `'numeric-shift-out-of-range'` |

### `SUnsignedBigInt` type and methods (v6 P2)

New `SType { tag: 'SUnsignedBigInt' }` and `SValue { kind: 'UnsignedBigInt'; value: bigint }` (unsigned magnitude, range `[0, 2^256-1]`). Methods (typeId 9):

- **8 bitwise/shift methods** (methodIds 6–13, `FixedCost(5)`): same names as P1 but unsigned-codec variants for `toBytes`/`toBits`; unsigned-overflow guard on `shiftLeft` → `'unsigned-bigint-out-of-range'`.
- **Modular arithmetic** (methodIds 14–18): `modInverse` (9:14, cost 150), `plusMod` (9:15, cost 30), `subtractMod` (9:16, cost 30), `multiplyMod` (9:17, cost 40), `mod` (9:18, cost 20), plus `BigInt.toUnsignedMod` (6:15, cost 15). Euclidean semantics.
- **Bridge methods**: `BigInt.toUnsigned` (6:14, cost 5) — throws `'unsigned-bigint-out-of-range'` if receiver `< 0`; `UnsignedBigInt.toSigned` (9:19, cost 10) — throws `'bigint-result-out-of-range'` if `value >= 2^255`.
- **BinOps** (v6 P2c): UBI operands supported in Arith (`Plus`/`Minus`/`Multiply`/`Divide`/`Modulo`/`Min`/`Max`), ordering (`Lt`/`Le`/`Gt`/`Ge`), and equality (`Eq`/`NEq`). UBI arith costs use the non-BigInt tier (lower than signed BigInt). Mixed UBI/signed operands in a V3 tree: arithmetic → `'bin-op-kind-mismatch'` at eval; ordering and equality → `ExprParseError('relation-operand-type-mismatch')` at parse, as the JVM's `check2` rejects them (since 2026-09-30; before, the pre-eval `validateBinOpTypes` pass threw `'bin-op-kind-mismatch'`).

### Coll v6 methods (v6 P3) — 4 handlers, typeId 12

| Method | typeId:methodId | Cost | Returns |
|---|---|---|---|
| `Coll.reverse` | 12:30 | `addPerItemCost(20, 2, 100, n)` | `Coll[T]` (generic via P0 engine) |
| `Coll.startsWith` | 12:31 | `addPerItemCost(10, 1, 10, n)` | `Boolean` |
| `Coll.endsWith` | 12:32 | `addPerItemCost(10, 1, 10, n)` | `Boolean` |
| `Coll.get` | 12:33 | `FixedCost(30)` | `Option[T]` (None on OOB/negative; never throws) |

### Global methods (v6 P4–P5c) — 8 handlers, typeId 106

| Method | typeId:methodId | Cost | Returns | Notes |
|---|---|---|---|---|
| `Global.some` | 106:9 | 5 | `Option[T]` | 1-arg MethodCall; `T` from the specialized `Option[T]` range (`MethodCallSerializer.scala:77-97`, unifying explicit wire type arg with the argument's static type) |
| `Global.none` | 106:10 | 5 | `Option[T]` | 0-arg PropertyCall; `T` from the specialized `Option[T]` range (explicit wire type arg) |
| `Global.serialize` | 106:3 | DynamicCost | `Coll[Byte]` | The argument's static type drives serialization. `Coll[Byte]` and `Coll[Boolean]` require the matching backing array class after the length write, including for empty collections. A static Unit slot writes no bytes without inspecting the runtime class; None writes only its option tag. Unresolved ergots-own `SAny` falls back to the runtime value type; non-serializable types produce `'global-serialize-failed'`. |
| `Global.deserializeTo[T]` | 106:4 | `perItemCost(100, 32, 32, n)` | `T` | Bytes->SValue driven by post-second-substitution `mc.tpe` (`methods.scala:1950-1951`, falling back to explicit `T` only on `ExprTpeError`); MaxTreeDepth(110) enforced; -> `'global-deserialize-failed'` |
| `Global.fromBigEndianBytes[T]` | 106:5 | 10 | `T` (numeric) | Exact-length (Byte=1/Short=2/Int=4/Long=8) or max-32 (BigInt/UBI); → `'global-from-bigendian-bytes-failed'` |
| `Global.encodeNbits` | 106:6 | 25 | `Long` | `SBigInt` → Bitcoin-compact nBits encoding |
| `Global.decodeNbits` | 106:7 | 50 | `BigInt` | Bitcoin-compact `Long` → signed `BigInt`; → `'global-decode-nbits-failed'` on signed-256 overflow |
| `Global.powHit` | 106:8 | PowHitCostKind | `UnsignedBigInt` | Autolykos-2 PoW hit computation; → `'pow-hit-invalid-params'` for invalid k/N |

### Per-type v6 methods (v6 P7a) — 3 handlers

| Method | typeId:methodId | Cost | Returns | Notes |
|---|---|---|---|---|
| `Box.getReg[T]` | 99:19 | `FixedCost(50)` | `Option[T]` | Dynamic-index register read. Index out of `[0,9]` → `None`; absent register → `None`; defined + wrong type → throws `'register-type-mismatch'`. Carries explicit type arg `T` on wire. `minVersion: 3`. |
| `Context.getVarFromInput[T]` | 101:12 | `FixedCost(10)` | `Option[T]` | Read a context-extension variable from a specified input. OOB input idx, missing var, or type mismatch → `None` (never throws). Reads `inputExtensions[inputIdx]`. `minVersion: 3`. |
| `GroupElement.expUnsigned` | 7:6 | `FixedCost(900)` | `GroupElement` | Scalar exponentiation with an `UnsignedBigInt` scalar. `g^0 = g^order = identity` (33 zero bytes); `g^1 = g`. Monomorphic — no explicit type args. `minVersion: 3`. |

### First-class functions (v6 P6)

`FunDef` (`0xd7`) is now parsed, serialized, and evaluated as a `ValDef` carrying a non-empty `tpeArgs: STypeVar[]` (a polymorphic `let f[T] = rhs`). Eval is unchanged from a plain `ValDef`; `tpeArgs` are ignored at runtime (the JVM `BlockValue.eval` also ignores them). All-version (not V3-gated).

**Lexical closures.** `Lambda` SValues now carry `capturedEnv` (the definition-site environment). `Apply` and all 7 lambda HOF arms (`MapColl`, `Fold`, `Filter`, `Exists`, `ForAll`, `SColl.flatMap`, `SOption.map`) evaluate the body in `capturedEnv` extended with per-call arg bindings — not the caller's env. This enables currying: `{ val add = (a:Int)=>(b:Int)=>a+b; add(3)(1) }` → `Int 4`.

**Type-var-apply reject.** Applying a lambda whose arg type is or contains an unresolved `STypeVar` throws `EvalError('apply-unresolved-type-var')` (mirrors JVM `stypeToRType(STypeVar)` → `RuntimeException`). A lambda that is bound but never applied evaluates fine; the reject fires only at apply-time. This is an adversarial-only guard (honest trees monomorphize at the call site).

**Functions in composites.** Functions stored in `Coll`/`Tuple` SValues and accessed via `ByIndex`/`SelectField` already worked; P6 validates them against the JVM-blessed `higher_order_lambdas` conformance vector (value `Coll[Int][2,3]`, cost 408).

---

## Sigma-protocol verifier

```ts
import {
  verifySignature,
  VerifyError,
  type VerifyErrorCode,
  type SigmaBoolean,
} from '@ergots/ergoscript';
```

### `verifySignature(sigmaBoolean, message, proof)`

```ts
function verifySignature(
  sigmaBoolean: SigmaBoolean,
  message: Uint8Array,
  proof: Uint8Array,
): boolean;
```

Verify a Schnorr/DH-tuple sigma-protocol proof against `message` and the proposition described by `sigmaBoolean`. Returns `true` on success, `false` on a valid rejection (invalid signature). Throws `VerifyError` on malformed proof bytes or unsupported proof structure.

- **Covers:** `TrivialProp` (true/false direct), `ProveDlog` (Schnorr), `ProveDhTuple`, and compound `Cand`/`Cor`/`Cthreshold` conjecture walk via Fiat-Shamir challenge distribution. Conjecture child counts narrow to a 16-bit big-endian signed short in Fiat-Shamir bytes (`UnprovenTree.scala:279-280`), and `Cthreshold` coefficient reads accept short buffers using `Math.floor(read.length / 24)` whole coefficients (`SigSerializer.scala:156-163,247-253`, `GF2_192_Poly.scala:50-58`, sigma-state 6.0.7).
- **Throws:** `VerifyError` with one of its 9 declared codes, 4 of which the verifier throws today (`'empty-signature'`, `'truncated-signature'`, `'cthreshold-polynomial-bytes-mismatch'`, `'invalid-sigma-tree'`) — see `facts/ergoscript-sigma.md` for the full taxonomy. A leaf point that fails decompression in a hand-built `SigmaBoolean` throws `@noble/curves`' plain `Error`.

---

## Conventions

- **All byte sequences are `Uint8Array`.** Never `Buffer`. Hash digests, IDs, public keys, and serialized trees all use the same type.
- **`number` for `SByte`/`SShort`/`SInt`/heights/version/registerId.** JS `Number` is safe up to 2^53; i32-and-smaller values fit comfortably.
- **`bigint` for `SLong`, `SBigInt`, `SUnsignedBigInt`, and ErgoBox values.** Anything that can exceed `Number.MAX_SAFE_INTEGER` uses `bigint`. `SUnsignedBigInt` values are stored as non-negative bigints (unsigned magnitude).
- **No async surface.** Every function is synchronous. Hashing is a tight loop; the async boundary would only add overhead.
- **No I/O, no globals.** Pure functions: same inputs always produce the same output.
- **Throws on input rejection.** Parse and serialize errors throw typed exceptions with `.code` for programmatic dispatch. Programmer-error invariants (out-of-range writes, contract violations) throw plain `Error`.

## See also

- `facts/ergoscript.md` (repo root) — load-bearing interface contract referenced by downstream packages
- `docs/specs/2026-05-13-ergoscript-interpreter-design.md` — design rationale, phase plan, validation strategy, risks
- [sigma-rust `ergotree-ir`](https://github.com/ergoplatform/sigma-rust/tree/develop/ergotree-ir) — reference Rust implementation (this package targets branch `integration/ergots`)
- `~/projects/sigmastate-interpreter/docs/LangSpec.md` — canonical ErgoScript language specification
