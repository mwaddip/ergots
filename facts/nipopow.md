# `@ergots/nipopow` interface contract

This package implements binary NiPoPoW proof parsing, serialization, verification, comparison and construction. It also exposes a P2P message-body codec. The code targets browsers with native ESM and Node.js 20 or later. Byte fields use `Uint8Array`. Header types come from [`@ergots/scorex`](./scorex.md).

The references below are pinned to Ergo node v6.0.8 (`c1a69f65df2228ce26b7d1c2360b472ef79fc55c`) and sigma-state v6.0.7 (`baa6103112a9d600d061497245fc04aeb2191aba`). The [API reference](../packages/nipopow/API.md) lists the public signatures and error codes.

## Primary entry point

### `parseProof(bytes)`

- Accepts 1 to 2,000,000 bytes. Counts and lengths use unsigned VLQ. The parser bounds the prefix and suffix tail to 20,000 elements each and reads nested headers and Merkle proofs within their declared lengths. Each PoPowHeader carries 1 to 256 interlinks of 32 bytes each.
- Both `m` and `k` are positive integers and their sum fits a signed 32-bit integer. The parser checks those fields before reading the prefix count. An empty prefix is valid at parse time. The suffix tail has an explicit wire count.
- The trailing `continuous` byte is required. Values 0 and 1 map to `false` and `true`. Other byte values raise `ProofParseError('invalid-continuous-byte')`. See `NipopowProof.scala:197-234` for the node layout.
- Each header reads a 33-byte miner key (`pk`), and each version 1 header then reads a 33-byte one-time key (`w`). A zero lead byte maps to infinity, represented as 33 zero bytes. A finite point requires tag 2 or 3, `x < 2**256 - 2**32 - 977`, and an `x**3 + 7` with a square root in that field. The tag selects the parity of that root. Headers are parsed and serialized with `@ergots/scorex`'s `{ format: 'node' }`: version 1 `powDistance` has no parse-time `2**255` bound (`AutolykosSolution.scala:82-83`) and `0n` serializes canonically as `[0x01, 0x00]` (matching Ergo node v6.0.8's `bcprov-jdk15to18 1.85.1` `BigIntegers.asUnsignedByteArray(ZERO)`). The node hashes the serialized header object to obtain its ID, establishing the postcondition `header.id = blake2b256(serializeHeader(header, { format: 'node' }))` for every parsed header (canonicalizing non-canonical infinity payloads, over-long VLQs, v2..v4 non-zero new-fields size bytes, and non-minimal or zero-length v1 `d` encodings). See `NipopowProof.scala:218-234`, `PoPowHeader.scala:159-166`, `HeaderSerializer.scala:26,29,35-38,61-71,77-80`, `AutolykosSolution.scala:7,69,74-84,102-105`, `mining.scala:48-50`, `Header.scala:62`, `BytesSerializable.scala:12`, and sigma-state's `GroupElementSerializer.scala:20-41` and `CryptoContextJvm.scala:29-30`.
- A complete malformed point raises `ProofParseError('invalid-header-point')` before the next field is read. An incomplete point raises `'truncated'`. Further parse errors identify length limits, invalid VLQs, out-of-range values, empty interlinks, invalid Merkle indices or sides, and trailing bytes. See the [parse error table](../packages/nipopow/API.md#proofparseerror-codes).

### `parseNodeHeader(bytes)` and `parseNodeHeaderFromReader(reader)`

`parseNodeHeader(bytes)` parses one standalone Ergo node header using the same node header reader as `parseProof`: `format: 'node'` (no v1 `powDistance` parse bound, canonical `01 00` zero encoding), curve-point decoding/normalization, canonical node ID derivation (`deriveHeaderId(h, { format: 'node' })`), and strict rejection of undeclared trailing bytes. `parseNodeHeaderFromReader(reader)` performs the same node header read from a caller-owned `ByteReader` without requiring exhaustion, leaving any remaining bytes unread (matching `ErgoSerializer.parseBytes`, `ErgoSerializer.scala:27-30`). Both raise `ProofParseError` on malformed input.

### `serializeProof(proof)`

Serializes a parsed proof or an object satisfying the wire invariants. Accepted canonical proof bytes round-trip exactly. Serialization writes a zero-filled point for a parsed infinity and ends with `proof.continuous ? 1 : 0`. Input limits belong to `parseProof`. See `NipopowProof.scala:197-215` and `GroupElementSerializer.scala:20-32`.

### `verifyProof(bytes, opts?)` and `verifyParsedProof(proof, opts?)`

`verifyProof` parses the bytes, wraps any `ProofParseError` as `ProofVerificationError('parse-failed')` with the original error in `cause`, and calls `verifyParsedProof`. For an object assembled by a caller, supply the wire invariants yourself, including decoded header points and non-empty interlinks.

`verifyParsedProof` resolves difficulty options first and throws `RangeError` for an invalid override. It then checks `m`, `k` and their sum, followed by connections, interlink Merkle proofs, increasing heights and optional PoW, and finally continuous-mode difficulty-header membership.

- Each header after the first in the prefix plus suffix head connects to one of the preceding `useLastEpochs + 3` entries by a parent ID or interlink. Each suffix-tail header names its immediate predecessor as parent. The default lookback is 11 entries. See `NipopowProof.scala:124-153`.
- Interlink Merkle proofs validate against the root computed from the packed interlinks alone. That root coincides with `header.extensionRoot` when the extension contains only interlinks. An empty interlink vector with an empty multiproof is accepted by the parsed-object check.
- `checkPoW` defaults to `true`. Version 1 headers below `v2ActivationHeight` (default 417792) receive structural checks. At or above that height, version 1 raises `'v1-header-after-v2-activation'`. Other versions proceed through the Autolykos v2 check. With `checkPoW: false`, the caller supplies PoW assurance and the verifier skips the activation-height gate.
- On success, `headers` is the flattened proof in increasing height order, `totalHeaders` is its length, `suffixTipHeight` is the last height, and `continuous` echoes the proof flag.

The PoW check uses each header's declared `nBits`. For consensus validation, apply the network difficulty and activation rules and establish a trusted anchor. A chain-wide extension commitment requires checking the extension against `header.extensionRoot`.

### `compareProofs(a, b, opts?)`

Resolves difficulty options first, then parses both proofs. Invalid options throw `RangeError`. Malformed inputs throw `ProofParseError`. The ranking checks proof validity through connections, heights, interlink proofs and continuous-mode header membership, and applies the KMZ17 §4.3 best-argument comparison to valid proofs. A valid proof beats an invalid proof. Equivalent proofs and pairs of invalid proofs return `false` in both directions. PoW verification is a caller step (see Differences from the node below). See `NipopowProof.scala:52-81`.

### Difficulty functions

- `nextRecalculationHeight(height, epochLength)` returns the next epoch boundary plus one. At an epoch boundary it returns `height + 1`.
- `previousHeightsRequiredForRecalculation(height, epochLength, useLastEpochs)` starts with `height - 1`. When it is an epoch boundary and `epochLength > 1`, the function returns the ascending, nonnegative values `height - 1 - i * epochLength` for `i = useLastEpochs .. 0`. With `epochLength === 1` and `height > epochLength * useLastEpochs`, the same sequence is returned without the nonnegative filter. The remaining cases return `[height - 1]`.
- `heightsForNextRecalculation(height, epochLength, useLastEpochs)` composes those two functions. See `DifficultyAdjustment.scala:27-55`.
- `hasValidDifficultyHeaders(proof, epochLength, useLastEpochs)` returns `true` for a non-continuous proof. For a continuous proof, for every selected height strictly between 0 and the suffix-head height, it uses an advancing cursor to find that height in the flattened chain. Supply headers in strictly increasing order. See `NipopowProof.scala:83-110`.

The verifier, comparison and provers resolve missing overrides to 128 and 8. Both settings must be integers with `epochLength >= 1`, `useLastEpochs >= 2` and product at most `2 ** 31`. This is the TypeScript configuration bound. The JVM constructor uses strict integer division against `Int.MaxValue`. Consensus difficulty-value arithmetic is a caller responsibility.

## Envelope subpath

- Code 90 reads and writes a request whose positive integer `m` and `k` sum to at most 1000. Both use ZigZag VLQ. `headerId: Uint8Array | null` holds a 32-byte anchor or `null` for the tip. `futurePad?: Uint8Array` preserves the declared padding. The parser caps the body at 1000 bytes.
- Code 91 reads a body of at most 2,000,000 bytes and returns the inner proof bytes. The declared proof length must be positive and below 2,000,000. The parser consumes declared padding. The serializer writes zero padding.
- Both parsers bound the padding length to an unsigned 16-bit value and reject undeclared trailing bytes. The serializers produce canonical VLQ lengths.

## Prover subpath

Both provers require positive integer `m` and `k` with `m + k <= 2_147_483_647` (Ergo v6.0.8, `PoPowParams.scala:20-28`). They check these bounds before inspecting the chain or contacting the reader, and check the available chain length or height before selecting headers. They resolve difficulty overrides even when `continuous` is false or omitted. Construction assumes valid headers and interlinks.

### `prove(chain, params)`

Supply a contiguous, trusted chain beginning at genesis and containing at least `m + k` headers. The final `k` headers form the suffix. The prefix scans superchain levels in the preceding segment, deduplicates by ID and sorts by height. In continuous mode, it also selects available difficulty-recalculation headers below the suffix head, deduplicates by ID and re-sorts. See `NipopowAlgos.scala:133-162` for the level scan and `NipopowProverWithDbAlgs.scala:90-112` for difficulty-header selection.

### `proveWithReader(reader, params, headerId?)`

Reads the tip suffix via `lastHeaders(k)` or uses the supplied `headerId` for the suffix head and reads up to `k - 1` successors with `bestHeadersAfter`. The prefix starts at genesis and follows interlinks backward from the suffix head. The reader supplies the genesis PoPowHeader with interlinks `[genesisId]`. Missing required headers raise `'missing-popow-header'`.

For continuous proofs, the prover requests each selected difficulty height below the suffix head via `popowHeaderAtHeight`. It skips missing difficulty headers, which can produce a proof that fails verification with `'missing-difficulty-headers'`. It deduplicates the prefix by height, retaining entries selected for difficulty before merging those selected by the interlink walk. The in-memory scan can add level-0 blocks that the backward interlink walk cannot reach. At levels where genesis is still the anchor, the in-memory scan also counts genesis toward the narrowing threshold. See `NipopowProverWithDbAlgs.scala:25-112` and `PopowProcessor.scala:109-111` for the reader-based algorithm used by the node's proof endpoint.

### Building blocks

- `INTERLINK_VECTOR_PREFIX = 0x01` identifies interlink-vector extension keys (`Extension.scala:66`).
- `updateInterlinks(prevHeader, prevInterlinks)` returns `[prevHeader.id]` for genesis. Non-genesis requires a nonempty vector. It preserves the vector contents for level 0 or below, and for level `L > 0` it keeps genesis, drops up to `L` entries from the end of the tail, and appends `L` copies of the previous header ID.
- `packInterlinks(interlinks)` emits keys `[INTERLINK_VECTOR_PREFIX, pos]` and values `[count, ...id]`. At each position it counts occurrences of the selected ID throughout the input and advances by that count. For canonical vectors each ID occupies one contiguous run. IDs are 32 bytes and both key positions and counts must fit one byte. See `NipopowAlgos.scala:174-188`.
- `unpackInterlinks(fields)` expands interlink fields in order into their stored ID and repetition count. A selected value whose length differs from 33 bytes raises `'malformed-interlinks'`. See `NipopowAlgos.scala:193-211`.
- `proofForInterlinkVector(fields)` proves all selected leaves of the interlinks-only tree, in field order. With zero selected leaves it returns `{ indices: [], proofs: [] }`. See `NipopowAlgos.scala:217-225`.
- `makePopowHeader(header, interlinks)` packs the interlinks, builds their proof and returns all three fields.
- `maxLevelOf(header)` returns `Number.MAX_SAFE_INTEGER` for genesis. Otherwise it converts `Math.log(requiredTarget) / Math.log(2) - Math.log(hit) / Math.log(2)` with JVM `Double.toInt` semantics, including saturation, truncation toward zero and NaN mapping to 0. A zero decoded difficulty throws `PowZeroTargetError`. See `NipopowAlgos.scala:68-76,169`.
- `MerkleTree` and `buildExtensionTree(fields)` use a binary tree padded to a power of two with a minimum of two slots. An empty tree root is 32 zero bytes. `proofByIndices` expects integer leaf positions and returns null for empty, duplicate or out-of-range index lists. Padding siblings carry `hash: null`. A stored index hash always occupies 32 bytes on the binary wire.

## Differences from the node

Where this package intentionally diverges from Ergo node v6.0.8:

- **Continuous byte values `2..255`:** `parseProof` rejects bytes other than `0` and `1` with `ProofParseError('invalid-continuous-byte')`; the node's `getByte() == 1` maps `2..255` to `false` (`NipopowProof.scala:233`).
- **Trailing bytes:** `parseProof`, `parseNodeHeader`, and the envelope parsers reject undeclared trailing bytes; the node's `ErgoSerializer.parseBytes` ignores trailing bytes (`ErgoSerializer.scala:27-30`). Callers that need the node's non-exhausting stream read use `parseNodeHeaderFromReader(reader)`.
- **Empty interlinks:** `parseProof` rejects a `PoPowHeader` with an empty interlink vector; the node accepts an empty interlink vector at parse time (`PoPowHeader.scala:162-163`).
- **Parse-time `m`, `k`, and `m + k` validation:** `parseProof` rejects `m < 1`, `k < 1`, or `m + k > 2_147_483_647` at parse time (`ProofParseError`); the node parses any signed 32-bit `Int` (`NipopowProof.scala:219-220`) and defers validation to `isValid` (`NipopowProof.scala:75`, `PoPowParams.scala:23-24`). Consequently `compareProofs` throws `ProofParseError` on out-of-range `m`/`k` inputs where the node returns `this.isValid`.
- **Autolykos v1 PoW and activation-height gate:** with `checkPoW: true`, `verifyParsedProof` rejects version 1 headers at or above `v2ActivationHeight` (`'v1-header-after-v2-activation'`) and performs only structural checks below it without verifying Autolykos v1 PoW; the node dispatches on `header.version == 1` with no height gate and verifies v1 PoW (`AutolykosPowScheme.scala:104-111`, `NipopowProof.scala:80,163`).
- **`compareProofs` omits `hasValidPow`:** `compareProofs` checks connections, heights, interlink proofs and continuous-mode difficulty headers, leaving PoW verification to the caller; the node's `isValid` includes `this.hasValidPow` (`NipopowProof.scala:80`).
- **Continuous-mode `prove`:** `prove` injects difficulty-recalculation headers when `continuous: true`, matching `proveWithReader`; the node's in-memory `NipopowAlgos.prove` stamps `params.continuous` without injecting difficulty headers (`NipopowAlgos.scala:161`).
- **TypeScript-only size caps:** the bounds of 20,000 elements per section, 256 interlinks per `PoPowHeader`, 10,000 bytes per `PoPowHeader` header, 1,000,000 bytes per interlink Merkle proof, and 2,000,000 bytes per proof are package-local DoS guards not enforced by the node's serializers.

## Types and errors

A `NipopowProof` has `m`, `k`, `prefix: PoPowHeader[]`, `suffixHead: PoPowHeader`, `suffixTail: Header[]` and `continuous: boolean`. A `PoPowHeader` has `header`, `interlinks` and `interlinksProof`. The genesis ID is the first interlink of a valid vector. Structural verification establishes the ordering and connection invariants independently of parsing.

The primary entry point exports `ProofParseError` and `ProofVerificationError`. The envelope exports `EnvelopeParseError`, and the prover exports `ProofBuildError`. All four extend `Error` and carry a string `code`. See the [error tables](../packages/nipopow/API.md#error-classes).

## Validation evidence

The package fixtures cover canonical binary round-trips, mainnet interlinks and PoW, a JVM difficulty-height truth table, and continuous proof membership checks. SANTA `889e518` contributes two JVM-generated chains for interlink updates and non-continuous proof construction. The capture tool records JVM JSON index digests verbatim and writes the binary zero sentinel for empty sibling digests (`PoPowHeader.scala:81-118`). The package's public proof codec consumes binary proofs.

The 2026-08-19 capture against an Ergo v6.0.4 mainnet node at height 1,854,246 records exact continuous-proof bytes for `(m, k) = (6, 6)` and `(2, 10)`, with PoW verification passing on both responses. The comparison tool is `tools/nipopow-capture/live-walk.mjs --expect-full-identity`.
