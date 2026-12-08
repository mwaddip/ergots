# @ergots/scorex

Pure-TypeScript Scorex wire codec, Ergo block `Header` and `AutolykosSolution` codecs, Autolykos v2 PoW verifier, and `blake2b256`. Runs in evergreen browsers and Node.js >= 20.19.0 with no WASM and no `Buffer`. ESM only.

This package is the shared low-level foundation for `@ergots/nipopow`, `@ergots/ergoscript`, and `@ergots/transaction`.

## Install

```bash
npm install @ergots/scorex
```

## Public API

### Wire codec

```ts
import {
  ByteReader,
  ByteWriter,
  ReaderError,
  encodeVlqU,
  decodeVlqU,
  encodeVlqZigZag,
  decodeVlqZigZag,
} from '@ergots/scorex';

const r = new ByteReader(bytes);
const u = r.readVlqU();                     // unsigned VLQ -> number
const s = r.readVlqS();                     // ZigZag VLQ -> signed number
const u64 = r.readVlqBigInt();              // unsigned VLQ -> bigint (mod 2^64)
const opt = r.readOption(sub => sub.readU8());
const arr = r.readArray(sub => sub.readU8());

const w = new ByteWriter();
w.writeVlqU(42);
w.writeOption<number>(null, (sub, v) => sub.writeU8(v));
w.writeArray([1, 2, 3], (sub, v) => sub.writeU8(v));
const out = w.toBytes();
```

`ByteReader` exposes two stateful guards used by downstream consensus parsers:

- **`positionLimit`:** Sets a read-window ceiling mirroring `CoreByteReader.positionLimit`. Any consuming read that starts past `positionLimit` throws `ReaderError('position-limit-exceeded')`. Save and restore it around bounded spans:

```ts
const saved = r.positionLimit;
r.positionLimit = r.position + maxSize;
// bounded reads here
r.positionLimit = saved;
```

- **`activatedVersion`:** Carries the JVM `VersionContext.activatedVersion` signed byte (`-128..127`, or `undefined` outside a version context). `@ergots/ergoscript` reads it during tree parsing, and `forkSubReader` propagates it to sub-readers. Setting any other value throws `TypeError`.

Low-level cursor helpers mirror JVM `CoreByteReader`:

- `r.peekU8()`: reads the next byte without advancing or checking `positionLimit`; throws `ReaderError('truncated')` at EOF.
- `r.position = p`: moves the cursor; throws `ReaderError('position-out-of-range')` unless `p` is an integer in `[0, length]`.
- `r.readBytes(n)`: checks `positionLimit` first, then throws `ReaderError('position-out-of-range')` if `n` is negative or non-integer.

### Block header types and codecs

```ts
import {
  parseHeader,
  serializeHeader,
  serializeHeaderWithoutPow,
  deriveHeaderId,
  headerBytesOf,
} from '@ergots/scorex';
import type { Header, AutolykosSolution, HeaderWireFormat } from '@ergots/scorex';

const header = parseHeader(reader);
const bytes = serializeHeader(header);
const raw = headerBytesOf(header);
const id = deriveHeaderId(header);

// Validate secp256k1 points as each field is read:
const checked = parseHeader(reader, {
  validatePoint: (pointBytes, field) => validate(pointBytes, field),
});

// Node P2P / NiPoPoW header format (unbounded v1 powDistance; d = 0n writes 01 00):
const nodeHeader = parseHeader(reader, { format: 'node' });
const nodeId = deriveHeaderId(nodeHeader, { format: 'node' });
```

Header codec behavior:

- `Header.timestamp` is a `bigint` covering the full unsigned 64-bit range.
- `format` defaults to `'sigma'` (`sigma-state` `ErgoHeader.sigmaSerializer`: rejects v1 `powDistance >= 2^255`, writes `d = 0n` as `d_len = 0`). Pass `format: 'node'` for `ergo-core` `HeaderSerializer` semantics (no `2^255` parse bound, writes `d = 0n` as `01 00`).
- When `validatePoint` is provided, `parseHeader` invokes it immediately after reading `minerPk` (and `powOnetimePk` on v1 headers) and stores the returned bytes.
- `headerBytesOf(header)` returns a fresh `Uint8Array` copy of the parsed wire slice, or falls back to `serializeHeader(header)` for constructed or cloned objects.

### Digest and hash helpers

```ts
import {
  blake2b256,
  BLOCK_ID_LEN,
  DIGEST32_LEN,
  AD_DIGEST_LEN,
  EC_POINT_LEN,
  readFixed,
  writeFixed,
} from '@ergots/scorex';
```

### Autolykos v2 PoW verifier and hit core

```ts
import {
  verifyAutolykosV2,
  decodeCompactBits,
  autolykosHitForMessage,
  autolykosHitForMessageWithChecks,
  int32BE,
  AutolykosV1NotSupportedError,
  PowHitInvalidParamsError,
  PowZeroTargetError,
} from '@ergots/scorex';

const ok: boolean = verifyAutolykosV2(header);
const difficulty: bigint = decodeCompactBits(header.nBits);
const hit: bigint = autolykosHitForMessageWithChecks(k, msg, nonce, int32BE(height), N);
```

`decodeCompactBits` unpacks the compact-encoded difficulty from `header.nBits`. `verifyAutolykosV2` derives the hit target as `GROUP_ORDER / difficulty`, verifies the Autolykos v2 solution against it, and throws `AutolykosV1NotSupportedError` on v1 headers or `PowZeroTargetError` when `nBits` decodes to zero. `autolykosHitForMessageWithChecks` validates `k` (`2..32`) and `N` (`>= 16`) and throws `PowHitInvalidParamsError` on invalid parameters.

## Browser compatibility

Runs unchanged in evergreen browsers and Node.js >= 20.19.0. Pure and synchronous: no `Buffer`, no `node:*` imports, no `globalThis.crypto`, and no WASM.

## Out of scope

- ErgoTree, box, and script types (`@ergots/ergoscript`).
- NiPoPoW proof structures (`@ergots/nipopow`) and AVL+ types (`@ergots/avltree`).
- Base58 and address encoding (`@ergots/ergoscript`).

## Documentation

See [`facts/scorex.md`](../../facts/scorex.md) for the complete interface contract, wire bounds, error codes, and reference citations.

## License

MIT
