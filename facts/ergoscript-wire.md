# `@ergots/ergoscript` — Wire Format Contract

This file documents the **wire-format slice** of the `@ergots/ergoscript` boundary contract. For cross-cutting guarantees (browser-compat, determinism, ESM-only, no-WASM, runtime deps) and forward pointers to other slices, see [`facts/ergoscript.md`](./ergoscript.md). For the evaluator surface (which consumes the `SValue` / `SType` / `Expr` types this layer produces) see [`facts/ergoscript-eval.md`](./ergoscript-eval.md). For sigma-protocol verification see [`facts/ergoscript-sigma.md`](./ergoscript-sigma.md).

Authoritative wire-format reference: sigma-rust's `ergotree-ir/src/ergo_tree.rs`, `ergotree-ir/src/serialization/`, and `ergotree-ir/src/mir/` (branch `integration/ergots`, HEAD `ed5452cf`). Where this file is silent, those are canonical. Where ergots and sigma-rust diverge, the JVM `sigma-state` reference is canonical (the divergences are called out in place).

## Scope

The wire-format slice provides:

1. Parse + serialize for the ErgoTree envelope: header byte, optional VLQ-u32 body size, optional segregated constants section, body Expr.
2. Parse + serialize for the full `Expr` discriminated union (72 variants — see `mir/types.ts`, including the bare `0xa6` op-form `LastBlockUtxoRootHash` and the three node kinds the JVM parses and never evaluates, `ModQ`, `ModQArith` and `TaggedVariable`), wired through a central opcode-dispatch switch.
3. Parse + serialize for `SType` (the type-system union) and `SValue` (the runtime-value union), including all primitive variants, `SColl`, `STuple`, `SOption`, `SFunc`, `STypeVar`.
4. Parse for `SigmaBoolean` (the recursive proposition tree inside `SSigmaProp` constants) as a structural 6-variant discriminated union — see [`facts/ergoscript-sigma.md`](./ergoscript-sigma.md) for the runtime type and verifier; the wire parser produces all 6 variants byte-equal on round-trip.
5. P2PK recognition + 33-byte public-key extraction.
6. Base58check address ↔ `ErgoTree` round-trip for mainnet and testnet (P2PK and P2S).
7. Stateless: no I/O, no clock, no PRNG, no `globalThis` reads. (Cross-cutting browser/determinism guarantees: see the meta file.)

## Public surface

### Primary exports

```ts
parseTree(bytes: Uint8Array, opts?: ParseTreeOptions): ErgoTree
serializeTree(tree: ErgoTree): Uint8Array
treeByteLength(tree: ErgoTree): number

// A box's tree under the box rules, and the bytes the JVM writes for it (see "Box trees" below)
boxTreeOf(ergoTreeBytes: Uint8Array): ErgoTree
reencodeTreeBytes(ergoTreeBytes: Uint8Array): Uint8Array
seedBoxTree(ergoTreeBytes: Uint8Array, tree: ErgoTree): void
boxBytesOf(box: ErgoBox): Uint8Array     // the JVM ErgoBox.bytes: retained slice, else re-serialization
boxIdOf(box: ErgoBox): Uint8Array        // blake2b256(boxBytesOf(box)), memoized per box

isP2PK(tree: ErgoTree): boolean
p2pkPublicKey(tree: ErgoTree): Uint8Array | null
addressFromErgoTree(tree: ErgoTree, network: Network): string
ergoTreeFromAddress(address: string): ErgoTree

base58Encode(bytes: Uint8Array): string
base58Decode(s: string): Uint8Array

const MAX_TREE_SIZE: 1_048_576    // 1 MB
const MAX_PROPOSITION_SIZE: 4096  // the tree's read window (JVM SigmaConstants.MaxPropositionBytes)
interface ParseTreeOptions {
  checkType?: boolean             // rule 1001 (root types as SigmaProp); default false = lenient
  activatedVersion?: number       // the activated script version the tree is parsed under; a signed
                                  // byte (-128..127) or omitted (no version context). `parseTree` sets
                                  // it on its reader for the duration of the parse; a tree alone has no
                                  // block, so the option is optional. See "The tree-version check".
  allowTrailingBytes?: boolean    // tolerate bytes after the parsed tree (JVM ErgoTreeSerializer.scala:141-214);
                                  // default false = reject trailing bytes after an unsized tree or beyond a sized span
}
class ExprTpeError                // exprTpe's error; root-exported: a type read while a node is built, or rule 1001, lets it escape a parse
type Network = 'mainnet' | 'testnet'
type AddressType = 'P2PK' | 'P2S'
type ErgoTree, TreeHeader
```

### `parseTree(bytes, opts?)`

- **Precondition:** `bytes.length >= 1` and `bytes.length <= MAX_TREE_SIZE` (1 MB). The cap mirrors sigma-rust's practical bound and bounds memory against adversarial inputs (the JVM has no envelope size cap; see "Known wire differences").
- **Options:** `opts.checkType` (default `false`) applies rule 1001, the root-type check (see "Rule 1001 on the box paths" below). The default is lenient (`checkType = false`) for arbitrary-root trees; box paths pass `true`. `opts.allowTrailingBytes` (default `false`) skips the envelope `'trailing-bytes'` check to match JVM reader deserialization (`ErgoTreeSerializer.scala:141-214`); `treeByteLength(tree)` returns the consumed byte length (`ErgoTree.scala:123-131`).
- **Parse:** `parseTreeFromReader` over the bytes (see below). The tree is read under its 4096-byte window, so a checked read beginning past the window degrades a size-flagged tree and rejects an unsized one. A value read (a value's first byte, or Relation2's lookahead) at the very end of the input fails its unchecked peek first as a hard `ReaderError('truncated')` regardless of the size flag (see "Value read order").
- **Postcondition (success):** Returns an `ErgoTree`; for a canonically encoded tree, `serializeTree` is byte-identical to the input (see `Round-trip invariant`). With `allowTrailingBytes: false`, bytes after the parse end are tolerated only inside a size-flagged tree's declared span (`bodyPos + declared`), so `09 03 08 d3 00` parses while bytes beyond that span (or after an unsized tree) throw `'trailing-bytes'`. With `allowTrailingBytes: true`, trailing bytes after the consumed span are ignored.
- **Postcondition (failure):** `ErgoTreeParseError` for the envelope (`'empty'`, `'oversized'`, `'trailing-bytes'`) and for the tree parse (`'header-version-requires-size'`, `'body-size-overflow'`, `'too-many-constants'`, `'soft-fork-without-size-bit'`, `'nested-tree-truncated'`). The tree parse wraps two failures, each with the original error as `cause`: a soft-forkable failure in a tree without the size flag surfaces as `'soft-fork-without-size-bit'` (so a caller of `parseTree` on such a tree gets the wrapper, not, e.g., `ExprParseError('opcode-reserved')`), and a nested tree's run-out, a `'truncated'` raised in a nested tree's constants or body or a nested tree's degrade span that runs past the end of the input, surfaces as `'nested-tree-truncated'` (a nested tree reads its header and size before its `try`, so a run-out there reaches the enclosing tree unmarked; see `parseTreeFromReader`, step 2). Every other failure surfaces unwrapped from the innermost layer that rejected the bytes: `ExprParseError` from the body parser, including the JVM's node-construction checks (see "Node construction"); `STypeParseError` / `SValueParseError` / `SigmaBooleanParseError`; `ExprTpeError` from a type read made while a node is built, or from rule 1001's root type (with `checkType`); and `ReaderError` from the cursor (`'truncated'`, including a value's first-byte peek at the end of the input, `'vlq-overflow'` and `'max-tree-depth-exceeded'`). A window error inside the tree (`'position-limit-exceeded'`, rule 1014: a checked read that begins past the tree's own window, or past a Box constant's candidate window) is in the degrade set, so it never surfaces on its own: a sized tree degrades, and an unsized one throws the wrapper. A value read at the very end of the input fails its unchecked peek first instead, with a hard `'truncated'`.

### `treeByteLength(tree)`

- **Signature:** `treeByteLength(tree: ErgoTree): number`
- **Semantics:** Returns JVM `ErgoTree.bytes.length` (`ErgoTree.scala:123-131`): `tree.unparsedBytes.length` for an `UnparsedErgoTree`, the exact byte span consumed by the parse (including segregated constants and over-long VLQs as received) for a parsed tree returned by `parseTree` / `boxTreeOf`, or `serializeTree(tree).length` for a hand-constructed `ParsedErgoTree` (propagating `serializeTree` errors if unwritable).

### `serializeTree(tree)`

- **Precondition:** `tree` was either returned from `parseTree` or constructed satisfying the type invariants below. Bits 0–4 of `header.rawHeader` (version, size flag, segregation flag) MUST match `header.version`, `header.hasSize` and `header.constantSegregation` (checked at serialize time); bits 5–7 are free. `constantTypes.length === constants.length` is required.
- **Postcondition:** An `UnparsedErgoTree` returns its bytes verbatim. A parsed tree is written from its structure, matching JVM `serializeErgoTree` (`ErgoTreeSerializer.scala:79-127`): `rawHeader` as stored (bits 5-7 preserved), then for a size-flagged tree the recomputed size of constants and body, then constants and body serialized via each node's JVM `companion` serializer (Carve-out 8: a Boolean-constant collection read as `0x83` writes as `0x85`; a 0-arg method call read as `0xdc` writes as `0xdb`). Pre-v3 builder arithmetic rewrites are not modeled on write (see "Known wire differences"). Returns `Uint8Array` of length <= `MAX_TREE_SIZE`. For canonically encoded input `b`, `serializeTree(parseTree(b))` is byte-equal except for trees that parse but cannot be written (Carve-outs 1, 5, 6, 7, and 9) or carry a non-canonical declared size (Carve-out 4).
- **Postcondition (failure):** Throws `ErgoTreeSerializeError` with `code` `'header-inconsistent'` (bits 0-4 of `rawHeader` disagree with derived fields), `'constants-arity-mismatch'`, `'oversized'` (result would exceed `MAX_TREE_SIZE`), or `'too-many-constants'` (`tree.constants.length > 100000`, matching the parse bound; the 4096-byte window is parse-only). Body-serialize failures surface unwrapped as `ExprSerializeError` (`'not-supported'` for `ZkProofBlock`, `'func-value-arg-id-out-of-range'`, `'val-use-id-out-of-range'`, `'collection-item-not-boolean-constant'`), `SValueSerializeError` (`'savltree-key-length-out-of-range'`, `'savltree-value-length-out-of-range'`, `'sbox-index-out-of-range'`), `STypeSerializeError` (`'tuple-too-short'`, `'stypevar-name-length'`), or `SigmaBooleanSerializeError`.

### ErgoBox sub-structure readers (`parseErgoTreeBytes` / `parseAdditionalRegisters`)

Reader-based readers factored out of the `SBox` data parser (`parse-svalue.ts`, `case 'SBox'`) and forwarded top-level from the package index so `@ergots/transaction`'s ErgoBoxCandidate codec consumes the box-body grammar from ONE place rather than re-deriving the ergoTree-length / register-section layout. Both operate on a shared `ByteReader` and advance the cursor in place.

```ts
parseErgoTreeBytes(r: ByteReader, valDefTypes: Map<number, SType>): Uint8Array
parseAdditionalRegisters(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): AdditionalRegisters
parseEvaluatedValue(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): EvaluatedValueEntry | undefined
serializeEvaluatedValue(entry: EvaluatedValueEntry, w: ByteWriter, treeVersion: number): void
type AdditionalRegisters = Record<number, EvaluatedValueEntry | undefined>
```

- **`parseErgoTreeBytes(r, valDefTypes)`** - consumes one ergoTree under the box rules and returns its span `[start, end)` as a DETACHED `Uint8Array`: `parseTreeFromReader(r, { checkType: true }, valDefTypes)`, the JVM box parser's call (`ErgoBoxCandidate.scala:194`, `checkType = true`). The span is raw and keeps the declared size as received: a box's R1 and `propositionBytes` are these bytes, as the JVM's `ErgoTree.bytes` is the parser's retained `propositionBytes` (`ErgoTree.scala:123-131`; `ErgoTreeSerializer.scala:179-181`). `end` is where the JVM continues reading the box: the parse end for a tree that parses, whatever its declared size says, and `bodyPos + declared` for a tree that degrades. It seeds the box-tree cache with the tree it parsed, keyed by the returned span (see "Box trees" below), so `boxTreeOf` / `reencodeTreeBytes` on those bytes reuse this parse. Does NOT enforce outer-trailing exhaustion (the caller continues with the next field, e.g. `creation_height`). Failure surface: every error of `parseTreeFromReader` (see its paragraph) - `ErgoTreeParseError` (`'header-version-requires-size'` from the tree's own header, `'body-size-overflow'`, `'too-many-constants'`, `'soft-fork-without-size-bit'`, which is how an unsized tree with a non-SigmaProp root rejects, and `'nested-tree-truncated'`), `ExprTpeError` from a type read made while a node is built or from rule 1001's root type, and the body's wire parse errors (`ExprParseError` / `STypeParseError` / `SValueParseError` / `SigmaBooleanParseError` / `ReaderError`). **The `SBox` data parser and `@ergots/transaction`'s ErgoBoxCandidate codec both call this**, so both apply the same box rules. The bare `parseTree` is lenient by default (no rule 1001): the JVM's `private[sigma]` `checkType = false` form, which SANTA's blesser uses for the ErgoTree wire kind. `parseTree(bytes, { checkType: true })` is the JVM's `ErgoTree.fromBytes`. Apart from `parseTree`'s envelope checks, that option is the only difference between the box path's tree parse and the bare one.
- **`parseAdditionalRegisters(r, treeVersion, valDefTypes)`** reads a raw register count followed by the evaluated-value nodes for R4 through R9 (`ErgoBoxCandidate.scala:226-234`, sigma-state 6.0.7). `parseExpr` consumes each complete node on the shared reader with an empty constant store. The cast accepts constants, group generators, tuples and collections. Rule 1019 then checks the constant type, tuple item types or collection element type. An unsupported node is a hard `sbox-register-unsupported-expr` failure. Rule 1019 remains soft-forkable. A seventh register fails when its index is reached.

`parseEvaluatedValue(r, treeVersion, valDefTypes)` reads one expression and returns an `EvaluatedValueEntry`, or `undefined` if the parsed node fails the evaluated-value cast. The entry carries `tpe` and `value`, with `expr` on group generators, tuples and collections. `serializeEvaluatedValue(entry, w, treeVersion)` writes retained expressions through the versioned expression serializer. Caller-built `opaqueBytes` entries keep their direct-byte encoding. `Upcast` of a constant writes just that constant below tree version 3 (`ValueSerializer.scala:157-169,362-394`).

### Shared rules for `@ergots/transaction` (`violatesCheckV6Type` / `violatesEvaluatedValueCheckV6Type` / `sValueStructuralEq`)

Three pure functions forwarded top-level so that `@ergots/transaction` applies the JVM's rules from the same code as ergoscript does, rather than re-deriving them.

```ts
violatesCheckV6Type(tpe: SType): boolean
violatesEvaluatedValueCheckV6Type(entry: EvaluatedValueEntry, treeVersion: number): boolean
sValueStructuralEq(a: SValue, b: SValue): boolean
```

- **`violatesCheckV6Type(tpe)`** - rule-1019 `CheckV6Type` (JVM `ValidationRules.scala:165-205`): true iff `tpe` contains `SOption`, `SHeader` or `SUnsignedBigInt`, recursing through `STuple` items and `SColl` element types.
- **`violatesEvaluatedValueCheckV6Type(entry, treeVersion)`** - applies rule-1019 `CheckV6Type` to a parsed `EvaluatedValueEntry`: for a `Tuple` expression (`entry.expr?.tag === 'Tuple'`), checks each item's `exprTpe(item, treeVersion)` in order (`ValidationRules.scala:188-194`); otherwise checks `entry.tpe`. Used by `parseAdditionalRegisters` (`'register-v6-type'`, `ErgoBoxCandidate.scala:232`) and `@ergots/transaction`'s `parseContextExtension` (`TxParseError('extension-v6-type')`, `ContextExtension.scala:62`).
- **`sValueStructuralEq(a, b)`** implements uncosted Scala value equality for `startsWith` and `endsWith` (`CollsOverArrays.scala:44-46`, `:398-406`). Boxed integral values compare by numeric value across widths. Collections check equal length and runtime item type and dispatch by shape (`CollsOverArrays.scala:142-154`, `:162-176`, `:276-288`): `CollOverArray` vs `CollOverArray` compares via `Objects.deepEquals` (same primitive array class; `Tuple2`/`Some` use Scala `==`), `PairOfCols` vs `PairOfCols` compares `ls` and `rs` recursively, and `PairOfCols` vs `CollOverArray` always applies the ErgoTree v3+ rule (requiring a `Tuple2[]` backing array and comparing each component with `Objects.deepEquals`, strict boxed class equality); this is sound without a version parameter because `startsWith` and `endsWith` exist only from tree v3 (`methods.scala:1143-1181`) and storage-rent register checks compare identical shapes. Boxes compare by retained-byte id and group elements by point. `@ergots/transaction` also uses this helper for storage-rent register values after checking their declared types.

### Box trees (`boxTreeOf` / `reencodeTreeBytes` / `seedBoxTree`) and box bytes (`boxBytesOf` / `boxIdOf`)

The JVM keeps a box's tree bytes as received for `propositionBytes` and R1, and re-encodes the tree from its parsed structure wherever it re-serializes the box. `ErgoBox` carries only `ergoTreeBytes`, and the parsed tree lives in a `WeakMap` cache beside it.

```ts
boxTreeOf(ergoTreeBytes: Uint8Array): ErgoTree
reencodeTreeBytes(ergoTreeBytes: Uint8Array): Uint8Array
seedBoxTree(ergoTreeBytes: Uint8Array, tree: ErgoTree): void
boxBytesOf(box: ErgoBox): Uint8Array
boxIdOf(box: ErgoBox): Uint8Array
```

- **`boxTreeOf(ergoTreeBytes)`** returns the box's tree under box rules. It reads a `WeakMap` keyed by the `Uint8Array` **instance**, which `parseErgoTreeBytes` seeds with the tree it parsed, so parsed boxes are not parsed twice and spends reuse the ingest parse. On a miss (bytes not from box ingest, or a copied slice), it parses standalone with `checkType: true` and caches successes (failures are not cached). Do not mutate the returned tree. Miss rules:
  - **The tree's own reads run out of input** (`ReaderError('truncated')` not marked as nested, including header/size reads of a nested tree): a size-flagged tree degrades to `UnparsedErgoTree` over the raw bytes only when the bytes match its declared span (`bodyPos + declared` in JVM Int arithmetic, `ErgoTreeSerializer.scala:200`); otherwise the run-out propagates (for example `09 05 d1` throws `'truncated'`). A negative-as-Int declared size can end the span inside the size VLQ itself (`numBytes = 1 + L + toInt(v)` for VLQ length `L` in `[max(n, 5), 10]` writing `v = 2^32 + (n - 1 - L)` with the trailing `n - 1` bytes as prefix; for example `09 fe ff ff` and `09 fc ff ff ff` are valid spans, while `09 fe`, `09 80`, and `09 ff ff` propagate `'truncated'`). For an unsized tree or an empty array, `'truncated'` propagates (box ingest can still seed an empty span from a negative wrapping declared size).
  - **A nested tree runs out of input** (`'nested-tree-truncated'`): its constants or body reads, or its degrade span, run past the end of the bytes (its header and size reads count as the enclosing tree's, above). The result is ambiguous: in the box, the bytes after this tree may have held them — a nested tree may have degraded after reading past this tree's end and moved back, leaving this tree parsed, or degraded over a span that ends past this tree's end before this tree itself degraded. The miss throws `ErgoTreeParseError('box-context-required')` with the marker as `cause`; a JVM-faithful result for such bytes needs the ingest seed or `seedBoxTree`. The rule is conservative, a safe direction: some of these outcomes are decidable from the bytes alone, and the miss still refuses them. For example, an enclosing tree without the size flag cannot have degraded, so if its bytes came from box ingest, a nested run-out means the nested tree degraded to its declared span and this tree parsed; the miss throws rather than reconstruct that.
  - **Any other failure propagates.** It does not depend on the bytes after the tree: such bytes are not a valid box tree, and the JVM's `ErgoTree.fromBytes` (`ErgoTree.scala:413-415`, `checkType = true`) would throw too.
  - **Trailing bytes** after the parse end throw `ErgoTreeParseError('trailing-bytes')`: leaving them in place would make R1 (the raw bytes) and the re-encoding disagree.
- **`reencodeTreeBytes(ergoTreeBytes)`** is `serializeTree(boxTreeOf(ergoTreeBytes))`, cached on the same entry: the bytes the JVM's candidate serializer writes (`ErgoBoxCandidate.scala:142` → `serializeErgoTree`, `ErgoTreeSerializer.scala:105-127`). A parsed tree re-encodes from its structure, with its header byte as stored and, when size-flagged, its true size; an `UnparsedErgoTree` re-encodes to its raw bytes, as the JVM returns an `UnparsedErgoTree`'s bytes. It throws what `boxTreeOf` throws on a miss, and what `serializeTree` throws; only a success is cached, so a tree that cannot be re-encoded (Round-trip Carve-outs 1, 5, 6, 7 and 9) throws on every call. The result is the cached array (for an unparsed tree, the tree's own bytes), which callers must not mutate.
- **`seedBoxTree(ergoTreeBytes, tree)`** attaches a tree an embedder parsed itself to those bytes, as a JVM box built from an `ErgoTree` object carries its tree. ergots' SANTA eval harness uses it for its synthesized SELF, which the blesser builds from a leniently parsed tree.
- **Cache rules.** The rule from `eval/_box-id.ts` applies: the bytes must not be mutated after first use, or the cache goes stale. The key is the instance, so a copy of seeded bytes is a miss. The cache belongs to one module instance: if the package is loaded twice, each copy fills its own.
- **Copying `ergoTreeBytes`.** Code that copies a box's `ergoTreeBytes` must keep the ingested instance, or seed the copy with the original's tree: `seedBoxTree(copy, boxTreeOf(original))`. An object spread keeps the reference, and with it the entry; `slice()`, `Uint8Array.from`, a hex round-trip or a structured clone makes a new instance, which misses. A miss re-parses the span to a tree equal to the ingest's (an unparsed one may carry another diagnostic `error`), except for the two spans a standalone parse cannot reproduce: an empty span, where the miss throws `'truncated'`, and a span in which a nested tree read, or degraded, past the span's end, where it throws `'box-context-required'` (see the miss rule above).
- **Write sites.** `writeBoxBodyWithoutRef` writes `reencodeTreeBytes(box.ergoTreeBytes)`, so every box serialization here emits the re-encoded tree, as the JVM's does: `serializeSValue(SBox)` (the Box vector, and Box constants inside a tree, as in the JVM's `DataSerializer`), `serializeBoxBytes` (the fallback of `boxBytesOf` for a constructed box, and so its id), and `serializeBoxBytesWithoutRef` (`bytesWithoutRef`). The evaluator's `serialize` cost of a Box charges the re-encoded length ([`facts/ergoscript-eval.md`](./ergoscript-eval.md)); `@ergots/transaction`'s candidate serializer writes the re-encoded tree too ([`facts/transaction.md`](./transaction.md)).
- **Kept as received.** `ergoTreeBytes` stays raw wherever the JVM keeps the bytes: R1, `propositionBytes` and `ExtractScriptBytes`, and a parsed box's `retainedBytes`.
- **`boxBytesOf(box)` / `boxIdOf(box)`** (`eval/_box-id.ts`, root-exported) match JVM `ErgoBox.bytes` and `ErgoBox.id` (`ErgoBox.scala:87-92`): the slice retained during parsing for a wire-parsed box (`ErgoBox.scala:214-226`), or `serializeBoxBytes(box)` (writing the re-encoded tree) for a constructed box. The id is `blake2b256` over those bytes, memoized per box object. `@ergots/transaction` uses them for input/data-input id checks and storage-rent fees.

### `isP2PK(tree)` / `p2pkPublicKey(tree)`

- **Precondition:** `tree` is a valid `ErgoTree`.
- **Postcondition (`isP2PK`):** Returns `true` iff the tree's body is the canonical P2PK shape — `Const(SSigmaProp, ProveDlog(EcPoint))` or a `ConstPlaceholder` resolving to the same — matching sigma-rust's `Address::P2Pk.script()` recognition (`ergotree-ir/src/chain/address.rs:206-218`).
- **Postcondition (`p2pkPublicKey`):** Returns a defensive 33-byte copy of the compressed secp256k1 public key when `isP2PK(tree)` is true, else `null`. The returned buffer is fresh — mutating it does not affect the tree's internal storage.
- **Invariant:** Trees whose body is `CreateProveDlog(GroupElement)` (a derived form) are NOT classified as P2PK — sigma-rust only recognizes the canonical `Const(SSigmaProp, _)` form. Using a non-canonical shape would break the address → tree → address round-trip against any other Ergo implementation.

### `addressFromErgoTree(tree, network)` / `ergoTreeFromAddress(address)`

- **Precondition (`addressFromErgoTree`):** `tree` is a valid `ErgoTree`; `network` is `'mainnet'` or `'testnet'`.
- **Postcondition (`addressFromErgoTree`):** Returns a base58check Ergo address. If `isP2PK(tree)`, the address is P2PK (content bytes are the 33-byte EcPoint only, NOT the serialized tree). Otherwise the address is P2S (content bytes are the full serialized ErgoTree).
- **Postcondition (`addressFromErgoTree` failure):** Throws `AddressDecodeError('unknown-network')` if `network` is any value other than `'mainnet'`/`'testnet'` (a runtime guard for untyped / `as any` callers that bypass the `Network` literal type).
- **Precondition (`ergoTreeFromAddress`):** `address` is a base58check Ergo address with valid checksum and a supported address type.
- **Postcondition (`ergoTreeFromAddress`):** Returns the `ErgoTree` encoded by the address. P2PK addresses are reconstructed by synthesizing canonical bytes (`0x00 0x08 0xcd <33 bytes pubkey>`) and parsing them — every returned tree goes through `parseTree`, so the type invariants below hold. A P2S address's content bytes parse under the box rules, `parseTree(bytes, { checkType: true })`, as the JVM's decoder calls the one-argument `deserializeErgoTree` (`ErgoAddress.scala:322` → `ErgoTreeSerializer.scala:132-139`, `checkType = true`): a root that fails rule 1001 rejects a tree without the size flag (`'soft-fork-without-size-bit'`) and degrades a sized one, so a P2S address can decode to an `UnparsedErgoTree`.
- **Postcondition (failure):** Throws `AddressDecodeError` with `code` `'bad-base58'`, `'too-short'`, `'too-long'` (address string longer than `MAX_ADDRESS_STRING_LENGTH`, bounding the O(n²) base58 decoder), `'checksum-mismatch'`, `'invalid-p2pk-length'`, `'p2sh-unsupported'`, or `'unknown-type'`. A P2S address carrying malformed tree bytes throws what `parseTree` throws (see its postcondition), unwrapped by the address layer.
- **Round-trip invariant:** For any tree `t` that passes rule 1001 and whose re-parse stays inside the 4096-byte window, and matching network `n`, `ergoTreeFromAddress(addressFromErgoTree(t, n))` parses to a structurally equivalent `ErgoTree`. The address length cap admits trees up to `MAX_TREE_SIZE` (1 MiB), but decoding parses them under the window, where a read that begins past it degrades a sized tree and rejects an unsized one (see `parseTree`). P2SH addresses are NOT round-trippable through this function (they are derived from a 24-byte hash, not a serialized tree) and decoding one throws `p2sh-unsupported`.

## Internal modules (current monorepo surface)

The package's `index.ts` exposes the consumer-facing surface above. Internal modules under `wire/`, `mir/`, and `crypto/` carry additional types and error classes used inside this monorepo and its test suite:

```ts
// wire/parse.ts — one value read, in the JVM's order: enterDepth, then peekU8,
// then the window-checked read of the first byte (see "Value read order"); the node's
// construction checks, checkBuild(node, 'parse', treeVersion), run when its arm returns,
// before exitDepth (see "Node construction")
parseExpr(
  r: ByteReader,
  constantTypes: SType[],
  constantValues: SValue[],
  valDefTypes: Map<number, SType>,
  treeVersion: number
): Expr

// wire/parse.ts — the JVM's getSerializer with its rule-1002 CheckValidOpCode
// (ValueSerializer.scala:171-175): the payload parser for an opcode, or, before any payload
// byte is read, 'opcode-reserved' / 'unknown-opcode' for an opcode ergots has no parser for.
// parseExpr dispatches through it; the register value parse classifies a lead byte with it.
// The six opcodes the JVM parses — `71` `7f` `80` `e7` `e8` `e9` — have parsers here too,
// see `The six opcodes the JVM parses` under "Wire encoding by construct".
exprParserFor(opcode: number): ExprParser

// wire/serialize.ts
serializeExpr(e: Expr, w: ByteWriter, treeVersion: number): void

// wire/parse-stype.ts / wire/serialize-stype.ts — the version is required (see "Type reads")
parseSType(r: ByteReader, treeVersion: number): SType
parseSTypeWithFirstByte(c: number, r: ByteReader, treeVersion: number): SType
serializeSType(t: SType, w: ByteWriter): void

// wire/parse-svalue.ts / wire/serialize-svalue.ts
parseSValue(tpe: SType, treeVersion: number, r: ByteReader, valDefTypes: Map<number, SType>): SValue
serializeSValue(tpe: SType, v: SValue, treeVersion: number, w: ByteWriter): void

// wire/ergo-tree.ts — serializer-level constant substitution (body copied
// verbatim); consumed by the SubstConstants eval arm. See "substituteConstantsBytes" below.
substituteConstantsBytes(
  scriptBytes: Uint8Array,
  positions: number[],
  newConstants: readonly { tpe: SType; value: SValue }[],
  treeVersion: number,
): { bytes: Uint8Array; numConstants: number }

// wire/ergo-tree.ts — the JVM's deserializeErgoTree: the tree parsed on the reader it
// arrives on, under a 4096-byte window; the declared size used only on a degrade
// (see "parseTreeFromReader" below)
parseTreeFromReader(r: ByteReader, opts?: ParseTreeOptions, valDefTypes: Map<number, SType>): ErgoTree

// wire/ergo-tree.ts — consume one ergoTree under the box rules (checkType: true),
// return its raw span and seed the box-tree cache with the parsed tree. Re-exported
// top-level (see "ErgoBox sub-structure readers" above); consumed by
// @ergots/transaction's ErgoBoxCandidate codec.
parseErgoTreeBytes(r: ByteReader, valDefTypes: Map<number, SType>): Uint8Array

// wire/box-tree.ts (cache in wire/box-tree-cache.ts) — a box's tree under the box
// rules and its re-encoding. Re-exported top-level (see "Box trees" above).
boxTreeOf(ergoTreeBytes: Uint8Array): ErgoTree
reencodeTreeBytes(ergoTreeBytes: Uint8Array): Uint8Array
seedBoxTree(ergoTreeBytes: Uint8Array, tree: ErgoTree): void

// wire/parse-svalue.ts — box additional-registers section (u8 count + per-register
// EvaluatedValue expression followed by rule 1019 CheckV6Type on
// each complete value). Re-exported top-level; consumed by @ergots/transaction's
// candidate codec.
parseAdditionalRegisters(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): AdditionalRegisters

// wire/parse-svalue.ts — rule-1019 CheckV6Type predicate, shared by the register
// leg and @ergots/transaction's context-extension leg. Re-exported top-level.
violatesCheckV6Type(tpe: SType): boolean

// eval/bin-op/relation.ts — the JVM's uncosted data equality. Re-exported
// top-level; @ergots/transaction uses it for storage-rent register equality.
sValueStructuralEq(a: SValue, b: SValue): boolean

// wire/ergo-box-bytes.ts - box serialization
serializeBoxBytes(box: ErgoBox): Uint8Array
serializeBoxBytesWithoutRef(box: ErgoBox): Uint8Array

// wire/sigma-boolean.ts
parseSigmaBoolean(r: ByteReader): SigmaBoolean
serializeSigmaBoolean(sb: SigmaBoolean, w: ByteWriter): void
sigmaBooleanOpCode(sb: SigmaBoolean): number | null
proveDlogPublicKey(sb: SigmaBoolean): Uint8Array | null

// wire/reader.ts / wire/writer.ts
class ByteReader
class ByteWriter

// mir/expr-tpe.ts — the JVM's `tpe` read, version-aware and memoized per node (see
// "exprTpe as the JVM's tpe read"). ExprTpeError is re-exported top-level: a type read while
// a node is built, or rule 1001, lets it escape a parse.
exprTpe(e: Expr, treeVersion: number): SType
class ExprTpeError
// the type a MethodCall/PropertyCall was built with, keyed by node (see "Node construction")
recordCallType(e: MethodCall | PropertyCall, t: SType): void
recordedCallType(e: Expr): SType | undefined
// whether the JVM's parse put an Upcast over a pre-v3 ByIndex index, keyed by node (see "Node construction")
type IndexUpcast = 'upcast' | 'int' | 'unknown'
indexUpcastOf(t: SType): IndexUpcast
recordIndexUpcast(e: ByIndex, d: IndexUpcast): void
recordedIndexUpcast(e: Expr): IndexUpcast | undefined
// which operand of a pre-v3 relation the JVM's builder wrapped in an Upcast, keyed by node (see "Node construction")
type RelationUpcast = 'left' | 'right' | 'unknown'
relationUpcastOf(lt: SType, rt: SType): RelationUpcast | undefined
recordRelationUpcast(e: BinOp, d: RelationUpcast): void
recordedRelationUpcast(e: Expr): RelationUpcast | undefined

// mir/types.ts — the JVM's SAny: the one object parseSType returns for type code 97,
// exprTpe gives ByIndex over a tuple and unifyTypes binds for a tuple's element type, told
// apart from ergots' own fresh SAny by identity; and
// the JVM's NoType, which exprTpe gives an Apply of anything but a function, a collection or
// ergots' own SAny (see "Rule 1001 on the box paths")
const SANY_JVM: SType
const NOTYPE_JVM: SType

// mir/jvm-types.ts — the JVM's type equality and numeric tests (see "Node construction")
jvmTypeEquals(a: SType, b: SType): boolean | 'unknown'   // the parse-time checks only
scriptTypeEquals(a: SType, b: SType): boolean   // a decoded script's type in the substitution (facts/ergoscript-eval.md)
isOwnSAny(t: SType): boolean          // an SAny that is neither SANY_JVM nor NOTYPE_JVM
isJvmNumeric(t: SType): boolean       // SByte, SShort, SInt, SLong, SBigInt, SUnsignedBigInt
numericTypeIndex(t: SType): number    // 0–5 in that order (the JVM's SNumericType order); throws for a non-numeric type

// wire/check-build.ts — the JVM's construction checks for one node (see "Node construction")
type BuildSite = 'parse' | 'rebuild'
checkBuild(e: Expr, site: BuildSite, treeVersion: number): void

// wire/jvm-exceptions.ts — which ergots failures are the JVM's ClassCastException
const JVM_CLASS_CAST_CODES: ReadonlySet<string>
isJvmClassCast(err: unknown): boolean

// wire/jvm-method-table.ts — the JVM's SMethod.fromIds, by tree version class (see "Method lookups")
type MethodLookup = 'ok' | 'method-type-no-methods' | 'method-unknown'
jvmMethodTable(treeVersion: number): ReadonlyMap<number, readonly number[]>   // typeId → known method ids
jvmMethodLookup(typeId: number, methodId: number, treeVersion: number): MethodLookup
checkJvmMethod(node: 'MethodCall' | 'PropertyCall', typeId: number, methodId: number, treeVersion: number): void   // throws the soft ExprParseError

// mir/method-signatures.ts (consulted by exprTpe for MethodCall/PropertyCall)
interface MethodSignature {
  tDom: readonly SType[]
  tRange: SType
  tpeParams?: readonly STypeVar[]
  explicitTypeArgs?: readonly string[]
}
methodSignature(typeId: number, methodId: number): MethodSignature | undefined
explicitTypeArgNames(typeId: number, methodId: number): readonly string[]
specializeMethodRange(sig: MethodSignature, receiver: SType, argTpes: readonly SType[], explicitTypeArgs: Record<string, SType>): SType
resolveMethodCallType(sig: MethodSignature, receiver: SType, argTypes: readonly SType[], explicitTypeArgs: Readonly<Record<string, SType>>): SType
resolvePropertyCallType(sig: MethodSignature, receiver: SType | undefined, explicitTypeArgs: Readonly<Record<string, SType>>): SType
```

`parseExpr` accepts the parallel-indexed segregated constant arrays from the surrounding ErgoTree envelope. `constantTypes` is consulted by the `ConstantPlaceholder` handler to recover a placeholder's `SType` from its id; `constantValues` is reserved for substitution-at-parse-time semantics (sigma-rust's `substitute_placeholders` flag — not currently used). `valDefTypes` is a shared scope-wide `Map<ValId, SType>` populated by `ValDef` parsers and read by `ValUse` parsers (mirrors sigma-rust's `SigmaByteReader.val_def_type_store`); the outer envelope creates a fresh empty map per tree, and recursive descent shares it across the whole Expr graph. The JVM instead keeps one store per reader, shared by every tree that reader parses.

**`treeVersion` threading.** `parseSValue`, `serializeSValue`, `parseSType`, `parseExpr`, and `serializeExpr` all take a required `treeVersion: number`, threaded through every recursive call site (`Coll`, `Tuple`, `Option`, nested `SBox` registers) so V3-gated type and value codecs always read under the active version. `parseTree` and `serializeTree` inject `treeVersion` from `tree.header.version`. `SHeader` value parse/serialize delegate to `@ergots/scorex`'s `parseHeader` / `serializeHeader`.

**`parseSValue`'s result carries the data reader's `cls`.** Every collection the parser produces has `cls = dataClass(elem)`: the class the JVM's `CoreDataSerializer.deserializeColl` (`core/shared/src/main/scala/sigma/data/CoreDataSerializer.scala:166-191`) gives, as described in "A collection's class" of `facts/ergoscript-eval.md`. `SBoolean` and `SByte` collections are specialised over the primitive array; a pair item type is a `PairOfCols` with plain sides; every other item type is the plain class over its array. A consumer that compares parsed values structurally reads `cls` as part of the value; `serializeSValue`, the comparer and box ids ignore the field, so two values that differ only in `cls` round-trip and compare identically.

**`parseTreeFromReader(r, opts?)`.** Mirrors JVM `ErgoTreeSerializer.deserializeErgoTree` (sigma-state v6.0.6 `ErgoTreeSerializer.scala:141-215`): the tree is parsed on the arriving reader without forking a sub-reader, in five steps:
1. **The window** (`:142-144`). It notes `start = r.position`, saves `r.positionLimit` and sets `r.positionLimit = start + MAX_PROPOSITION_SIZE` (4096, `SigmaConstants.MaxPropositionBytes`, `core/.../sigma/data/SigmaConstants.scala:40`; every JVM caller passes it, `:132-135` and `ErgoBoxCandidate.scala:194`). The assignment is unconditional, so a nested tree (a Box constant's own tree) overwrites its parent's limit while it parses, as the JVM's does.
2. **Header and size, outside the `try`** (`:145-146`, `deserializeHeaderAndSize` `:217-238`). The header byte, then rule-1012 `CheckHeaderSizeBit` (`'header-version-requires-size'`), then, for a size-flagged header, the declared size, read with `readVlqU32 | 0` (the JVM's `getUInt().toInt`, `:221`): above 2^32−1 it rejects with `ReaderError('vlq-overflow')`; otherwise it wraps to an Int and is never checked. Errors here skip the `finally`, so the limit is not restored, and they reach an enclosing tree's `catch` unchanged.
3. **The tree-version check, after the size and before the constants** (`:150-154`). The JVM takes `scriptVersion = VersionContext.current.activatedVersion` (`ErgoTreeSerializer.scala:150`) and enters `VersionContext.withVersions(scriptVersion, treeVersion)` (`:152-154`), whose constructor throws `IllegalArgumentException` when `treeVersion > scriptVersion && scriptVersion >= 2` (`VersionContext.scala:20`), which the serializer's inner catch turns into `SerializerException("Tree version (<t>) is above activated script version (<a>)")` (`:191-193`). The reader's `activatedVersion` (`@ergots/scorex`) is this check's `scriptVersion`: when it is set and is 2 or more and the header's version is above it, `parseTreeFromReader` throws `ErgoTreeParseError('tree-version-above-activated')` here, before the constants. The code is NOT in the degrade set: it is the JVM's `SerializerException`, not a `ValidationException`, so the serializer's outer catch does not degrade a size-flagged tree on it, and nothing in an enclosing tree does either. A reader without `activatedVersion` set makes no check: the JVM's default context is (1, 1), where the constructor's requirement cannot fail. A nested tree (a Box constant's own tree) is parsed on the same reader, so it meets the same activated version. A reader given a value that is no signed byte makes no check either (`@ergots/scorex` refuses such a set on the reader, `TypeError`), so no honest nested parse can arm the check in another shape.
4. **Constants, then the body, on the same reader** (`:155-186`). For a segregated header the constants count is read with `readVlqU32 | 0`, and constants are read only when it is `> 0` (`deserializeConstants`, `:245-266`): a count that wraps negative gives no constants, and a positive count above 100000 throws `'too-many-constants'` before any constant is read (the JVM's `safeNewArray` bound, `core/.../sigma/util/package.scala:7-18`). The body is one value read (`parseExpr`), every value in the JVM's order (see "Value read order"), and each node passes the JVM's construction checks as it is built (see "Node construction"). With `opts.checkType`, rule 1001 then checks the root's type (see "Rule 1001 on the box paths"). On success the tree is `Parsed` and the cursor stays at the parse end: the declared size plays no part, as in the JVM, whose `propositionBytes` are re-read as `[startPos, r.position)` (`:179-181`).
5. **The degrade** (`:196-209`). A failure in the degrade set (see "ErgoTree union and the soft-fork degrade set" below), the JVM's `ValidationException`, is caught. A size-flagged tree degrades: `numBytes = (bodyPos − start + declared) | 0` (Int arithmetic, `:200`), and the span `[start, start + numBytes)` is checked before it is read. A negative `numBytes`, or one that runs past the end of the input from `start`, throws `ErgoTreeParseError('body-size-overflow')` with the caught error as `cause` (the JVM's `getBytes` fails there, `:202`: a hard reject); in a nested tree, a span past the end throws `'nested-tree-truncated'` instead, with the same `cause`, since the bytes after the enclosing tree in its box may have held it (still a hard reject). Otherwise the cursor, moved back to `start` (scorex's position setter; the JVM's `r.position = startPos`, `:201`), reads the `UnparsedErgoTree`'s bytes with `readBytes(numBytes)`, a detached copy. That re-read begins at `start`, inside the window, so it never trips the window however far it runs (`getBytes` checks once, on entry). In a tree without the size flag the failure is wrapped as `ErgoTreeParseError('soft-fork-without-size-bit')` with the original error as `cause` (the JVM's `SerializerException`, `:204-207`); the wrapper is not in the degrade set, so no enclosing tree degrades on it. Any other failure propagates unchanged, except that a `ReaderError('truncated')` raised in a nested tree's constants or body (inside its `try`; a run-out in its header or size read reaches the enclosing tree unchanged, step 2) is re-thrown by that nested tree as `ErgoTreeParseError('nested-tree-truncated')` with the `ReaderError` as `cause`: still a hard reject, marked, like the nested degrade span above, so that `boxTreeOf`'s miss rule can tell a nested tree's run-out from the tree's own.
6. **`finally`** (`:210-212`) restores the saved position limit, on success and after a degrade, and nothing else.

`parseTree(bytes, opts?)` wraps it with the envelope checks (empty input, the 1 MiB `'oversized'` cap, trailing bytes beyond a sized tree's declared span). It constructs a fresh reader over `bytes` and sets `opts.activatedVersion` on it before `parseTreeFromReader` runs. The `SBox` value arm and `@ergots/transaction`'s candidate codec reach it through `parseErgoTreeBytes`, which passes `checkType: true` and carries the reader's `activatedVersion` for the nested tree's check. `parseTreeFromReader` parses on the reader it arrives on and reads the level from it. A v0 `hasSize=false` tree is the ~99% mainnet-box case (empirically confirmed against the bootstrap-data snapshot at heights 1, 1000, 3849). The mainnet "burn" box at h=545,684 (tx 1, output 0) is `cd 07 02 1a 8e 6f 59 fd 4a`: header `0xcd` (version 5, the size flag, bits 6–7 set), declared size 7, and a body that is a Byte constant `02 1a` followed by five trailing bytes. The lenient parse gives a `Parsed` Byte-constant root with the cursor at byte 4. On the box path rule 1001 fails, the tree degrades, `numBytes = 2 + 7 = 9`, and the box continues at byte 9, as in the JVM (whose tree-version check, enforced only from activated version 2, did not apply at that height). Exported within the package for cross-module use by `parse-svalue.ts`.

**Reader sites and the activated version.** The eleven places in `@ergots/ergoscript` and `@ergots/transaction` that make a `ByteReader` for a tree, a value or a transaction set `activatedVersion` according to the JVM's context (`VersionContext` in force at the parse; `VersionContext.scala:17` has the pair, and `ErgoTreeSerializer.scala:150-154` reads it at the tree's parse). `@ergots/transaction`'s `blockVersionContext` and `unconfirmedVersionContext` derive the pair from the block version, the first for a block section (ergo `BlockTransactions.scala:184-202`) and the second for a peer's transaction or the mempool (`ErgoNodeViewSynchronizer.scala:830`, `ErgoMemPool.scala:319-325`):

| Site | Sets `activatedVersion` |
|---|---|
| `parseTree` (`wire/ergo-tree.ts`) | from `opts.activatedVersion`, set on the fresh reader it parses with |
| `parseTree`'s size re-read, and the box-tree cache's size re-read | nothing: the re-read reads no tree body |
| `substituteConstantsBytes` (`wire/ergo-tree.ts`) | the activated version its caller passes (`eval/subst-constants.ts` passes `knownActivatedVersion(ctx)`), set on the reader for the template's parse |
| the box-tree cache's standalone parse on a miss (`wire/box-tree.ts`) | nothing: a box read from the UTXO set is read outside any version context (ergo `UtxoStateReader.scala:122-130`) |
| `decodeScript` (`eval/_substitute-deserialize.ts`) | `knownActivatedVersion(ctx)`, set on the reader for the decoded script's parse |
| `Global.deserializeTo` (`eval/global-deserialize-to.ts`) | `knownActivatedVersion(ctx)`, set on the reader for the decoded value's parse |
| `serialize-cost.ts`'s re-read of a Tuple-expression register | nothing: the JVM parses nothing there, and the register's check runs at the box's read |
| `@ergots/transaction`'s `parseTransaction` | the `activated` half of the caller's `VersionContext`, set on the transaction's reader; the tree-version half goes to `parseAdditionalRegisters` / `parseContextExtension` |
| `parseBlockTransactions`' section reader (`wire/block-transactions.ts`) | nothing: the section is read on one reader and each transaction's own reader carries the version (next row) |
| `parseBlockTransactions`' per-transaction reader (`wire/block-transactions.ts`) | the `activated` half of `blockVersionContext(blockVersion, headerId)` for the section's own marker, set on each transaction's own reader through the internal `parseTransactionFromReader` |

`forkSubReader` carries the field onto the sub-reader (`@ergots/scorex`). A reader with nothing set behaves as the JVM's default context (1, 1), so no honest tree the JVM parsed meets a check it did not meet.

**`isTypeWrittenAt(t, treeVersion)` — the type writer's version** (`wire/serialize-stype.ts`, exported). The predicate `serializeBoxAtTreeVersion` consults for each of a box's R4–R9 registers, and for every Box nested in a register's value: `false` for a function type below tree version 3 (the JVM's writer has no case for an `SFunc` below v3, `TypeSerializer.scala:112`), in a collection's or an Option's element and in a tuple's items too. A type the predicate refuses throws `STypeSerializeError('sfunc-tree-version-too-low')` from `serializeBoxAtTreeVersion`. `serializeSType` keeps its no-version signature: a boxed callsite checks the type with `isTypeWrittenAt` first, and `@ergots/transaction`'s `validateStateful` calls `serializeBoxAtTreeVersion` at tree version 1 (the JVM's default write), so an output whose register carries a function type fails that write and the transaction rejects (`TxValidationError('output-not-serializable')`; `facts/transaction.md`). `boxBytesOf` and `writeBoxBodyWithoutRef`'s callers inside the evaluator pin tree version 0 for `Box.bytes` of a constructed box, where a version-aware write would throw at the pinned 0.

**ErgoTree union and the soft-fork degrade set.** `parseTree` / `parseTreeFromReader` return `ErgoTree = ParsedErgoTree | UnparsedErgoTree` (narrow with `isUnparsedTree`). A size-flagged tree whose constants, body, or root check fails with a JVM `ValidationException`-equivalent **soft-forkable** error degrades to `UnparsedErgoTree` holding its declared span verbatim plus the captured error. `serializeTree` re-emits those bytes verbatim, and `evaluate` / `evaluateWith` / `reduceWith` reject it with `EvalError('unparsed-ergotree')`. `isSoftForkableParseError` covers every JVM `ValidationException` error:
- `ExprParseError` / `SValueParseError` `'opcode-reserved'` and `'unknown-opcode'` (rule 1002 `CheckValidOpCode`; the six opcodes the JVM parses, `71` `7f` `80` `e7` `e8` `e9`, raise neither) and `'soption-tree-version-too-low'` (rule 1009 `CheckSerializableTypeCode`, `ValidationRules.scala:135`);
- `SValueParseError` `'register-v6-type'` (rule 1019 `CheckV6Type`), raised by a nested Box's registers after each register expression is parsed;
- `ExprParseError` `'method-type-no-methods'` (rule 1010 `CheckTypeWithMethods`) and `'method-unknown'` (rule 1016 `CheckAndGetMethodV6`) (see "Method lookups");
- `STypeParseError` `'type-code-primitive-unknown'` (rule 1017 `CheckPrimitiveTypeCodeV6`) and `'type-code-unknown'` (rule 1018 `CheckTypeCodeV6`), and `SValueParseError` `'data-type-not-serializable'` (rule 1009 for `SFunc` data) (see "Type reads");
- `ErgoTreeParseError` `'root-not-sigma-prop'` (rule 1001) and `'header-version-requires-size'` (rule 1012; only a nested tree raises rule 1012 inside the enclosing `try`);
- scorex `ReaderError` `'position-limit-exceeded'` (rule 1014 `CheckPositionLimit`, `ValidationRules.scala:169-192`): a checked read starting past the tree's 4096-byte window or a nested Box's candidate window.

Everything else rejects hard: malformed data (`truncated`, `vlq-overflow`, `value-out-of-range`), counts above JVM bounds, depth overruns, node-construction failures and `ExprTpeError`, `SHeader` data constants below v3 (`'sheader-tree-version-too-low'`, direct `SerializerException` at `CoreDataSerializer.scala:146`), non-data types at or below `LastDataType` (`'not-implemented-phase-2a'`), type code 0 (`'type-prefix-invalid'`), `Coll` elements without an RType (`'coll-elem-type-no-rtype'`), and the wrappers `'soft-fork-without-size-bit'` and `'nested-tree-truncated'`. Conformance: SANTA `ErgoTree.unparsed_soft_fork_roundtrip`, `Box.softfork_header_constant_reject`, `Box.sized_tree_declared_size`, `Box.tree_read_window`, and `Box.tree_root_type_check`.

**Reader depth after a degrade (JVM level leak).** Every JVM deserialize frame raises `r.level` on entry and lowers it only on normal return (`ValueSerializer.scala:396-411`, no `finally`), while `deserializeErgoTree`'s `finally` restores only `positionLimit` (`ErgoTreeSerializer.scala:196-212`). When a tree degrades, the depth levels of active frames stay on the reader for subsequent reads in the same transaction. ergots mirrors this natively by parsing on the shared reader and decrementing depth only on normal returns. Conformance: SANTA `Transaction.degraded_tree_depth_leak` and `Transaction.nested_degrade_depth_leak`.

**Rule 1001 on the box paths.** Rule 1001 `CheckDeserializedScriptIsSigmaProp` (`ValidationRules.scala:39-52`) requires a tree's root to type as `SSigmaProp`. The JVM runs it when `checkType` is set (`ErgoTreeSerializer.scala:173-175`), which covers box parsing, `ErgoTree.fromBytes`, and address decoding. ergots runs rule 1001 on:
- box ingest (`parseErgoTreeBytes`, used by `SBox` and `@ergots/transaction`);
- spends (`boxTreeOf`, including cache-miss standalone parses);
- P2S address decoding (`ergoTreeFromAddress`).

`parseTree` defaults to `{ checkType: false }` (lenient) and accepts `{ checkType: true }` to opt in.

The root's type is `exprTpe(root, header.version)`: `If` takes its true branch (`trees.scala:1351`), `Apply` takes an `SFunc` range, an `SColl` element type, ergots' own `SAny`, or `NOTYPE_JVM` (`values.scala:1247-1251`; `STuple` gives `NOTYPE_JVM`), and `ByIndex` over a tuple yields `SANY_JVM` (`STuple` extends `SCollection[SAny]`, `SType.scala:838-841`). Rule 1001 checks:
- `SSigmaProp` passes;
- ergots' own unresolved `SAny` passes (only reachable for caller-built `MethodCall`/`PropertyCall` outside the 199-pair JVM catalog);
- any other type (including `SANY_JVM`, `NOTYPE_JVM`, and tuple element types bound via `unifyTypes`) throws soft `ErgoTreeParseError('root-not-sigma-prop')` (degrades a sized tree; wraps as `'soft-fork-without-size-bit'` on an unsized tree);
- any `ExprTpeError` propagates as a hard reject (never degrades). `ExprTpeError` is root-exported.

**JVM `SAny` versus ergots' own `SAny`.** Rule 1001 rejects JVM `SAny` (`isInstanceOf[SSigmaProp.type]`). `SANY_JVM` (`mir/types.ts`) is a single frozen object returned by `parseSType` for type code 97, by `exprTpe` for `ByIndex` over a tuple, and by `unifyTypes` when unifying a collection pattern with a tuple (`package.scala:46-47`). Ergots' own `SAny` is always a fresh `{ tag: 'SAny' }` object produced only for uncatalogued caller-built calls. The two are distinguished by object identity (`===`). `SANY_JVM` fails rule 1001 and casting arms; structurally both are `{ tag: 'SAny' }`.

**`SANY_JVM` and `NOTYPE_JVM` in casting arms.** `exprTpe` mirrors JVM `ClassCastException` sites (`ByIndex`, `SelectField`, `Map`, `Slice`, `Append`, `OptionGet`, `OptionGetOrElse`, and `Filter`): an input typed `SANY_JVM` or `NOTYPE_JVM` throws `'<arm>-input-class-cast'` (`'map-mapper-class-cast'` for `Map`), and an input of any other incompatible concrete type throws `'<arm>-input-not-<class>'` (`'filter-input-not-scoll'`, `'slice-input-not-scoll'`, `'append-input-not-scoll'`, etc.; tuples count as collections for `Filter`/`Slice`/`Append`). Numeric-or-`NoType` checks on `Negation`, `BitInversion`, and `BitOp` live in `checkBuild` ("Node construction"): `NOTYPE_JVM` passes them, `SANY_JVM` fails hard.

`NOTYPE_JVM` (`mir/types.ts`) represents JVM `NoType` (the type of `Apply` over a non-function, non-collection). It fails casts and rule 1001, and passes numeric-or-`NoType` checks.

`exprTpe` reads a child's type only where the JVM does: for example, a `PropertyCall` with explicit type arguments (`Global.none[T]`, `106:10`) types solely from its explicit arguments without reading `obj.tpe` (`PropertyCallSerializer.scala:36-50`). Every node passes its construction checks during parsing (`checkBuild`), so casting nodes reject anywhere in the tree (even without `checkType` or inside untaken branches). Conformance: SANTA `Box.tree_root_type_check` and `Transaction.tree_root_type_check`.

**`exprTpe` as the JVM's `tpe` read.** `exprTpe(e, treeVersion)` (`mir/expr-tpe.ts`) computes a node's static type as the JVM's `tpe` reads it (constructor `require`s live in `checkBuild`):
- **Required `treeVersion`.** Parse passes header version; substitution and eval pass the evaluation's `treeVersion`.
- **Memoization.** Memoized per node and per version class (`< 3` vs `>= 3`) in `WeakMap`s keyed by node (caching `ExprTpeError` too, never engine errors). Callers must never mutate an `Expr` node or returned `SType` after construction.
- **Arithmetic below v3** (`DeserializationSigmaBuilder.applyUpcast`, `SigmaBuilder.scala:674-683,707-712,750-765`): reads both operand types and widens only when both are numeric (non-numeric left operand keeps its type; two differing numeric types pick the larger `numericTypeIndex`, `Byte 0..UnsignedBigInt 5`; ergots' own `SAny` propagates as own `SAny`). From v3, arithmetic takes `left.tpe` (`trees.scala:707`). `BitOp` always takes `left.tpe`.
- **`Apply`:** `SFunc` -> range, `SColl` -> element, ergots' own `SAny` -> itself, everything else -> `NOTYPE_JVM`.
- **`Filter`, `Slice`, `Append`:** `SColl`, `STuple`, and ergots' own `SAny` pass; `SANY_JVM`/`NOTYPE_JVM` throw `*-input-class-cast`; other concrete types throw `*-input-not-scoll`.
- **`Negation`, `BitInversion`, `BitOp`:** input or left operand type (checks live in `checkBuild`).
- **`SelectField`:** index is a signed byte (`SelectFieldSerializer.scala:22`). After the `STuple` cast, index `0`, `>= 128`, or past tuple arity throws `'select-field-out-of-range'` (`IndexOutOfBoundsException`); non-tuples throw the cast error first regardless of index. Over ergots' own `SAny`, indices `0` and `>= 128` still throw `'select-field-out-of-range'`.
- **`MethodCall`, `PropertyCall`:** returns `recordedCallType` when set, otherwise resolves via `mir/method-signatures.ts` ("Method-call return-type resolution").

**Node construction.** The JVM builds every node through `DeserializationSigmaBuilder`, the node's serializer, and its constructor, checking child types as soon as the node's bytes are read. None of these throws is a `ValidationException`, so all are hard rejects (no sized tree degrades).

`checkBuild(e, site, treeVersion)` (`wire/check-build.ts`) runs at two sites:
- `'parse'`: builder, serializer, and constructor checks immediately after reading the node's children.
- `'rebuild'`: constructor checks only, mirroring Kiama's reflective `dup` (`Rewriter.scala:236-320,446-471`) during Deserialize substitution ([`facts/ergoscript-eval.md`](./ergoscript-eval.md)).

**The parse hook.** `parseExpr` calls `checkBuild(node, 'parse', treeVersion)` before `exitDepth` (`ValueSerializer.scala:404-409`). Constants skip it (`ConstantNode`'s `require` holds for all parsed values). A failure propagates with depth raised, matching JVM error ordering when a construction failure precedes a later soft error.

Every child type read uses `exprTpe(child, treeVersion)`, propagating `ExprTpeError` directly:

| MIR node | Site | Reads | Check | Failure (`ExprParseError` unless noted) |
|---|---|---|---|---|
| `Upcast`, `Downcast` | parse | none | the target type is numeric (`NumericCastSerializer.scala:20-24`, `asNumType`) | `numeric-cast-target-not-numeric` (the JVM's `ClassCastException`) |
| `Upcast`, `Downcast` | both | input | numeric; `NOTYPE_JVM` fails (`trees.scala:398, 431`) | `numeric-cast-input-not-numeric` (`IllegalArgumentException`) |
| `Negation`, `BitInversion` | both | input | numeric or `NOTYPE_JVM` (`trees.scala:882, 900`) | `negation-input-not-numeric`, `bit-inversion-input-not-numeric` |
| `BinOp` Bit | both | left, then right, always: the `require`'s message reads `right.tpe` when the left fails (`trees.scala:913`) | both numeric or `NOTYPE_JVM` | `bit-op-operand-not-numeric` |
| `BinOp` Arith | both | left, right (`val opType`, `trees.scala:708`) | none | a throwing read only |
| `BinOp` Relation `Eq`, `NEq` | parse | left, right | before v3, two numeric types pass (the builder's upcast); otherwise `jvmTypeEquals` is not `false` (`equalityOp`, `SigmaBuilder.scala:686-693`); then, before v3, it records the operand the builder wrapped in an `Upcast` (below) | `relation-operand-type-mismatch` (`ConstraintFailed`) |
| `BinOp` Relation `Lt`, `Le`, `Gt`, `Ge` | parse | left, right | both numeric, as parsed; from v3 also `jvmTypeEquals` is not `false` (`comparisonOp`, `:696-704`); then, before v3, it records the operand the builder wrapped | `relation-operand-not-numeric`, `relation-operand-type-mismatch` |
| `BinOp` Relation, all six | rebuild | the operand recorded as wrapped, if any (before v3; the builder's `Upcast` rebuilt by `dup`, `trees.scala:398`) | numeric; `NOTYPE_JVM` fails | `numeric-cast-input-not-numeric` (`IllegalArgumentException`) |
| `If`, `TreeLookup` | both | all three children (`Quadruple.opType`, `trees.scala:1313`) | none | a throwing read only |
| `Map`, `Append`, `Slice`, `ByIndex`, `SelectField`, `OptionGet`, `OptionGetOrElse` | both | the node's own type (`transformers.scala:38, 62, 89, 254, 294-295, 600-601, 625-626`) | its casts | the `exprTpe` codes (`ExprTpeError`) |
| `ByIndex` | rebuild | first, where the parse recorded `'upcast'` (before v3), the index (the parse's `Upcast` rebuilt by `dup`, `trees.scala:398`) | numeric; `NOTYPE_JVM` fails | `numeric-cast-input-not-numeric` (`IllegalArgumentException`) |
| `OptionIsDefined`, `SigmaPropIsProven`, `SigmaPropBytes` | both | input (`val opType`, `transformers.scala:656, 324, 336`) | none | a throwing read only |
| `MethodCall` | parse | every call (its pair passed the method lookup): each argument, then the object (`MethodCallSerializer.scala:77-97`); then it records the call's type | none | a throwing read only |
| `PropertyCall` | parse | every call without explicit type arguments (its pair passed the method lookup): the object (`PropertyCallSerializer.scala:36-47`); then it records the call's type | none | a throwing read only |

Other MIR nodes (`Filter`, `Tuple`, `FuncValue`, `Apply`, `BlockValue`, `ValDef`, `Fold`, logical ops, sigma combinators, `Extract*`, `SizeOf`, `Exists`, `ForAll`, byte/hash predefs, `GetVar`, `Deserialize*`, `ConstantPlaceholder`, `ValUse`) read no child types during construction (`Filter`'s `tpe` is a casting `def` checked when read).

Conventions:
- **`jvmTypeEquals(a, b)`** (`mir/jvm-types.ts`): structural equality where `NOTYPE_JVM` and `SANY_JVM` match only themselves (`NoType !== SAny`), and ergots' own `SAny` returns `'unknown'` (treated as pass by parse checks). Substitution uses `scriptTypeEquals` (`NoType !== SAny`, no own-`SAny` wildcard).
- An operand typed as ergots' own `SAny` passes numeric and `jvmTypeEquals` checks; `NOTYPE_JVM` passes numeric-or-`NoType` checks and fails numeric checks.
- Packed Boolean relation pairs (`0x85`) arrive as two Boolean constants and go through the same checks.
- `MethodCall` and `PropertyCall` reads run after `SMethod.fromIds` accepts the pair (see "Method lookups"); `specializeFor` never throws (`SMethod.scala:193-199`).
- **Recorded call type:** The parse hook records each parsed call's specialized static type (`recordCallType`) in a node-keyed `WeakMap`, and `mapChildren` copies it onto rebuilt nodes during constant or Deserialize rewrites (`values.scala:1355`).
- **Builder `Upcast` on rebuild:** Below v3, `parseExpr` / `parseCollByIndex` record parse-time implicit upcasts on relations (`recordRelationUpcast`), arithmetic nodes (`recordArithUpcast`), and `ByIndex` (`recordIndexUpcast`). `mapChildren` copies these records onto rebuilt nodes so `'rebuild'` re-runs the `Upcast` numeric check (`trees.scala:398`) on the wrapped operand or index, matching Kiama `dup`.

In the parse arms, at the JVM's read position:
- **`parseCollection`:** after each item, `jvmTypeEquals(exprTpe(item, v), elemTpe)` must not be `false`, else `collection-item-type-mismatch` (`ConcreteCollectionSerializer.scala:35-39`).
- **`parseBlockValue`:** each item must be a `ValDef`, else `block-value-item-not-val-def` (`BlockValueSerializer.scala:38-40`, `ClassCastException`).
- **`parseMethodCall`:** from v3, after arguments and before method lookup/explicit type args, `args.length > 0`, else `method-call-empty-args` (`MethodCallSerializer.scala:53-55`).
- **`parseCollByIndex`:** below v3, right after the index, index type must be numeric with `numericTypeIndex <= 2` (`Byte`, `Short`, `Int`), else `by-index-index-not-int` (`ByIndexSerializer.scala:27-36`); records `'upcast'`/`'int'`/`'unknown'` via `recordIndexUpcast`.
- **`parseExtractRegisterAs`:** signed register id byte must be in `0..9`, else `extract-register-as-id-out-of-range` (`ExtractRegisterAsSerializer.scala:26-29`).
- **`parseSelectField`:** delegates to `exprTpe`'s cast-then-index checks (`'select-field-input-not-stuple'` / `'select-field-out-of-range'`).
- **`parseValDef`:** stores `valDefTypes.set(id, exprTpe(rhs, v))` and propagates any `ExprTpeError` directly with its original class.

**Method lookups.** `MethodCallSerializer.parse` and `PropertyCallSerializer.parse` check `(typeId, methodId)` via `SMethod.fromIds` (`SMethod.scala:344-349`); ergots mirrors this via `checkJvmMethod` (`wire/jvm-method-table.ts`). Both failures are soft (`ValidationException`, degrade set):
- **Rule 1010 (`CheckTypeWithMethods`):** `ExprParseError('method-type-no-methods')` when `typeId` has no methods container at the tree version (for example `SUnsignedBigInt`, id 9, below v3).
- **Rule 1016 (`CheckAndGetMethodV6`):** `ExprParseError('method-unknown')` when the container has no method of `methodId` at the tree version (`methods.scala:128-136`).
- **Table:** Two version classes selected by `isV3OrLaterErgoTreeVersion` (`VersionContext.scala:29`): versions 0-2 have 20 typeIds / 96 pairs; version 3+ has 21 typeIds / 199 pairs (pinned against `test/fixtures/conformance/jvm-method-table.json` across all 256 x 256 pairs at versions 0-7). Ids >= 128 are negative signed bytes on JVM and never match. TypeIds 1, 96, 97, 98, 102 (all versions) and 2-6 (below v3) have empty containers (rule 1016).
- **Position:** After object/arguments (and v3 empty-args assert for `MethodCall`) and before explicit type arguments (`MethodCallSerializer.scala:53-65`, `PropertyCallSerializer.scala:33-45`).
- **Eval gate:** The method dispatcher's `minVersion` gate (`EvalError('tree-version-too-low')`) remains a defensive check for hand-built MIR or contexts evaluated below the tree version; parsed trees fail method lookup at parse time first.

**Type reads.** `parseSType(r, treeVersion)` (`wire/parse-stype.ts`) mirrors JVM `TypeSerializer.deserialize` (`TypeSerializer.scala:130-237`) under the active `treeVersion`:
- **Rule 1017 (`CheckPrimitiveTypeCodeV6`):** `STypeParseError('type-code-primitive-unknown')` (soft) for embeddable primitive ids outside the active table (`1..8` below v3, `1..9` from v3; ids 10 and 11 fail at every version, id 9 fails below v3), checked before later bytes of compound codes (`46 00` fails rule 1017 before reaching `00`).
- **Rule 1018 (`CheckTypeCodeV6`):** `STypeParseError('type-code-unknown')` (soft) for codes `107..111`, `113..255`, and `112` (`SFunc`) below v3.
- **Hard errors:** Code `0` throws `'type-prefix-invalid'` (JVM `InvalidTypePrefix`, with the window check running first); non-`STypeVar` `SFunc` type params throw `'invalid-sfunc-tpe-params'`; truncated `STypeVar` names throw `ReaderError('truncated')`. All 256 first bytes at v0 and v3 are pinned in `test/wire/jvm-type-reads.test.ts`.

**The version at each read site** (`isV3OrLaterErgoTreeVersion`):

| Site | Version | ergots |
|---|---|---|
| A tree's segregated constants and its body (every `wire/mir/` arm) | the tree's header version (`ErgoTreeSerializer.scala:154`) | `parseTreeFromReader` passes `header.version`; `parseExpr` threads it to each arm |
| A Box constant's registers | the ENCLOSING tree's: the Box's own tree scopes its version to its own parse (`VersionContext.scala:99-100`) | `parseSValue(SBox, treeVersion)` passes its own `treeVersion` to `parseAdditionalRegisters` |
| A Box constant's own tree | its own header version | `parseErgoTreeBytes` |
| A script decoded at spend | the spent tree's (`Interpreter.scala:207, 245`) | the substitution's `ctx.treeVersion ?? tree.header.version` |
| A SubstConstants template's constants, at eval | the spent tree's | `substituteConstantsBytes(..., treeVersion)`, the evaluation's |
| A transaction's box registers and context extension | the version context of the parse (`blockVersionContext` for block sections, `unconfirmedVersionContext` for peers/mempool, or the caller's `VersionContext` in `parseTransaction`) | `@ergots/transaction` passes the pair's tree-version half to `parseAdditionalRegisters` and `parseContextExtension`, and the activated half on the reader ([`facts/transaction.md`](./transaction.md)) |
| A transaction's output trees (`parseErgoTreeBytes`) | the version context of the parse: the activated version arms the tree-version check of the enclosing transaction's reader, and a Box constant nested in a register inherits it | `@ergots/transaction`'s `parseTransaction` sets `activatedVersion` on the reader |
| `serialize-cost.ts`'s re-read of a Tuple-expression register | any version whose table holds the register's types | 3, whose table holds every version's |

**SFunc data (rule 1009).** `SFunc` (code 112 > `LastDataType` 111) has no data form and fails `CheckSerializableTypeCode` (`CoreDataSerializer.scala:144-146`) with soft `SValueParseError('data-type-not-serializable')` (reachable from v3; below v3 rule 1018 fails first). Non-data types at or below 111 (`SPreHeader`, `SContext`, `SGlobal`, `SAny`, `STypeVar`) throw hard `SValueParseError('not-implemented-phase-2a')` (JVM `SerializerException`).

**`Coll` element type (`stypeToRType`, hard).** Immediately after reading a `Coll` length and before reading any item (even for empty collections), `deserializeColl` resolves `Evaluation.stypeToRType(elem)` for every element type other than `Boolean`, `Byte`, or a direct non-pair tuple (`CoreDataSerializer.scala:152-166`). Any `STypeVar` or non-unary/polymorphic `SFunc` anywhere inside `elem` throws hard `SValueParseError('coll-elem-type-no-rtype')`.

**Where each failure lands.** Soft failures degrade a sized tree and wrap as `'soft-fork-without-size-bit'` on an unsized tree. Top-level registers and extensions propagate to the transaction parser. Spend-time decode and `SubstConstants` report soft type failures as `'deserialize-parse-failed'` or `'subst-constants-error'` with the original error as `cause`.

**`isJvmClassCast(err)`** (`wire/jvm-exceptions.ts`) classifies JVM `ClassCastException`-equivalent errors (`JVM_CLASS_CAST_CODES`):
- `ExprTpeError`: `by-index-input-class-cast`, `by-index-input-not-scoll`, `option-get-input-class-cast`, `option-get-input-not-soption`, `option-get-or-else-input-class-cast`, `option-get-or-else-input-not-soption`, `select-field-input-class-cast`, `select-field-input-not-stuple`, `map-mapper-class-cast`, `map-mapper-not-sfunc`, `filter-input-class-cast`, `filter-input-not-scoll`, `slice-input-class-cast`, `slice-input-not-scoll`, `append-input-class-cast`, `append-input-not-scoll`;
- `ExprParseError`: `numeric-cast-target-not-numeric`, `block-value-item-not-val-def`, `fun-def-tpe-arg-not-type-var`;
- `SValueParseError`: `sbox-register-unsupported-expr` (`ErgoBoxCandidate.scala:231`).

Kiama's strategy leaves the Deserialize node in place on these cast failures (`Rewriter.scala:180-191`). Register casts run after full expression parsing; payload errors keep their original class. Conformance: SANTA `Box.tree_parse_acceptance`, `Box.tree_bool_pair_form`, `Box.tree_nested_degrade`, and their `Transaction.*` twins.

**Value read order.** The JVM reads every value in three steps (`ValueSerializer.scala:396-411`):
1. Increment reader depth (`enterDepth`, throwing `'max-tree-depth-exceeded'` above the cap).
2. Unchecked peek of the first byte (`peekU8`, throwing hard `ReaderError('truncated')` at end of input without checking `positionLimit`).
3. Window-checked read of that byte (constant type code or opcode).

`Relation2` (`Relation2Serializer.scala:40-52`) peeks the same way for packed Boolean pairs (`0x85`). Data reads do not peek and hit the window check before end-of-input. Consequently, a value read starting past the window at the very end of input rejects hard (`'truncated'`) rather than degrading on rule 1014 (pinned by SANTA `Transaction.tree_read_window`).

**Count bounds inside a tree.** Every count inside a tree matches the JVM's reader and bound, throwing hard (outside the degrade set) when exceeded:
- **`Apply`/`MethodCall` args, `BlockValue` items, `FuncValue` args, `SigmaAnd`/`SigmaOr` items:** `getUIntExact`, max `100,000` (`safeNewArray`, `package.scala:7-18`): `'apply-too-many-args'`, `'method-call-too-many-args'`, `'block-too-many-items'`, `'func-value-too-many-args'`, `'sigma-and-too-many-items'`, `'sigma-or-too-many-items'`.
- **`ConcreteCollection` / Boolean-constant collection items:** `getUShort` (max `0xFFFF`), checked before reading the element type (`ConcreteCollectionSerializer.scala:27-29`): `'collection-size-out-of-range'`.
- **Segregated constants count:** `readVlqU32 | 0`, read only when `> 0`, max `100,000` (`'too-many-constants'`).
- **`CTHRESHOLD`** (`SigmaBoolean.scala:94-101,223`): `k` and `n` read as `getUShort` (max `0xFFFF`), then `n` children, then `k <= n` and `n <= 255`. Empty `Cand`/`Cor` and `k = 0` `Cthreshold` parse, serialize, and verify to match JVM (`facts/ergoscript-sigma.md`).
- **Register `Tuple` arity:** signed `getByte` (`0..127`), rejecting `>= 128` before reading items (`'sbox-register-tuple-arity'`, `TupleSerializer.scala:27-36`). Parsed register `Tuple` expressions retain `expr` and evaluate lazily to `tupleColl(items)` (`Coll[Any]` at every arity, [`facts/ergoscript-eval.md`](./ergoscript-eval.md)).
- **Data lengths:** `SString` uses `getUIntExact` (`'string-too-long'` before window check). `SBigInt` and `SUnsignedBigInt` use `getUShort().toShort` (`> 0xFFFF` hard reject; signed short `> 32` rejects immediately as `'bigint-too-large'`/`'unsigned-bigint-too-large'`; `<= 0` hits `getBytes` window check first, then `'bigint-empty'`/`too-large`, with 0-byte `UnsignedBigInt` decoding to `0n`).
- **Type code 0:** window check runs before `'type-prefix-invalid'` (`TypeSerializer.scala:133-135`).
- **Header points:** `minerPk` and v1 `powOnetimePk` validate via `parseHeader`'s `validatePoint` option as read (`'group-element-invalid-point'`); v1 `d` is read even when length is `0` so the window check runs (`ErgoHeader.scala:73-77,90`).
- **Ids:** `FuncValue` arg ids and `ValUse` ids wrap via `getUInt().toInt`; `ValDef` ids use `getUIntExact` (max `Int.MaxValue`, `'val-def-id-out-of-range'`).
- **`0x85` lookahead:** applies only to `Relation2`'s nine opcodes (`GT`, `GE`, `LT`, `LE`, `EQ`, `NEQ`, `BinOr`, `BinAnd`, `BinXor`).

**`getUShort` VLQ wrapping.** The JVM `VLQReader.getUShort()` (`scorex-util` `VLQReader.scala:30-34`) reads `getULong().toInt` before its range check `0 <= x <= 0xFFFF`, so it accepts an over-long VLQ (up to 10 bytes) whose low 32 bits fall in `[0, 0xFFFF]`. ergots matches this via `ByteReader.readUShortVLQ` at every `getUShort` site: the collection counts, the SigmaBoolean counts and `k`, the BigInt and UnsignedBigInt lengths, the SBox index, `@ergots/transaction`'s io counts and proof length, and `@ergots/nipopow`'s envelope `future_pad_length` fields. Each caller supplies an `onOutOfRange` factory so out-of-range values still throw the caller's domain parse error class.

**`substituteConstantsBytes(...)`** is the byte-surgery behind the `SubstConstants` eval arm. It mirrors JVM `ErgoTreeSerializer.substituteConstants` (`ErgoTreeSerializer.scala:320-411`): the header + constants segment are re-parsed and re-serialized, but the tree BODY is copied **verbatim** — never parsed as an `Expr`. This is the consensus-faithful behavior: a crafted template whose body is not valid Expr bytes is returned unchanged (0 constants ⇒ no substitution) where a full `parseTree` throws. ergots **leads** this fix — sigma-rust still uses the parse-based `with_constant` and shares the divergence (routed to sigma-rust); JVM is canonical. JVM-parity details encoded in the fn (`ErgoTreeSerializer.scala:286-411`):

- Out-of-range positions (negative or `>= numConstants`) are a silent no-op; duplicate positions are FIRST-wins (`getPositionsBackref:286-299`).
- A signed `SBigInt` constant reads from 1 to 32 two's-complement bytes in every tree version. This puts every decoded value in `[-2^255, 2^255 - 1]`. The writer requires that same range in every version, including when `SubstConstants` selects a replacement (`CoreDataSerializer.scala:33-38,116-122`, `ErgoTreeSerializer.scala:344-359`, sigma-state 6.0.7).
- `newConstants` holds the replacements, each a value with its type, as the JVM passes `newVals: Array[Constant[SType]]` (`:320-322`); the eval arm gives each `newValues` item its lifted type. `positions[i]` goes with `newConstants[i]`, and the two lengths are compared first (`:323`, `'subst-length-mismatch'`). A template constant that a position names is compared with the type of the replacement its first position names, by `sTypeEquals` (`require(c.tpe == newConst.tpe)`, `:356`; a difference is `'subst-type-mismatch'`), and that replacement is written by its type (`:358`). A replacement that no position names is neither compared nor written.
- Every constant (substituted or not) is re-serialized via `serializeSType`/`serializeSValue` (matching JVM's `constantSerializer`), so the constants segment is NOT a verbatim copy — only the body is.
- The size prefix is re-emitted only when `treeVersion >= 3` (`isV3OrLaterErgoTreeVersion`, the V6 soft-fork; `:369-375`); for the v≤2 range ergots evaluates it is dropped, so a `hasSize` template's output omits the size slot — exactly as JVM does. `treeVersion` is the evaluation's ErgoTree version, NOT the template header's.
- The template's header and size are read as `deserializeHeaderWithTreeBytes` reads them (`:269-274`, through `deserializeHeaderAndSize`): rule 1012, then, for a size-flagged header, the declared size with `readVlqU32` (above 2^32−1 `ReaderError('vlq-overflow')`), otherwise unused. The constants count follows `deserializeConstants` (`:245-266`), as in the tree parse: `readVlqU32 | 0`, constants read only when it is `> 0` (a count that wraps negative gives none), above 100000 `'too-many-constants'`.
- The size field does NOT bound the body read (`treeBytes = r.getBytes(r.remaining)`); the body is all remaining bytes.

New `ErgoTreeParseError` codes from this fn: `'subst-length-mismatch'`, `'subst-type-mismatch'` (the eval arm re-wraps them as `EvalError('subst-constants-error')`).

**Method-call return-type resolution.** For `MethodCall` / `PropertyCall`, `exprTpe` first returns the type recorded when the node was built (see "Node construction"): the parse hook records the specialized type over parse-time operand types, and a substitution rebuild copies that record onto the rebuilt call (`values.scala:1355-1357`). For a node with no record (caller-built MIR), `exprTpe` consults the 199-pair JVM v6.0.7 signature catalog in `mir/method-signatures.ts` (transcribed from `methods.scala:232-2021`, covering all pairs in `jvmMethodTable(3)` and its 96-pair pre-v3 subset) and resolves the return type in the three-step JVM order:

1. **Explicit substitution (`withConcreteTypes`, `MethodCallSerializer.scala:77-86`, `PropertyCallSerializer.scala:36-46`):** filter `explicitTypeArgs` by `sig.explicitTypeArgs` and apply that substitution to the generic method `SFunc`. For a `PropertyCall` with declared `explicitTypeArgs`, receiver specialization is skipped.
2. **Operand specialization (`SMethod.specializeFor`, `SMethod.scala:177-199`, `MethodCallSerializer.scala:87-94`, `PropertyCallSerializer.scala:47-50`):** unify the method's domain against `[receiver, ...argTypes]` (`resolveMethodCallType`) or `[receiver]` (`resolvePropertyCallType` when `sig.explicitTypeArgs` is absent) via `unifyTypeLists`. On non-empty unification, apply that substitution to the method; on failed or empty unification, keep the method unchanged so unbound type variables remain as `STypeVar`s.
3. **Second explicit substitution (`MethodCall.tpe`, `values.scala:1355-1357`):** apply the same declared explicit substitution to the specialized `tRange` (`applySubst`). A repeated substitution that would replace a nested `SFunc`'s `STypeParam` with a non-variable type throws `ExprTpeError('type-subst-invalid-tpe-param')` (Kiama `makeInstance` `RuntimeException`, `Rewriter.scala:258-265`, a hard reject).

A caller-built `MethodCall` / `PropertyCall` whose `(typeId, methodId)` is outside the 199-pair catalog receives a fresh `{ tag: 'SAny' }` (ergots' own `SAny`); parsed trees never hit that branch because `checkJvmMethod` (`SMethod.fromIds`) rejects unknown pairs before typing. The catalog shares the `(typeId, methodId)` namespace with `wire/jvm-method-table.ts` and the evaluator handler registry (`eval/method-call.ts`) - see [`facts/ergoscript-eval.md`](./ergoscript-eval.md).

**Re-exported wire symbols.** `parseSigmaBoolean` / `serializeSigmaBoolean` and their error classes `SigmaBooleanParseError` / `SigmaBooleanSerializeError` are exported from the package root (`src/index.ts`, alongside `parseSValue`/`serializeSValue`) for consumers that round-trip a **bare** `SigmaBoolean` (op_code + payload, without `SValue`/`SType` framing). `sigmaBooleanOpCode` and `proveDlogPublicKey` remain internal module exports, and the remaining wire symbols above are documented internal shapes for monorepo tooling and tests.

## Round-trip invariant

For any byte sequence `b` accepted by `parseTree`:

```
serializeTree(parseTree(b)) === b   (byte-equal)
```

This holds for every ErgoTree variant we ship. The corpus test asserts this on 255 passing fixtures plus 1 mainnet-fixture stub plus 6 upstream-buggy fixtures (the 6 are excluded from byte-equality; sigma-rust itself does not round-trip them — see `fixture-gen/known_unstable.json`).

**Carve-out 1 — arity-0/1 generic-tuple TYPE:** trees whose serialized types include an arity-0/1 generic-tuple TYPE (`0x60` + len 0/1) PARSE but cannot re-serialize — `serializeSTuple` throws `'tuple-too-short'`, mirroring the JVM's own asymmetry (`TypeSerializer.scala:188-194` parse has no arity require; `:93-94` serialize `sys.error`s < 2). The reverse-direction precedent is the AvlTree any-length-digest note.

**Carve-out 2 — noncanonical Option tags:** any wire Option tag byte > 0x01 parses as Some (JVM scorex-util `getOption`: ANY nonzero = Some) but re-serializes to the canonical `0x01` — so `serializeTree(parseTree(b)) ≠ b` for trees carrying noncanonical tags (SOption DATA constants, `DeserializeRegister.default`, `ByIndex.default`, SAvlTree `valueLengthOpt`). The JVM has the identical asymmetry (`putOption` emits 1/0); it round-trips such trees only because `ErgoTree` RETAINS original bytes rather than re-serializing (`ErgoTree.scala:65-67,123-131`) — ergots likewise retains verbatim slices where consensus reads the bytes as received (SBox `ergoTreeBytes` for R1 and `propositionBytes`; a parsed box's retained slice for its `bytes` and id). Where the JVM re-serializes a box it normalizes these tags, and so does ergots: tx ids and the signing message, constructed boxes' `bytes` and ids, the box-size and dust checks, and `bytesWithoutRef` write the tree through `reencodeTreeBytes` (see "Box trees"). Tooling note: `addressFromErgoTree` re-serializes, so a noncanonical on-chain tree yields a different P2S address than a JVM node derives from retained bytes — tooling-level, not consensus.

**Carve-out 3 - noncanonical identity GroupElements:** a GE payload with lead byte `0x00` and any bytes `1..32` parses as the identity and re-serializes canonically (33 zeros), matching JVM `GroupElementSerializer` (`:20-42`). Box re-serializations normalize these encodings via `reencodeTreeBytes` while `ergoTreeBytes` and parsed box retained bytes stay verbatim. Invalid non-`0x00`-lead payloads reject at parse (`'group-element-invalid-point'` / `'ec-point-invalid'`). See `GroupElement canonical parse` below.

**Carve-out 4 - declared size differing from body:** A size-flagged tree parses on the arriving reader, using its declared size only if it degrades, and `serializeTree` writes the true body size (`09 03 08 d3` and `09 01 08 d3` both re-serialize to `09 02 08 d3`, pinned by SANTA `Box.sized_tree_declared_size` and `Transaction.sized_tree_declared_size`). With `allowTrailingBytes: false`, `parseTree` tolerates bytes after the parse end inside a size-flagged tree's declared span and rejects bytes beyond it with `'trailing-bytes'`. Box paths keep raw bytes on `ergoTreeBytes` and write `reencodeTreeBytes` on re-serialization.

**Carve-out 5 - `FuncValue` arg ids and `ValUse` ids outside `[0, 2^31)`:** Parsed via wrapping `getUInt().toInt` (`FuncValueSerializer.scala:36`, `ValUseSerializer.scala:13`), so ids >= `2^31` parse as negative Ints and cannot be re-encoded (`putUInt` rejects negative Ints -> `ExprSerializeError('func-value-arg-id-out-of-range')` / `'val-use-id-out-of-range'`). Transactions with such output trees reject at parse (`TxParseError('output-tree-not-reencodable')`).

**Carve-out 6 - `SAvlTree` `keyLength` or `valueLengthOpt` >= `2^31`:** Parsed via wrapping `getUInt().toInt` (`AvlTreeData.scala:84-85`) and rejected on write outside `[0, 2^31 - 1]` (`SValueSerializeError('savltree-key-length-out-of-range')` / `'savltree-value-length-out-of-range'`). Transactions with such output trees reject with `TxParseError('output-tree-not-reencodable')`.

**Carve-out 7 - `STypeVar` name re-encoding past 255 bytes:** Parsed via lossy UTF-8 (`TypeSerializer.scala:202-205`, turning each ill-formed byte into 3-byte U+FFFD) and rejected on write above 255 UTF-8 bytes (`STypeSerializeError('stypevar-name-length')`, `putUByte`). Transactions with such output trees reject with `TxParseError('output-tree-not-reencodable')`.

**Carve-out 8 - nodes serialized under a different companion opcode:**
- A `ConcreteCollection` of `SBoolean` whose items are all constants (`isBooleanConstants`, `values.scala:871-875`) writes as packed `0x85` (`ConcreteCollectionBooleanConstantSerializer.scala:16-30`), including empty collections; a non-Boolean constant item in hand-built MIR throws `ExprSerializeError('collection-item-not-boolean-constant')` (parsed trees fail `'collection-item-type-mismatch'` during parsing).
- A 0-arg `MethodCall` (`0xdc`) writes as `PropertyCall` (`0xdb`, `values.scala:1351`); at tree v3+, 0-arg `MethodCall` rejects at parse (`'method-call-empty-args'`).

**Carve-out 9 - Box constant with index >= `0x8000`:** Parsed via `getUShort()` into a JVM signed `Short` (`ErgoBox.scala:56,218,224`) and rejected on write outside `[0, 0x7FFF]` (`SValueSerializeError('sbox-index-out-of-range')`). Output-tree Box constants reject at transaction parse (`'output-tree-not-reencodable'`); register/extension Box values reject when serialized or hashed.

For the body-only round-trip (i.e., parsing a `parseExpr` output and reserializing through `serializeExpr` into a fresh `ByteWriter`), the same byte-equality invariant holds.

## Type invariants (wire-side shapes)

These hold on every `ErgoTree` returned by the public API. Callers may rely on them without re-checking. The discriminated-union types `SValue`, `Expr`, and `SigmaBoolean` are shared across slices — see [`facts/ergoscript-eval.md`](./ergoscript-eval.md) for the canonical `SValue` / `SType` / `Expr` definitions and [`facts/ergoscript-sigma.md`](./ergoscript-sigma.md) for `SigmaBoolean`.

```ts
type Network = 'mainnet' | 'testnet'
type AddressType = 'P2PK' | 'P2S'

interface TreeHeader {
  version: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7   // bits 0..2 of rawHeader
  hasSize: boolean                          // bit 3: VLQ-u32 body size follows
  constantSegregation: boolean              // bit 4: segregated constants section
  rawHeader: number                         // the header byte as received: bits 0–4 match the three
                                            // fields above; bits 5–7 are kept as stored
}

interface ErgoTree {
  header: TreeHeader
  constantTypes: SType[]            // parallel to constants[]; required for byte-exact re-serialize
  constants: SValue[]               // empty when header.constantSegregation === false
  body: Expr                        // root expression
}
```

- `rawHeader` is the on-wire byte. The `version`, `hasSize`, `constantSegregation` fields are derived projections kept on the struct so callers don't need to re-decode bits. `serializeTree` writes `rawHeader` as stored and validates only its bits 0–4 against the derived fields — a hand-constructed `ErgoTree` whose bits 0–4 disagree is rejected at serialize time with `'header-inconsistent'`. Bits 5–7 round-trip: the JVM writes the header as stored and never inspects them (`ErgoTreeSerializer.scala:79-91`). The mainnet burn box's header `0xcd` has bits 6–7 set.
- `constantTypes` is parallel to `constants[]` and carries the per-constant `SType` recovered from the wire. It's necessary because a parsed `SValue` does not unambiguously encode its `SType` for some edge cases (empty `Coll`, `None` for `SOption`); sigma-rust avoids this because its `Constant { tpe, v }` couples them at the struct level.

`ErgoBox`, `AvlTreeData`, and `Closure` shapes are stable (see [`facts/ergoscript-eval.md`](./ergoscript-eval.md)).

```ts
interface ErgoBox {
  // ... value, ergoTreeBytes, creationHeight, tokens, txId, index ...
  registers: Record<number, EvaluatedValueEntry | undefined>
}

interface AvlTreeData {
  digest: Uint8Array              // parse: exactly 33 bytes (fixed-33 read); runtime: any length (JVM accepts any)
  treeFlags: number               // u8: bit 0 insertAllowed, bit 1 updateAllowed, bit 2 removeAllowed, bits 3-7 reserved
  keyLength: number               // u32 (VLQ-encoded on the wire)
  valueLengthOpt: number | null   // null = variable; non-null = fixed value length
}
```

- `ErgoBox.registers` carries a per-register `SType` (the `{ tpe; value }` record), matching sigma-rust's `NonMandatoryRegisters` storing `Constant<'static>`. The per-register `SType` is required by the downstream `ExtractRegisterAs` evaluator arm's type-assertion (see eval slice).
- **GroupElement canonical-bytes invariant:** every GE value reaching the runtime is canonical — a curve-valid compressed point or the canonical 33-zero identity. The wire layer enforces this at parse (see `GroupElement canonical parse` below); the canonical home for the invariant is [`facts/ergoscript-eval.md`](./ergoscript-eval.md) Type invariants.

## Wire encoding by construct

The per-construct wire formats below complement the function signatures (Internal modules) and the error taxonomy (which lists each code's trigger). Where a code is named here, its enumeration lives in the taxonomy.

### `SUnsignedBigInt` value codec (type code 9)

`SUnsignedBigInt` is in the `SType` union as **type code 9** (`SEmbeddable`, `SNumericType`; JVM `SType.scala:547`). `parseSType` reads type code 9 only at tree version 3 and above, failing rule 1017 below v3 (see "Type reads").

- **`parseSType` / `serializeSType`:** embeddable type code 9 ↔ `{ tag: 'SUnsignedBigInt' }`, read from tree version 3 (the JVM's `embeddableV6`, selected by `isV3OrLaterErgoTreeVersion`, `TypeSerializer.scala:257-267`), and rule 1017 below it. `serializeSType` emits code 9 via the `embeddablePrimitiveCode` path AND the main `serializeSType` switch (so composite type-codes `Coll[UBI]`, `Option[UBI]`, tuple-containing UBI, and `SFunc`-containing UBI all work through the normal compact-form machinery).

The value codec is **distinct from `SBigInt`** (consensus-critical — different byte representations for the same numeric values):

| | `SBigInt` (existing) | `SUnsignedBigInt` |
|---|---|---|
| Encode | `toByteArray` — signed two's-complement, minimal; high-bit-set positive ⇒ leading `0x00` | `asUnsignedByteArray` — unsigned magnitude, minimal; no sign padding |
| Decode | `new BigInteger(bytes)` — signed | `fromUnsignedByteArray(bytes)` — unsigned magnitude |
| Range | `[-2^255, 2^255−1]` | `[0, 2^256−1]` |
| `0` encodes to | `[0x00]` (1 byte, VLQ len `01 00`) | `[]` (empty, VLQ len `00`) |
| `128` encodes to | `[0x00, 0x80]` (2 bytes) | `[0x80]` (1 byte) |

Length framing: VLQ `putUShort`/`getUShort` (Scorex `putUShort` is plain VLQ, so ergots' existing `writeVlqU`/`readVlqU` is correct). Source: `CoreDataSerializer.scala:39-42, 118-124`.

Confirmed edge cases (each a required test vector):

- **`0` → `[]` (empty; wire `00`).** `sigma.crypto.BigIntegers.asUnsignedByteArray(0)` strips the leading zero unconditionally (`BigIntegers.scala:110-118`). The loop `while (n > 0n) { unshift(n & 0xff); n >>= 8n }` never runs for `0n` → empty array. This is the **opposite of `SBigInt`** where `0 → [0x00]`.
- **No high-bit sign padding.** `128` → `[0x80]` (1 byte). The encoder MUST be a fresh magnitude encoder — NOT a tweak of `encodeBigIntBE` (whose `unshift(0x00)` high-bit pad must NOT carry over).
- **Length-0 on the wire decodes to `0n`** (`fromUnsignedByteArray([]) → 0`; `CoreDataSerializer.scala:118-124` does NOT reject size 0). ergots **must accept** length-0 → `0n`; rejecting is stricter than the JVM = fork. (Contrast `SBigInt`, which rejects length-0.)
- **Decode cap 32 bytes** (`> 32` ⇒ `SValueParseError('unsigned-bigint-too-large')`; `CoreDataSerializer.scala:120`).
- **Non-negative only.** The encoder guards `v < 0n` → throws (unsigned: no negatives); the decoder yields a non-negative bigint by construction.
- **Non-canonical leading-zero inputs** (e.g. `[0x00, 0x05]`) decode to `5n` and re-encode canonically as `[0x05]` — accepted but not byte-identical on a round-trip of that specific input. Do NOT assert byte-identity on non-canonical test vectors.

Helpers (paralleling `encodeBigIntBE`/`decodeBigIntBE`): `encodeUnsignedBigIntBE(v: bigint): Uint8Array` (`v < 0n` ⇒ throw; emit minimal unsigned BE magnitude bytes via `while (n > 0n)` loop, no high-bit pad; `0n` → `[]`); `decodeUnsignedBigIntBE(bytes: Uint8Array): bigint` (fold bytes as unsigned magnitude BE; `[]` → `0n`). Codes: `'unsigned-bigint-too-large'` (parse + defensive serialize), `'unsigned-bigint-negative'` (defensive serialize).

**`SFunc` type code 112 (tree v3+).** `parseSType` reads type code 112 as `SFunc` only at tree version 3 or later (`isV3OrLaterErgoTreeVersion`, `TypeSerializer.scala:211`), failing rule 1018 below v3 (see "Type reads"). `SFunc` data fails rule 1009 at every version where it can be read.

### `STuple` value codec

The data reader at a `STuple` type reads each item by its type and returns a `Coll[Any]` of them (`CoreDataSerializer.scala:139-144`); `Evaluation.toDslTuple` then shapes a two-item collection into the pair value `Tuple2` and keeps a collection at every other arity as the `Coll[Any]` (`core/shared/src/main/scala/sigma/Evaluation.scala:99-102`). In ergots that is: a two-item tuple type reads to `kind: 'Tuple'` (`items: SValue[]` of length 2), and a tuple type of any other arity to `kind: 'Coll'` with `elem` the JVM's `SAny` (`SANY_JVM`) and `cls: { shape: 'array', specialised: false, array: 'Object' }` ([`facts/ergoscript-eval.md`](./ergoscript-eval.md), "Tuples and non-pair tuple values").

`serializeSValue` at a `STuple` type follows `fromDslTuple` (`CoreDataSerializer.scala:71-81`, `Evaluation.fromDslTuple` `core/shared/src/main/scala/sigma/Evaluation.scala:91-96`): a `kind: 'Tuple'` value of two items and a `kind: 'Coll'` value whose `elem` is the JVM's `SAny` are the two shapes `fromDslTuple` matches. A `kind: 'Tuple'` of two items writes at a pair type, each item by the type's item type at that index. A `kind: 'Coll'` of `SAny` writes at a tuple type of any length — the writer asserts `items.length === type.items.length` (`CoreDataSerializer.scala:74`) and emits each item by the type's item type at that index. The writer raises two refusals, keyed on which step fails:

- **`SValueSerializeError('type-value-mismatch')`** — the value is not one `fromDslTuple` matches: a `kind: 'Tuple'` of arity other than two (`Evaluation.scala:91-96` matches two items), a `kind: 'Coll'` whose `elem` is not the JVM's `SAny`, or any non-collection, non-tuple kind. The JVM raises `sys.error("Type ... is not supported by fromDslTuple")` (`Evaluation.scala:96`).
- **`SValueSerializeError('tuple-arity-mismatch')`** — the matched value's length differs from the tuple type's length (`CoreDataSerializer.scala:74`, the JVM's `AssertionError`).

`Global.serialize`'s static-type arm takes the type from the call, not from the value: the JVM's `SAny` refuses at the catch-all (`CoreDataSerializer.scala:89-91`, `CheckSerializableTypeCode` + `SerializerException`), and a tuple type writes through this rule.

At a static `Coll[Byte]` or `Coll[Boolean]`, `serializeSValue` writes the length, then `castSerializedCollArray` requires the backing array class for the specialized payload, even when the collection is empty. A different array class yields `SValueSerializeError('type-value-mismatch')` (`CoreDataSerializer.scala:57-62`, `CollsOverArrays.scala:11-17,299`, sigma-state 6.0.7). Other collection types write items recursively by their static element type (`CoreDataSerializer.scala:63-68`).

### `AvlTreeData` value layout

The wire format mirrors sigma-rust `ergotree-ir/src/mir/avl_tree_data.rs:71-90`:

1. `digest` — **Parse:** ADDigest `scorex_parse` reads exactly 33 bytes (`read_exact(33)`; `ergo-chain-types/src/digest32.rs:149-153`). On-wire: 33 RAW bytes, NO length prefix. The 33rd byte is the tree-height byte. **Serialize:** the JVM `DataSerializer` writes `AvlTreeData.digest` verbatim via `putBytes` with no length requirement (`CAvlTree.scala:31-34` no-require); any runtime digest length is written as-is. An AvlTree SValue produced by `updateDigest` with a non-33-byte digest serializes fine but does NOT round-trip through parse — an intentional JVM asymmetry.
2. `treeFlags` — single `u8` via `put_u8`. Bits 3-7 round-trip identically (no masking). The JVM keeps only bits 0–2 (`AvlTreeFlags(r.getByte())`, `AvlTreeData.scala:21-26, 83`) and writes those back (`serializeFlags`, `:28-34, 74`), so a flags byte with bits 3–7 set re-serializes differently there: a documented residual ([`facts/transaction.md`](./transaction.md) Known residual 3), which reaches a transaction's signing message, and so its id and its output box ids, through an AvlTree value in an output's tree or registers, or in an input's context-extension values.
3. `keyLength` - **parse:** VLQ `u32` matching JVM `r.getUInt().toInt` (`AvlTreeData.scala:84`, wrapping `[2^31, 2^32)` to negative `Int`). **Serialize:** bounded to `[0, 2^31 - 1]` (`putUInt` rejects negative `Int`, `AvlTreeData.scala:77`; Carve-out 6).
4. `valueLengthOpt` - `Option<Box<u32>>`: `Some(v)` = `0x01` tag + VLQ-u32 inner value; `None` = `0x00` tag. Parser accepts any non-zero tag byte as `Some` (Carve-out 2); serializer emits `0x01` and bounds the inner value to `[0, 2^31 - 1]` (`AvlTreeData.scala:78,85`; Carve-out 6).

Serialize codes: `'savltree-tree-flags-out-of-range'`, `'savltree-key-length-out-of-range'` (`keyLength` outside `[0, 2^31 - 1]`), `'savltree-value-length-out-of-range'` (`valueLengthOpt` inner value outside `[0, 2^31 - 1]`). Parser delegates length / VLQ-overflow checks to `ByteReader`.

### `CreateAvlTree` operand layout

**Source: JVM `CreateAvlTreeSerializer.scala:24-37` + `trees.scala:79-91`.** The JVM serializes `CreateAvlTree` (opcode `0xb6`) as FOUR expr operands, all through the expr channel (`w.putValue(...)` ×4 / `r.getValue()` ×4):

```
[flags: Expr]            -- type SByte
[digest: Expr]           -- type SColl(SByte)
[keyLength: Expr]        -- type SInt
[valueLengthOpt: Expr]   -- type SOption(SInt)
```

The 4th operand is an expr whose *type* is Option (`valueLengthOpt: Value[SIntOption]`, `trees.scala:82`) — "no value length" is an Option-typed expr evaluating to None (the compiler emits `Const(SOption[SInt], None)`), NOT an absent operand. No presence tag anywhere in the run.

**sigma-rust divergence:** `ergotree-ir/src/mir/create_avl_tree.rs` encodes the 4th operand as `Option<Box<Expr>>` with a one-byte presence tag. ergots follows the JVM layout:

- MIR `CreateAvlTree.valueLength` is `Expr` (not `Expr | null`) — always present, Option-typed (`mir/types.ts`).
- `wire/mir/create-avl-tree.ts` parse/serialize: four `parseExpr`/`serializeExpr` calls, no tag byte. Blessed-vector tree bytes round-trip byte-identically (pinned in `test/wire/avl.test.ts`).
- Eval-tier: both `CreateAvlTree` and `TreeLookup` reject unconditionally (`'unsupported-eval-node'` — the JVM has no eval override for either); see [`facts/ergoscript-eval.md`](./ergoscript-eval.md). Parse stays — the JVM parses both nodes fine.

### `ValDef` / `FunDef` (opcodes `0xd6` / `0xd7`)

`OP_FUN_DEF` (`0xd7`, 215) is **parsed**. A `FunDef` is a polymorphic `let f[T] = rhs` — a `ValDef` with a non-empty list of type parameters. The JVM treats it as a `ValDef` whose `companion` switches to `FunDef` exactly when `tpeArgs` is non-empty; ergots mirrors this on the same `ValDef` MIR node rather than introducing a new variant:

```ts
interface ValDef {
  tag: 'ValDef'
  id: number
  rhs: Expr
  tpeArgs?: STypeVar[]   // absent or empty ⇒ plain ValDef, non-empty ⇒ FunDef
}
```

The MIR `tag` stays `'ValDef'` for both shapes; the opcode is chosen from `tpeArgs.length` at serialize time (matching the JVM `companion`).

**Wire encoding.** `FunDef` shares the `ValDef` body prefix with a type-arg list inserted before `rhs`:

1. `id` — VLQ-u32 (same as `ValDef`).
2. **`FunDef` only:** `nTpeArgs` — a **raw `u8`** (NOT VLQ; a single byte read directly). The JVM reads it via **signed** `getByte()` then `safeNewArray[STypeVar](nTpeArgs)`, which throws on a negative size, so a count `>= 128` is rejected; ergots mirrors this with `ExprParseError('fun-def-tpe-args-out-of-range')` for `nTpeArgs > 127` (`ValDefSerializer.scala:38`). Then `nTpeArgs` × `SType` via `parseSType` (which already parses `STypeVar` at type code 103). **Each parsed type-arg MUST be an `STypeVar`** — a non-`STypeVar` raises `ExprParseError('fun-def-tpe-arg-not-type-var')`.
3. `rhs` — Expr via the existing `getValue` path.

A plain `ValDef` (opcode `0xd6`) carries no `nTpeArgs`/type-arg list — `id` is followed directly by `rhs`. Both shapes populate the shared scope-wide `valDefTypes` map with `rhs.tpe`, so a downstream `ValUse` resolves identically regardless of `tpeArgs`. **Serialize** chooses the opcode from `tpeArgs.length`: non-empty → `0xd7` (emit `id`, then `nTpeArgs` as a raw `u8` — rejected with `ExprSerializeError('fun-def-tpe-args-out-of-range')` for `length > 127`, mirroring the JVM `w.put(len.toByteExact)` which is Byte-exact (`ValDefSerializer.scala:20`); note this serialize cap is **127**, unlike `Tuple` whose serialize uses `putUByte` and caps at 255 — then each `STypeVar` via `serializeSType`, then `rhs`); empty → `0xd6` (the pre-existing plain-`ValDef` path, byte-identical to before). **Byte-roundtrip is load-bearing** — `serializeExpr(parseExpr(b))` is byte-equal for every `FunDef`-containing body.

`FunDef` itself is parsed/serialized at **every** tree version (the opcode and `STypeVar` type code carry no version gate, matching the JVM). An `SFunc` type code (112) *appearing inside* a `FunDef`'s `rhs` or its type-arg list fails its type read under `treeVersion < 3` (rule 1018, see "Type reads"), as does any type read of the tree.

### `STypeVar` name - length and UTF-8 decode (type code 103)

`STypeVar` encodes as `[103][u8 name length][UTF-8 name bytes]`. Parse reads `getUByte()` (`0..=255`, `TypeSerializer.deserialize:203`) with no extra length bound; serialize rejects `> 255` UTF-8 bytes (`STypeSerializeError('stypevar-name-length')`, matching `putUByte`). Ill-formed bytes can decode to a name that re-encodes past 255 bytes (Carve-out 7).

**Lossy UTF-8 decode.** Mirrors Java `new String(bytes, UTF_8)` via `decodeUtf8Lossy` (`wire/_utf8.ts`, porting `sun.nio.cs.UTF_8.Decoder` malformed-length rules): an ill-formed UTF-16 surrogate (`ed a0 80`) collapses to one U+FFFD rather than WHATWG/Rust's three. `serializeSType` re-encodes from structure (`TextEncoder`). Pinned by SANTA `STypeVar.name_utf8_roundtrip` and `test/wire/utf8-lossy.test.ts`.

### `SString` data — UTF-8 decode

`SString` data is a VLQ `u32` length and that many bytes, which the JVM decodes with `new String(bytes, UTF_8)` (sigma-state v6.0.6 `CoreDataSerializer.scala:104-110`). ergots decodes them with the same `decodeUtf8Lossy` as `STypeVar` names, never `TextDecoder`, which differs from Java in two ways. `TextDecoder` strips a leading byte-order mark, where Java keeps `EF BB BF` as U+FEFF. And it decodes an ill-formed surrogate `ED A0 80` to three U+FFFD, where Java gives one. Either difference changes the decoded value: a String register or context-extension value that the JVM tells apart would compare equal, or re-serialize to different bytes. Serialize re-encodes the string as UTF-8, so a string decoded from ill-formed bytes re-serializes with `EF BF BD` in place of each malformed unit, as the JVM's `getBytes(UTF_8)` does.

### Explicit type arguments (MethodCall / PropertyCall)

**Source: JVM `MethodCallSerializer.scala:47-97`, `PropertyCallSerializer.scala:20-50`, and `values.scala:1342-1357`.** Some methods carry explicit type arguments on the wire after the method body. The shared JVM method catalog supplies the ordered names to both serializers: after writing the method body, the serializer iterates the method's `explicitTypeArgs` and writes `typeSubst(a)`; the parser reads the same count of `SType` values. Trees with no declared names consume and emit no extra type bytes. The parser reads them only after `SMethod.fromIds` has found the pair at the tree's version. All six explicit-argument pairs exist only from v3, so an older-tree lookup fails before any type argument is read.

The parsed call's static type is not a single application of those arguments. A `MethodCall` first applies the explicit substitution to the method signature, then specializes that signature against `obj.tpe` and the argument types (`MethodCallSerializer.scala:77-97`; `SMethod.scala:193-199`). A `PropertyCall` with explicit arguments applies them without receiver specialization, while one without them specializes against `obj.tpe` (`PropertyCallSerializer.scala:36-50`). The resulting `MethodCall.tpe` applies the explicit substitution to the method range again (`values.scala:1355-1357`). The substitution is the JVM's `applySubst` (`core/.../sigma/ast/package.scala:72-81`), including its generic Kiama rewrite for a non-function root. Consequently, the second application can change a type again or throw while rebuilding a nested generic function's `STypeParam`; that throw is a hard parse rejection.

Both `MethodCall` and `PropertyCall` MIR nodes carry an `explicitTypeArgs: Record<string, SType>` field (empty `{}` for nodes with no registered names; byte-roundtrip unchanged):

```ts
interface PropertyCall {
  tag: 'PropertyCall'
  obj: Expr
  typeId: number
  methodId: number
  explicitTypeArgs: Record<string, SType>  // empty ({}) when no registered type-arg names
}
```

`evalPropertyCall` forwards `e.explicitTypeArgs` to `dispatch()`, and `exprTpe` passes them to `resolvePropertyCallType` (and `resolveMethodCallType` for `MethodCall`) — so handlers and type resolution read the wire-parsed explicit type arguments declared by `sig.explicitTypeArgs` (e.g. `SGlobal.some`/`SGlobal.none`, `SBox.getReg`).

Explicit type-argument declarations (`explicitTypeArgNames`, derived from `methodSignature`):

| (typeId:methodId) | Method | opcode | wire type args | source |
|---|---|---|---|---|
| 106:10 | `SGlobal.none` | PropertyCall (0 args) | `['T']` | first PropertyCall consumer of the type-arg tail |
| 106:9 | `SGlobal.some` | MethodCall (1 arg) | `['T']` | |
| 106:3 | `SGlobal.serialize` | MethodCall | none (`[]` / absent) | static type of `args[0]` (`mc.args(0).tpe`, `methods.scala:1982`; value-derived type only where that type holds ergots' own `SAny`); JVM `SerializeMethod` `methods.scala:1957` carries no `T` on the wire |
| 106:4 | `SGlobal.deserializeTo[T]` | MethodCall | `['T']` | like `some` |
| 99:7 | `SBox.getRegV5` | MethodCall | none (`Seq()`) | JVM `commonBoxMethods`, every version, `methods.scala:1329` |
| 99:19 | `SBox.getReg[T]` | MethodCall | `['T']` | JVM `v6Methods` only (`isV3OrLaterErgoTreeVersion`), `getRegMethodV6` `methods.scala:1338-1347` |
| 101:12 | `SContext.getVarFromInput[T]` | MethodCall | `['T']` | JVM `getVarFromInputMethod` `Seq(tT)`, `methods.scala:1755-1765` |
| 7:6 | `SGroupElement.expUnsigned` | MethodCall | none | monomorphic `SFunc([SGroupElement, SUnsignedBigInt], SGroupElement)` |

**`SBox` register-access signatures (99:7 vs 99:19).** The JVM declares two `SBox` register-access methods with different ids and different explicit-type-arg counts: id 7 `getRegV5` (registered at every version, zero explicit type args, `methods.scala:1329-1336`) and id 19 `getReg` (v6 only, one explicit type arg `T`, `methods.scala:1338-1347`). `99:7` parses as a zero-type-arg `MethodCall`, charges `ExtractRegisterAs.costKind` (50) at evaluation, and rejects with `'unsupported-eval-node'` (JVM reflection miss: `CBox` defines no `getRegV5(int)` method, `SigmaDsl.scala:490`, `methods.scala:1329-1330`, `SMethod.scala:92-101`, `CErgoTreeEvaluator.scala:350-351`). `getVarFromInput` (`101:12`) takes one explicit type arg `T`, and `expUnsigned` (`7:6`) takes none.

**Serialize defensive codes:** a name in `explicitTypeArgNames(typeId, methodId)` absent from `e.explicitTypeArgs` throws `ExprSerializeError('property-call-missing-type-arg')` (PropertyCall) or `ExprSerializeError('method-call-missing-type-arg')` (MethodCall). Both are unreachable from a well-parsed tree (the parser always populates every registered name).

### `GroupElement` canonical parse

Every wire ingress that reads a 33-byte GE payload applies **validate + normalize** (establishing the GE canonical-bytes invariant; canonical home `facts/ergoscript-eval.md` Type invariants):

- **0x00-lead** (any bytes 1..32) → NORMALIZE to the canonical 33-zero identity. Mirrors JVM `GroupElementSerializer.parse` (`core/.../GroupElementSerializer.scala:35-42`): any 0x00-lead encoding reads into the identity POINT (payload tail discarded); every JVM egress re-serializes canonically (`:20-33`). Same semantics the lenient `decodePoint` already ships on the eval `DecodePoint` arm.
- **non-0x00-lead** → must curve-decode (secp256k1 SEC1 compressed): bad prefix or x-not-on-curve throws (`'group-element-invalid-point'` at the SValue arm, `'ec-point-invalid'` at SigmaBoolean leaves). The JVM rejects at the same layer — all tree versions, dead branches included.
- **Ingress coverage:** the SValue GE data arm (body + segregated constants, box registers via `parseAdditionalRegisters`, `deserializeTo[GroupElement]`); SigmaBoolean leaf points (ProveDlog.h, ProveDHTuple g/h/u/v — `wire/sigma-boolean.ts`); the `deserializeTo[Header]` hydration leg (minerPk + v1 powOnetimePk — the JVM parses both through `GroupElementSerializer.parse`, AutolykosSolution serializers, `ErgoHeader.scala:157-180`). The eval `DecodePoint` arm is already conformant (decodes, then re-encodes canonically).
- Curve validation reuses the existing `crypto/secp256k1.ts` `decodePoint` adapter (`@noble/curves` — already a dependency of this package; no new dependency).
- Round-trip consequence: Carve-out 3 (§Round-trip invariant). Serialize side is unchanged — canonical values serialize verbatim, and the invariant guarantees canonicality.

### `LastBlockUtxoRootHash` op-form (`0xa6`)

The bare opcode `0xa6` (= `OpCodes.scala:95`, `LastBlockUtxoRootHash = newOpCode(54)` = 112+54) parses to the dedicated payload-less `Expr` variant `LastBlockUtxoRootHash` and serializes back byte-faithful (the opcode byte is the entire encoding). JVM (canonical): registered via `CaseObjectSerialization(LastBlockUtxoRootHash, LastBlockUtxoRootHash)` (`ValueSerializer.scala:87`) — `serialize` writes nothing, `parse` returns the case object. sigma-rust has NO MIR variant and NO dispatch arm for this opcode (it errors on these bytes; the property is reachable there only as PropertyCall on SContext, method id 9) — the JVM accepts the bare op-form, so ergots parses + evaluates it.

Cost differs by wire shape: the op-form charges the op's own `FixedCost(JitCost(15))` (`values.scala:1495`) while the PropertyCall form observably totals 20 (4 dispatcher + 1 Context obj arm + 15 handler) — both blessed against `jvm:sigma-state-6.0.3`. Modules: `wire/mir/last-block-utxo-root-hash.ts` (parse), the `0xa6` arms in `wire/parse.ts` / `wire/serialize.ts`, eval arm `eval/last-block-utxo-root-hash.ts`. This is the 69th `Expr` variant; see [`facts/ergoscript-eval.md`](./ergoscript-eval.md) for eval coverage.

### The six opcodes the JVM parses (`71`, `7f`, `80`, `e7`, `e8`, `e9`)

ergots reads these as the JVM does. They sit above `LastConstantCode` (`0x70`), so `ValueSerializer.deserialize` dispatches each through `getSerializer` (`ValueSerializer.scala:396-411`).

- `7f` **TrueLeaf** and `80` **FalseLeaf** parse with no payload, as the Boolean constants `true` and `false` — the node an inline `01 01` / `01 00` gives (`ValueSerializer.scala:79-80`; `ast/values.scala:771-790`: both are `ConstantNode`s whose `companion` is themselves). The writer emits a constant through the constant path (`ValueSerializer.scala:362-370`), so a tree that holds one is written back in the constant form, and its wire round-trip is not the identity (`00 d1 7f` reads to the same node as `00 d1 01 01` and writes `00 d1 01 01`).
- `e7` **ModQ** reads one value. `e8` **PlusModQ** and `e9` **MinusModQ** read two. No operand check runs: `r.getValue().asBigInt` is an erased cast (`ast/syntax.scala:144`), and none of the three constructors has a `require` (`ModQSerializer.scala`, `ModQArithOpSerializer.scala`, `ValueSerializer.scala:141-147`; `ast/trees.scala:954-970`). The static type of each is BigInt. The writer emits the opcode and then the value or values, in the reader's order.
- `71` **TaggedVariable** reads one byte, the variable's id (the JVM holds it as a signed Byte; ergots keeps it as a byte, 0 to 255), then one type read at the tree's version (`TaggedVariableSerializer.scala`; `ast/values.scala:455-460`). The static type is that type. The writer emits the opcode, the id byte and the type. A varId outside [0, 255] in a hand-built MIR node raises `ExprSerializeError('tagged-variable-id-out-of-range')` at the write.

None of the three new node kinds is evaluated: their arms reject with `EvalError('unsupported-eval-node')` ([`facts/ergoscript-eval.md`](./ergoscript-eval.md), "Nodes the JVM does not evaluate"). An evaluated tree that reaches one rejects; a tree that holds one in a branch the evaluator does not take stays valid.

### `SBox` candidate-size window (4096 bytes)

**Source: JVM `ErgoBoxCandidate.scala:144,191-235`, `ErgoBox.scala:214-225`, `SigmaConstants.scala:24`, `CoreByteReader.scala:25-27,36-108,133-137`, `ValidationRules.scala:169-189`.**

The JVM box data layer enforces no token-count cap beyond the raw `u8` ceiling (255). Instead, it enforces a **4096-byte lazy candidate-size window**: `r.positionLimit = r.position + ErgoBox.MaxBoxSize` (4096) at candidate start (`value` through `registers`; `txId`/`index` sit outside), restored inline after the registers loop. Crossing throws `CheckPositionLimit` (rule 1014, `ReaderError('position-limit-exceeded')`).

**Lazy window semantics:** `position > positionLimit` is checked once before each logical primitive read (`readU8`, `readBytes`, `readVlqBigInt`):
1. A read starting at or before the limit may end past it (straddling is accepted).
2. A candidate's final read can overrun past 4096 bytes if it started within the limit; a subsequent read beginning past the limit fails.
3. Exact-at-limit start passes (strict `>`).
4. Nested windows assign `positionLimit` directly without clamping, restoring the outer limit afterward (`facts/scorex.md`).

For minimal candidates, 123 tokens (4071 B) fit and pass while 124 tokens (4104 B) reject via rule 1014. Inside a tree (Box constant), `'position-limit-exceeded'` is in the degrade set (degrades sized trees; wraps as `'soft-fork-without-size-bit'` on unsized trees). On serialize, `'sbox-tokens-out-of-range'` enforces the `u8` ceiling (`> 255`, `putUByte`); the 4096-byte window is parse-only. Conformance: SANTA `Box.token_window_const` and `Global.deserializeTo_Box_token_window`.

## Known wire differences from JVM

- **Constant-store leak on degrade.** The JVM installs segregated constants onto the reader's constant store and restores the previous store only on success (`ErgoTreeSerializer.scala:156-158,177`); ergots holds no reader-wide constant store.
- **`parseTree` envelope caps.** `parseTree` (and P2S address decoding) enforces a 1 MiB `'oversized'` cap and, with `allowTrailingBytes: false`, rejects trailing bytes beyond a sized tree's declared span. The JVM lenient reader has no 1 MiB cap and ignores trailing bytes (`allowTrailingBytes: true` matches trailing-byte leniency). Box trees are already bounded by their 4096-byte windows.
- **Block-context trailing peek.** On a single-transaction parse, a value read starting past the window at EOF hits the unchecked peek (`'truncated'`) whereas inside `parseBlockTransactions` the next transaction's first byte is visible and triggers rule 1014 degrade. Both match JVM behavior in their respective entry points (`Transaction.tree_read_window`, `BlockTransactions`).
- **Per-reader `ValDef` store.** The JVM keeps one `ValDef` type store per reader (`SigmaByteReader.scala:32`), shared across outputs of a single transaction; ergots shares a `valDefTypes` map across `parseTransaction` inputs and outputs (`packages/transaction/src/wire/transaction.ts`) while standalone `parseTree` starts a fresh map per tree.
- **Pre-v3 builder `Upcast` byte re-encoding.** Below v3, JVM `DeserializationSigmaBuilder` inserts `Upcast` nodes for mixed-width numeric comparisons/arithmetic and `Byte`/`Short` `ByIndex` indices (`SigmaBuilder.scala:674-712`, `ByIndexSerializer.scala:29-33`), and its serializer drops `Upcast` of constants (`ValueSerializer.scala:157-169,362-373`). ergots models the resulting types, rebuild checks, and evaluation costs via side-table records (`recordRelationUpcast`, `recordArithUpcast`, `recordIndexUpcast`), while writing pre-v3 trees back without re-synthesizing inserted `Upcast` bytes.
- **AvlTree flags byte.** `AvlTreeData.treeFlags` keeps bits 3-7 unmasked on write, whereas JVM masks to bits 0-2 (`facts/transaction.md`).

## Error taxonomy (wire-layer error classes)

Every wire-layer error class carries a `code: string` for programmatic dispatch and a human-readable `.message`.

**Root-exported for `instanceof` classification:** `ErgoTreeParseError`, `ErgoTreeSerializeError`, `ExprParseError`, `ExprSerializeError`, `STypeParseError`, `STypeSerializeError`, `SValueParseError`, `SValueSerializeError`, `SigmaBooleanParseError`, `SigmaBooleanSerializeError`, `ExprTpeError`, and `AddressDecodeError` are all exported from `@ergots/ergoscript`. Failures surface unwrapped from the innermost rejecting layer, except two `ErgoTreeParseError` wrappers carrying `cause`: `'soft-fork-without-size-bit'` (soft-forkable failure on an unsized tree) and `'nested-tree-truncated'` (nested Box-constant tree running out of input in constants/body or degrading past EOF). Scorex's `ReaderError` is imported from `@ergots/scorex`.

```ts
class ErgoTreeParseError      extends Error { code: string; cause?: unknown }   // cause: the standard Error.cause
class ErgoTreeSerializeError  extends Error { code: string }
class ExprParseError          extends Error { code: string }
class ExprSerializeError      extends Error { code: string }
class STypeParseError         extends Error { code: string }
class STypeSerializeError     extends Error { code: string }
class SValueParseError        extends Error { code: string }
class SValueSerializeError    extends Error { code: string }
class SigmaBooleanParseError  extends Error { code: string }
class SigmaBooleanSerializeError extends Error { code: string }
class ExprTpeError            extends Error { code: string }
class ReaderError             extends Error { code: string }
class AddressDecodeError      extends Error { code: string }
```

Per-class code enumeration (every code below is emitted by current source):

- **`ErgoTreeParseError`** (optional `cause`): `'empty'`, `'oversized'`, `'tree-version-above-activated'` (reader's `activatedVersion >= 2` and tree version above it; hard, outside degrade set), `'body-size-overflow'` (degrade span negative or past EOF in non-nested tree), `'too-many-constants'` (> 100,000 segregated constants), `'trailing-bytes'` (with `allowTrailingBytes: false`, bytes after unsized tree or past sized tree's declared span; `boxTreeOf` rejects any), `'subst-length-mismatch'`, `'subst-type-mismatch'` (from `substituteConstantsBytes`), `'header-version-requires-size'` (rule 1012: version > 0 without size bit; hard at top level, soft when nested), `'root-not-sigma-prop'` (rule 1001 with `checkType`; always degrades sized trees or wraps as `'soft-fork-without-size-bit'`), `'soft-fork-without-size-bit'` (wrapper for soft-forkable error on unsized tree), `'nested-tree-truncated'` (nested tree run-out marker), `'box-context-required'` (`boxTreeOf` miss encountering `'nested-tree-truncated'`).
- **`ErgoTreeSerializeError`**: `'header-inconsistent'` (bits 0-4 of `rawHeader` disagree with derived fields), `'constants-arity-mismatch'`, `'constants-without-segregation'` (`constants.length > 0` without segregation bit), `'header-version-requires-size'` (rule 1012: version > 0 without size bit), `'oversized'` (> `MAX_TREE_SIZE`), `'too-many-constants'` (> 100,000 constants).
- **`ExprParseError`**: `'opcode-reserved'` (16 reserved opcodes failing rule 1002 `CheckValidOpCode`: `UnitConstant`, `Select1..Select5`, `SomeValue`, `NoneValue`, `CollShiftLeft/Right/RightZeroed`, `CollRotateLeft/Right`, `FlatMap`, `TrivialPropFalse`, `TrivialPropTrue`), `'unknown-opcode'` (opcode with no serializer), count/field codes (`'apply-too-many-args'`, `'block-too-many-items'`, `'method-call-too-many-args'`, `'func-value-too-many-args'`, `'sigma-and-too-many-items'`, `'sigma-or-too-many-items'` for counts > 100,000; `'collection-size-out-of-range'` for > `0xFFFF`; `'deserialize-register-id-out-of-range'`; `'fun-def-tpe-arg-not-type-var'`; `'fun-def-tpe-args-out-of-range'` for > 127; `'invalid-binop-opcode'`; `'invalid-constant-placeholder-id'`; `'tuple-arity-out-of-range'` for >= 128; `'val-def-id-out-of-range'` for > `Int.MaxValue`; `'val-use-unknown-id'`), hard node-construction codes (`'numeric-cast-target-not-numeric'`, `'numeric-cast-input-not-numeric'`, `'negation-input-not-numeric'`, `'bit-inversion-input-not-numeric'`, `'bit-op-operand-not-numeric'`, `'relation-operand-not-numeric'`, `'relation-operand-type-mismatch'`, `'collection-item-type-mismatch'`, `'block-value-item-not-val-def'`, `'method-call-empty-args'`, `'by-index-index-not-int'`, `'extract-register-as-id-out-of-range'`), and soft method-lookup codes (`'method-type-no-methods'` rule 1010, `'method-unknown'` rule 1016).
- **`ExprSerializeError`**: `'not-supported'` (`ZkProofBlock`), `'func-value-arg-id-out-of-range'` and `'val-use-id-out-of-range'` (outside `[0, 2^31)`), `'collection-item-not-boolean-constant'` (hand-built `SBoolean` constant collection holding a non-Boolean constant), `'unknown-variant'`, `'property-call-missing-type-arg'`, `'method-call-missing-type-arg'`, `'get-var-id-out-of-range'`, `'deserialize-context-id-out-of-range'`, `'deserialize-register-id-out-of-range'`, `'extract-register-as-id-out-of-range'`, `'tagged-variable-id-out-of-range'`, `'method-call-id-out-of-range'`, `'property-call-id-out-of-range'`, `'select-field-index-out-of-range'` (outside `[1, 255]`), `'unknown-binop-kind'`, `'collection-size-out-of-range'` (> `0xFFFF`), `'tuple-arity-out-of-range'` (> 255), `'fun-def-tpe-args-out-of-range'` (> 127), `'val-def-id-out-of-range'` (outside `[0, Int.MaxValue]`).
- **`STypeParseError`**: `'type-code-primitive-unknown'` (rule 1017, soft), `'type-code-unknown'` (rule 1018, soft), `'type-prefix-invalid'` (code 0, hard), `'invalid-sfunc-tpe-params'` (hard), `'type-depth-exceeded'` (nested type recursion depth limit, hard).
- **`STypeSerializeError`**: `'tuple-too-short'`, `'tuple-too-long'`, `'stypevar-name-length'`, `'sfunc-tdom-too-long'`, `'sfunc-tpe-params-too-long'`, `'sfunc-tree-version-too-low'` (from `serializeBoxAtTreeVersion` when `isTypeWrittenAt` refuses `SFunc` below v3), `'unreachable'`.
- **`SValueParseError`**: `'bigint-too-large'`, `'bigint-empty'`, `'string-too-long'` (> `Int.MaxValue`), `'coll-length-out-of-range'`, `'group-element-invalid-point'`, `'not-implemented-phase-2a'` (non-data types at or below `LastDataType`: `SPreHeader`, `SContext`, `SGlobal`, `SAny`, `STypeVar`; hard), `'data-type-not-serializable'` (`SFunc` data, rule 1009, soft), `'coll-elem-type-no-rtype'` (hard), `'sheader-tree-version-too-low'` (hard), `'soption-tree-version-too-low'` (rule 1009, soft), `'unreachable'`, `'sbox-registers-out-of-range'` (7th register), `'sbox-register-tuple-arity'` (>= 128), `'sbox-register-unsupported-expr'` (parsed register expression outside `EvaluatedValue`, `ErgoBoxCandidate.scala:231`, classified as `isJvmClassCast`), `'sbox-creation-height-out-of-range'` (> `Int.MaxValue`), `'sbox-index-out-of-range'` (> `0xFFFF`), `'unsigned-bigint-too-large'` (> 32 bytes), `'register-v6-type'` (rule 1019, soft, unconditional across tree versions).
- **`SValueSerializeError`**: `'bigint-too-large'`, `'numeric-out-of-range'`, `'group-element-length'`, `'coll-length-out-of-range'`, `'coll-item-kind-mismatch'`, `'zero-width-collection'`, `'tuple-arity-mismatch'`, `'type-value-mismatch'`, `'kind-mismatch'`, `'not-implemented-phase-2a'`, `'sheader-tree-version-too-low'`, `'soption-tree-version-too-low'`, `'unsigned-bigint-tree-version-too-low'`, `'unreachable'`, `'token-id-length'`, `'txid-length'`, `'sbox-registers-not-dense'`, `'sbox-index-out-of-range'` (outside `[0, 0x7FFF]`), `'sbox-creation-height-out-of-range'` (> `Int.MaxValue`), `'sbox-tokens-out-of-range'` (> 255), `'savltree-tree-flags-out-of-range'`, `'savltree-key-length-out-of-range'`, `'savltree-value-length-out-of-range'`, `'unsigned-bigint-too-large'`, `'unsigned-bigint-negative'`.
- **`SigmaBooleanParseError`**: `'arity-out-of-range'`, `'unknown-opcode'`, `'cthreshold-k-out-of-range'`, `'ec-point-invalid'`.
- **`SigmaBooleanSerializeError`**: `'ec-point-length'`, `'arity-out-of-range'`, `'cthreshold-k-out-of-range'`, `'unreachable'`.
- **`ExprTpeError`**: `'bin-op-kind-unhandled'`, `'by-index-input-not-scoll'`, `'map-mapper-not-sfunc'`, `'option-get-input-not-soption'`, `'option-get-or-else-input-not-soption'`, `'select-field-input-not-stuple'`, `'select-field-out-of-range'`, `'filter-input-not-scoll'`, `'slice-input-not-scoll'`, `'append-input-not-scoll'`, `'type-subst-invalid-tpe-param'`, `'tpe-not-implemented'`, `'by-index-input-class-cast'`, `'option-get-input-class-cast'`, `'select-field-input-class-cast'`, `'map-mapper-class-cast'`, `'option-get-or-else-input-class-cast'`, `'filter-input-class-cast'`, `'slice-input-class-cast'`, `'append-input-class-cast'`. Never in the degrade set.
- **`ReaderError`** (`@ergots/scorex`, [`facts/scorex.md`](./scorex.md)): `'truncated'`, `'vlq-overflow'`, `'slice-out-of-bounds'`, `'array-too-large'`, `'max-tree-depth-exceeded'`, `'position-limit-exceeded'`, `'value-out-of-range'`, `'position-out-of-range'`.
- **`AddressDecodeError`**: `'bad-base58'`, `'too-short'`, `'too-long'`, `'checksum-mismatch'`, `'invalid-p2pk-length'`, `'p2sh-unsupported'`, `'unknown-type'`, `'unknown-network'`.

No other wire-layer error classes are emitted by this package. Internal panics (such as inside `@noble/hashes`) bubble up as plain `Error`. For runtime/eval errors see [`facts/ergoscript-eval.md`](./ergoscript-eval.md); for verifier errors see [`facts/ergoscript-sigma.md`](./ergoscript-sigma.md).

## Coverage

All 72 MIR variants parse and serialize byte-identically against the corpus (255 passing fixtures + 1 mainnet stub + 6 `known_unstable` where sigma-rust itself does not round-trip) and 12,885 mainnet box trees. The parse-mutation suite exercises 6,221 single-byte mutations with 100% wire error class coverage and 0 untyped throws.

## Cross-references

- [`facts/ergoscript.md`](./ergoscript.md) - meta and cross-cutting guarantees
- [`facts/ergoscript-eval.md`](./ergoscript-eval.md) - evaluator surface (`SValue` / `SType` / `Expr` canonical definitions)
- [`facts/ergoscript-sigma.md`](./ergoscript-sigma.md) - sigma-protocol verifier (`SigmaBoolean`, `verifySignature`, `VerifyError`)
- [`facts/scorex.md`](./scorex.md) - codec layer (`ByteReader`, `ByteWriter`, `ReaderError`, VLQ)
- [sigma-rust](https://github.com/ergoplatform/sigma-rust) (branch `integration/ergots`) - wire reference
- [sigma-state `LangSpec.md`](https://github.com/ScorexFoundation/sigmastate-interpreter/blob/develop/docs/LangSpec.md) - canonical language specification
