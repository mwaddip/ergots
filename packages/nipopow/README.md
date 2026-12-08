# @ergots/nipopow

Parse, verify, compare and build Ergo NiPoPoW proofs in TypeScript. The package runs in evergreen browsers and Node.js 20 or later and ships as ESM.

## Install

```bash
npm install @ergots/nipopow
```

## Verify and compare proofs

```ts
import { compareProofs, parseProof, verifyProof } from '@ergots/nipopow';

const proof = parseProof(proofBytesA);
const result = verifyProof(proofBytesA);
console.log(result.suffixTipHeight, result.totalHeaders);

verifyProof(proofBytesB);
const aIsBetter = compareProofs(proofBytesA, proofBytesB);
```

`parseProof` decodes the miner key in every header and the one-time key in version 1 headers. It accepts a compressed secp256k1 point or a 33-byte field beginning with zero, which it stores as canonical infinity. A malformed point raises `ProofParseError('invalid-header-point')`. For standalone node headers, use `parseNodeHeader` or `parseNodeHeaderFromReader`.

`verifyProof` checks linkage, interlink proofs and increasing heights. By default it checks Autolykos v2 against each header's declared `nBits` target. It accepts version 1 headers structurally below the configured v2 activation height. Continuous proofs must contain the headers needed for difficulty recalculation. Apply your network's difficulty, version and trusted-anchor rules before relying on a verification result as consensus evidence.

`compareProofs` ranks structurally valid proofs using KMZ17 §4.3. Verify both candidates before relying on its ranking.

## Encode P2P messages

The `/envelope` subpath reads and writes message bodies. Code 90 requests a proof. Code 91 carries the inner proof bytes.

```ts
import {
  parseGetNipopowProof,
  parseNipopowProofEnvelope,
  serializeNipopowProofEnvelope,
} from '@ergots/nipopow/envelope';

const request = parseGetNipopowProof(code90Body);
const incomingProof = parseNipopowProofEnvelope(code91Body);
const outgoingBody = serializeNipopowProofEnvelope(proofBytes);
```

The inner proof has a required trailing byte. Use 0 for a non-continuous proof and 1 for a continuous proof. Canonical proof bytes round-trip exactly.

## Build proofs

```ts
import { prove, proveWithReader } from '@ergots/nipopow/prover';

const fromChain = prove(chain, { m: 6, k: 6 });
const fromReader = await proveWithReader(reader, { m: 6, k: 6, continuous: true });
```

`prove` takes a contiguous in-memory chain anchored at genesis and selects its prefix using the level scan in `NipopowAlgos.prove`. `proveWithReader` follows interlinks through a caller-supplied `PopowHeaderReader`, as the JVM node does for `GET /nipopow/proof/{m}/{k}`. The algorithms can select different prefixes on the same chain, particularly when the prefix includes level-0 blocks.

Both provers take positive integers `m` and `k` whose sum fits a signed 32-bit integer. The source chain must have at least `m + k` headers. The `/prover` subpath also exports `INTERLINK_VECTOR_PREFIX`, the packing and unpacking helpers, and the extension Merkle tree builders.

### Continuous mode

Set `continuous: true` to include the difficulty-recalculation headers required near the suffix head. The verifier checks their presence using the configured epoch length and lookback. Both default to the mainnet and testnet values, 128 and 8. The caller supplies the network settings for other chains.

## Reference and fixtures

Header point decoding follows sigma-state v6.0.7 `GroupElementSerializer`. The binary proof codec and prover algorithms reference Ergo node v6.0.8. The test suite checks canonical proof round-trips, mainnet interlinks, JVM-generated SANTA proof bytes and continuous-mode difficulty headers.

See [API.md](./API.md) for all exports and error codes, and [the interface contract](../../facts/nipopow.md) for input bounds and reference citations.

## License

MIT
