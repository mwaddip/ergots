# `@ergots/nipopow` API

| Import path | Purpose |
| --- | --- |
| `@ergots/nipopow` | Parse, serialize, verify and compare proofs. Select difficulty-recalculation heights. |
| `@ergots/nipopow/envelope` | Read and write the bodies of P2P messages 90 and 91. |
| `@ergots/nipopow/prover` | Build proofs, interlink vectors and extension Merkle trees. |

All entry points use ESM and run in evergreen browsers and Node.js 20 or later. See the [interface contract](../../facts/nipopow.md) for wire invariants and JVM source references.

## Primary entry point

```ts
function parseProof(bytes: Uint8Array): NipopowProof;
function serializeProof(proof: NipopowProof): Uint8Array;
function parseNodeHeader(bytes: Uint8Array): Header;
function parseNodeHeaderFromReader(reader: ByteReader): Header;
function verifyProof(bytes: Uint8Array, opts?: VerifyOptions): VerificationResult;
function verifyParsedProof(proof: NipopowProof, opts?: VerifyOptions): VerificationResult;
function compareProofs(a: Uint8Array, b: Uint8Array, opts?: DifficultyParams): boolean;

const V2_ACTIVATION_HEIGHT_MAINNET = 417792;
```

### `parseProof(bytes)`

Accepts 1 to 2,000,000 bytes. Decodes the miner key in every header and the one-time key in version 1 headers. The 33-byte field can begin with zero for infinity or with 2 or 3 for a finite compressed secp256k1 point. The parser normalizes infinity to 33 zero bytes, uses `@ergots/scorex`'s node header wire format (unbounded version 1 `powDistance`, canonical `[0x01, 0x00]` for `0n`), and derives the header ID from the node-serialized header. A malformed field raises `ProofParseError`.

### `parseNodeHeader(bytes)` and `parseNodeHeaderFromReader(reader)`

`parseNodeHeader(bytes)` parses one standalone Ergo node header using the same node header reader as `parseProof`: curve-point decoding/normalization, node wire format (`format: 'node'`), canonical node ID derivation, and strict rejection of undeclared trailing bytes. `parseNodeHeaderFromReader(reader)` reads one node header from a `ByteReader` without requiring exhaustion (matching `ErgoSerializer.parseBytes`). Both raise `ProofParseError` on malformed input.

### `serializeProof(proof)`

Serializes a parsed proof or an object satisfying the wire invariants. Accepted canonical proof bytes round-trip exactly. Serialization of a parsed proof emits the canonical point encodings and writes the trailing `continuous` byte as 0 or 1.

### `verifyProof(bytes, opts?)`

Parses the bytes, then checks structure, optional PoW and continuous-mode difficulty-header membership. Parse failures raise `ProofVerificationError('parse-failed')`, with the original `ProofParseError` on `cause`. An invalid difficulty option raises `RangeError` once parsing succeeds.

### `verifyParsedProof(proof, opts?)`

Takes a proof returned by `parseProof` or an object satisfying the same wire invariants. The caller supplies correctly encoded points and interlink entries for hand-built proofs. The function resolves options, checks `m` and `k`, then verifies connections, interlink Merkle proofs, increasing heights, optional PoW and continuous-mode difficulty-header membership. Connection checks look back `useLastEpochs + 3` entries across the prefix and use direct parent IDs in the suffix.

```ts
interface VerifyOptions {
  checkPoW?: boolean;
  v2ActivationHeight?: number;
  epochLength?: number;
  useLastEpochs?: number;
}

interface VerificationResult {
  suffixTipHeight: number;
  totalHeaders: number;
  continuous: boolean;
  headers: Header[];
}
```

`checkPoW` defaults to `true`. With it enabled, version 1 headers below `v2ActivationHeight` receive structural checks and version 1 headers at or above that height are rejected. The default activation height is 417792. Use your network's activation height when it differs from mainnet. For other header versions, the proof-of-work check uses each header's declared `nBits` target.

Interlink Merkle proofs establish consistency with the root computed from the packed interlinks. For consensus use, establish a trusted anchor and apply network difficulty and activation rules. To validate a full extension commitment, check the extension against `header.extensionRoot`.

### `compareProofs(a, b, opts?)`

Returns `true` when `a` ranks strictly above `b` under the KMZ17 §4.3 comparison. A structurally valid proof ranks above an invalid proof. The structural check covers linkage, height order, interlink proofs and, for continuous proofs, difficulty-header membership. Verify each candidate's PoW before relying on its ranking. Invalid options raise `RangeError` before parsing and malformed inputs raise `ProofParseError`.

### Difficulty functions

```ts
type DifficultyParams = { epochLength?: number; useLastEpochs?: number };
const EPOCH_LENGTH_MAINNET = 128;
const USE_LAST_EPOCHS_MAINNET = 8;

function nextRecalculationHeight(height: number, epochLength: number): number;
function previousHeightsRequiredForRecalculation(
  height: number, epochLength: number, useLastEpochs: number,
): number[];
function heightsForNextRecalculation(
  height: number, epochLength: number, useLastEpochs: number,
): number[];
function hasValidDifficultyHeaders(
  proof: NipopowProof, epochLength: number, useLastEpochs: number,
): boolean;
```

- `nextRecalculationHeight` returns the next recalculation height strictly after the input.
- `previousHeightsRequiredForRecalculation` returns the header heights required to recalculate at the given height, in ascending order.
- `heightsForNextRecalculation` applies the previous-height selector at the next recalculation height.
- `hasValidDifficultyHeaders` expects strictly increasing proof heights. For a continuous proof, every selected height strictly between 0 and the suffix-head height must be present. For a non-continuous proof it returns `true`.

The verifier, comparison and provers default `epochLength` and `useLastEpochs` to 128 and 8. Overrides must be integers with `epochLength >= 1`, `useLastEpochs >= 2` and product at most `2 ** 31`. Violations raise `RangeError`.

## Envelope subpath

```ts
const GET_NIPOPOW_PROOF = 90;
const NIPOPOW_PROOF = 91;
const GET_NIPOPOW_PROOF_MAX_SIZE = 1000;
const NIPOPOW_PROOF_MAX_SIZE = 2_000_000;

interface GetNipopowProofRequest {
  m: number;
  k: number;
  headerId: Uint8Array | null;
  futurePad?: Uint8Array;
}

function parseGetNipopowProof(body: Uint8Array): GetNipopowProofRequest;
function serializeGetNipopowProof(req: GetNipopowProofRequest): Uint8Array;
function parseNipopowProofEnvelope(body: Uint8Array): Uint8Array;
function serializeNipopowProofEnvelope(innerProof: Uint8Array): Uint8Array;
```

- `parseGetNipopowProof` reads a code-90 body up to 1000 bytes. The result has positive `m` and `k` with `m + k <= 1000`, a 32-byte anchor ID or `null` for the tip, and the declared padding.
- `serializeGetNipopowProof` writes that request. Supply positive integers, a valid anchor or `null`, and padding that fits the body limit if the result will be parsed.
- `parseNipopowProofEnvelope` reads a code-91 body up to 2,000,000 bytes, consumes any declared padding and returns the inner proof bytes.
- `serializeNipopowProofEnvelope` writes a code-91 body with zero padding. An inner proof with length zero or at least 2,000,000 raises `Error`. Receivers enforce the 2,000,000-byte limit on the complete body.

## Prover subpath

```ts
type PoPowParams = {
  m: number;
  k: number;
  continuous?: boolean;
  epochLength?: number;
  useLastEpochs?: number;
};

interface PopowHeaderReader {
  headersHeight(): Promise<number>;
  popowHeaderById(id: Uint8Array): Promise<PoPowHeader | null>;
  popowHeaderAtHeight(height: number): Promise<PoPowHeader | null>;
  lastHeaders(n: number): Promise<Header[]>;
  bestHeadersAfter(header: Header, n: number): Promise<Header[]>;
}

function prove(chain: PoPowHeader[], params: PoPowParams): NipopowProof;
function proveWithReader(
  reader: PopowHeaderReader, params: PoPowParams, headerId?: Uint8Array,
): Promise<NipopowProof>;
```

Both provers require a trusted chain and validate `m` and `k` before accessing it. Both are positive integers and their sum must fit a signed 32-bit integer. The available chain must have at least `m + k` headers. The `continuous` option defaults to `false`. Difficulty options are resolved for either value.

### `prove(chain, params)`

Builds a proof from a contiguous in-memory chain anchored at height 1. Its final `k` headers form the suffix. The prefix uses the level scan in `NipopowAlgos.prove`. When `continuous: true`, the prover also inserts the available difficulty headers from the portion before the suffix.

### `proveWithReader(reader, params, headerId?)`

Uses the backward interlink walk in `NipopowProverWithDbAlgs.prove`. It reads `lastHeaders(k)` for a tip proof. With `headerId`, that header becomes the suffix head and `bestHeadersAfter(header, k - 1)` supplies the tail. Supply the genesis PoPowHeader with `interlinks: [genesisId]`. For continuous proofs, the prover adds available difficulty headers from `popowHeaderAtHeight`. When a required difficulty height remains absent, the verifier rejects the constructed proof with `'missing-difficulty-headers'`.

### Interlink and Merkle exports

```ts
const INTERLINK_VECTOR_PREFIX = 0x01;
interface ExtensionKV {
  key: Uint8Array;
  value: Uint8Array;
}
interface BatchMerkleProof {
  indices: { index: number; hash: Uint8Array }[];
  proofs: { hash: Uint8Array | null; side: 0 | 1 }[];
}

function updateInterlinks(prevHeader: Header, prevInterlinks: Uint8Array[]): Uint8Array[];
function packInterlinks(interlinks: Uint8Array[]): ExtensionKV[];
function unpackInterlinks(fields: ExtensionKV[]): Uint8Array[];
function proofForInterlinkVector(fields: ExtensionKV[]): BatchMerkleProof;
function makePopowHeader(header: Header, interlinks: Uint8Array[]): PoPowHeader;
function maxLevelOf(header: Header): number;

class MerkleTree {
  constructor(leafHashes: Uint8Array[]);
  readonly leafCount: number;
  rootHash(): Uint8Array;
  proofByIndices(indices: number[]): BatchMerkleProof | null;
}

function buildExtensionTree(fields: ExtensionKV[]): MerkleTree;
```

- `updateInterlinks` computes the next header's vector. Genesis starts the vector with its ID. Other inputs require the previous header's nonempty vector.
- `packInterlinks` writes two-byte keys `[INTERLINK_VECTOR_PREFIX, pos]` and 33-byte values `[count, ...id]`. Each position and count must fit one byte. `unpackInterlinks` selects fields by the prefix byte and expands their IDs in order.
- `proofForInterlinkVector` proves every selected leaf of the interlinks-only tree. `makePopowHeader` packs an interlink vector and builds that proof.
- `maxLevelOf` returns `Number.MAX_SAFE_INTEGER` for genesis. Other levels use the JVM natural-log expression with truncation toward zero and signed 32-bit saturation. A zero decoded difficulty raises `PowZeroTargetError`.
- `MerkleTree` pads to a power of two with at least two slots. `rootHash()` gives a 32-byte digest, with 32 zero bytes for an empty tree. `proofByIndices` expects integer leaf positions and returns `null` for an empty list, duplicates or positions outside the tree. Empty siblings carry `hash: null`.
- `buildExtensionTree` builds a tree from hashed extension fields.

## Proof and header types

The primary entry point exports all four types below. The prover also exports `NipopowProof` and `PoPowHeader`.

```ts
interface NipopowProof {
  m: number;
  k: number;
  prefix: PoPowHeader[];
  suffixHead: PoPowHeader;
  suffixTail: Header[];
  continuous: boolean;
}

interface PoPowHeader {
  header: Header;
  interlinks: Uint8Array[];
  interlinksProof: BatchMerkleProof;
}

interface Header {
  version: number;
  id: Uint8Array;
  parentId: Uint8Array;
  adProofsRoot: Uint8Array;
  stateRoot: Uint8Array;
  transactionRoot: Uint8Array;
  timestamp: bigint;
  nBits: number;
  height: number;
  extensionRoot: Uint8Array;
  autolykosSolution: AutolykosSolution;
  votes: Uint8Array;
  unparsedBytes: Uint8Array;
}

interface AutolykosSolution {
  minerPk: Uint8Array;
  powOnetimePk: Uint8Array | null;
  nonce: Uint8Array;
  powDistance: bigint | null;
}
```

The miner key and version 1 one-time key are 33 bytes each. The nonce is eight bytes. `powOnetimePk` and `powDistance` are null for the version 2 solution layout. Timestamps carry the full wire value as `bigint`. Proof parsing derives the 32-byte header ID from the serialized header.

## Error classes

All four extend `Error` and expose a string `code`.

### `ProofParseError` codes

| Code | Meaning |
| --- | --- |
| `empty-proof` | Input has zero bytes. |
| `oversized` | A body, count or size exceeds its bound, or a length-prefixed proof element has unused bytes. |
| `truncated` | The input ends before a complete field. |
| `trailing-bytes` | Extra bytes follow a proof, standalone node header, or bounded PoPowHeader header or Merkle proof. |
| `vlq-overflow` | A variable-length integer exceeds the VLQ encoding limit. |
| `value-out-of-range` | A decoded value exceeds its field's range, including header height above `2 ** 31 - 1`. |
| `invalid-m`, `invalid-k` | The respective value is zero or exceeds signed 32-bit range. |
| `invalid-mk` | `m + k` exceeds signed 32-bit range. |
| `invalid-header-point` | A header key has an invalid tag, field coordinate or curve point. |
| `invalid-interlinks-empty` | A PoPowHeader's interlink vector is empty. |
| `invalid-index` | A Merkle proof index exceeds signed 32-bit range. |
| `invalid-side` | A Merkle sibling side is outside the left and right discriminants. |
| `invalid-continuous-byte` | The trailing byte is outside 0 and 1. |

### `ProofVerificationError` codes

| Code | Meaning |
| --- | --- |
| `parse-failed` | `verifyProof` wraps a `ProofParseError` in `cause`. |
| `invalid-m`, `invalid-k` | The respective value on a parsed-proof object falls outside the positive signed 32-bit integers. |
| `invalid-mk` | The `m + k` sum on a parsed-proof object exceeds signed 32-bit range. |
| `invalid-connections` | A required parent ID or interlink match is absent. |
| `invalid-interlinks-proof` | An interlink proof fails against the interlinks-only root. |
| `empty-proof` | The verification chain is empty. |
| `non-increasing-heights` | A height is less than or equal to its predecessor. |
| `pow-failed` | A header fails the Autolykos v2 PoW check against its declared target. |
| `v1-header-after-v2-activation` | PoW checking is enabled and a version 1 header appears at or above the activation height. |
| `missing-difficulty-headers` | A required difficulty-recalculation height is absent from a continuous proof. |

### `EnvelopeParseError` codes

| Code | Meaning |
| --- | --- |
| `oversized` | A body exceeds its frame limit or the declared padding length exceeds 65535. |
| `invalid-mk` | A code-90 parameter is nonpositive or the sum exceeds 1000. |
| `invalid-length` | A code-91 inner proof length is zero or at least 2,000,000. |
| `truncated` | The parser cannot finish a declared field. |
| `malformed` | The code-90 anchor presence byte is outside 0 and 1. |
| `trailing-bytes` | Extra bytes follow the declared body and padding. |

### `ProofBuildError` codes

| Code | Meaning |
| --- | --- |
| `invalid-m`, `invalid-k` | The respective value falls outside the positive signed 32-bit integers. |
| `invalid-mk` | The sum exceeds signed 32-bit range. |
| `chain-too-short` | The available chain has fewer than `m + k` headers or the reader returns fewer than `k` headers for the tip suffix. |
| `non-anchored-chain` | The in-memory chain starts at a height other than 1. |
| `missing-popow-header` | The reader returns null for a required header. |
| `empty-interlinks` | `updateInterlinks` receives an empty vector for a non-genesis header. |
| `malformed-interlinks` | `unpackInterlinks` receives a selected value whose length differs from 33 bytes. |
| `cyclic-reader` | `proveWithReader` encounters a non-decreasing or non-finite header height while walking an interlink level. |
