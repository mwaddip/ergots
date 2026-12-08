# ergots

Pure-TypeScript Ergo consensus libraries targeting Node.js >= 20.19.0 and evergreen browsers. No WASM, no `Buffer`, no Node built-ins in published code, ESM only.

## Packages

| Package | Workspace version | Summary | Tests |
|---|---|---|---|
| [`@ergots/scorex`](./packages/scorex/README.md) | 0.4.0 | Scorex wire codec (`ByteReader`, `ByteWriter`, VLQ and ZigZag-VLQ), block `Header` and `AutolykosSolution` codecs, Autolykos v2 PoW verification, and `blake2b256`. | 263 |
| [`@ergots/avltree`](./packages/avltree/README.md) | 0.8.0 | Batch AVL+ authenticated dictionary verifier (`verifyAvlBatch`, `verifyAvlBatchPartial`, `verifyAvlLookup`, `BatchAVLVerifier`), prover (`BatchAVLProver`, `PersistentBatchAVLProver`), node storage codec, and `VerifierCore` extension surface. | 440 |
| [`@ergots/nipopow`](./packages/nipopow/README.md) | 0.5.0 | NiPoPoW proof parser, serializer, verifier, comparator, prover (`prove`, `proveWithReader`), continuous-mode difficulty-header checks, node header parser, and P2P envelope codec. | 427 |
| [`@ergots/ergoscript`](./packages/ergoscript/README.md) | 0.6.0 | ErgoTree parser and serializer, v5 and v6 evaluator with JIT cost accounting, address helpers, and sigma-protocol verifier (`verifySignature`). | 18,265 |
| [`@ergots/transaction`](./packages/transaction/README.md) | 0.2.0 | Transaction and block-transactions wire codec, signing message and transaction ID derivation, stateless validation, and stateful transaction validation (`validateStateful`). | 4,981 |

All five packages are published to npm under the `@ergots/*` scope. Workspace versions above describe the current repository API and may lead the latest published npm release until the next publish.

All **24,376** package tests pass under both `node` and `jsdom`. `npm test` also runs the private `@ergots/santa-runner` workspace suite.

## Conformance and SANTA

Consensus correctness is driven by [SANTA](https://github.com/mwaddip/santa) (Sigma-Anchored Node Test Apparatus), a cross-implementation conformance suite whose expected outputs are blessed directly by the Ergo JVM reference implementations (`sigma-state` 6.0.7 and `ergo-core` 6.0.8).

- `ergots` ships its own SANTA runner in [`santa/`](./santa/README.md) (graded on the [live scoreboard](https://mwaddip.github.io/santa/) as `dasher`).
- The runner covers five tiers (`eval`, `wire`, `transaction`, `authds`, and `nipopow`) up to protocol version `v6`, including exact execution cost checks.
- Every pull request grades GitHub's test merge commit and its first parent against SANTA `main` in CI, posts a per-file summary comment on the PR, and writes entry-level details to the job summary.
- Where Rust and JVM references disagree, the JVM reference is authoritative and the rule is documented in [`facts/`](./facts/).

## Scope

Each package targets browser-clean verification and parsing of Ergo protocol structures:

- **`@ergots/nipopow`** validates proof framing, parent and interlink connections, increasing heights, Autolykos v2 PoW against each header's declared `nBits`, and continuous-mode difficulty-header presence. Callers apply network difficulty-retarget rules, hard-fork version schedules, and trusted checkpoints externally.
- **`@ergots/ergoscript`** parses, serializes, evaluates, and cost-accounts ErgoTree scripts (v5 and v6), and verifies Schnorr and Diffie-Hellman sigma-protocol proofs. It does not compile `.es` source code or generate sigma proofs.
- **`@ergots/transaction`** parses and serializes transactions and block-transactions sections and runs stateless and stateful transaction validation, including storage rent and block-cost accounting. Transaction building, UTXO selection, and signing are out of scope.
- **No P2P gossip package.** Browsers cannot accept inbound TCP connections, so network interaction uses Ergo node REST endpoints instead.

See each package's `README.md`, `API.md` (where present), and the interface contracts under [`facts/`](./facts/) (including [`facts/scorex.md`](./facts/scorex.md), the full API reference for `@ergots/scorex`) for exact signatures, preconditions, and error codes.

## Layout

```text
ergots/
├── packages/
│   ├── scorex/               @ergots/scorex
│   ├── avltree/              @ergots/avltree
│   ├── nipopow/              @ergots/nipopow
│   ├── ergoscript/           @ergots/ergoscript
│   └── transaction/          @ergots/transaction
├── santa/                    @ergots/santa-runner (private SANTA conformance runner)
├── facts/                    Per-package interface contracts
├── fixture-gen/              Rust fixture generator for committed unit fixtures
└── tools/
    ├── mainnet-validate/     Live-chain REST validation harness
    └── nipopow-capture/      Mainnet NiPoPoW header and proof capture scripts
```

## Development

Requires Node.js >= 20.19.0 for runtime execution (`^20.19.0`, `^22.13.0`, or `>= 24.0.0` for `jsdom` browser tests).

```bash
npm install
npm run build
npm run typecheck
npm test
```

Run cross-runtime browser tests (`jsdom`) for any package:

```bash
npm run test:browser -w @ergots/scorex
npm run test:browser -w @ergots/avltree
npm run test:browser -w @ergots/nipopow
npm run test:browser -w @ergots/ergoscript
npm run test:browser -w @ergots/transaction
```

Grade a local checkout against SANTA (Linux, requires `git`, `mise`, and `jq`):

```bash
santa/grade
```

## License

MIT
