# CLAUDE.md

Project instructions for working in `ergots`.

## Read-first contracts (`facts/`)

Per-package interface contracts live under `facts/`. They define the boundary other packages rely on (preconditions, postconditions, invariants, and error taxonomies):

- `facts/scorex.md`: `@ergots/scorex` wire codec (`ByteReader`, `ByteWriter`, `ReaderError`, VLQ, block `Header`, `AutolykosSolution`, Autolykos v2 PoW, `blake2b256`).
- `facts/avltree.md`: `@ergots/avltree` verifier, prover, storage codec, `VerifierCore` extension surface, and `Operation` types.
- `facts/nipopow.md`: `@ergots/nipopow` proof codec, verifier, comparator, prover, node header parser, and P2P envelope codec.
- `facts/ergoscript.md`: `@ergots/ergoscript` contract hub linking the three slice contracts:
  - `facts/ergoscript-wire.md`: ErgoTree, `SType`, `SValue`, `Expr`, and `SigmaBoolean` wire codecs, box-tree helpers, and wire errors.
  - `facts/ergoscript-eval.md`: evaluator (`evaluate`, `evaluateWith`, `reduceWith`, `makeContext`, 71 expression arms, 148 method handlers, 92 `EvalError` codes, JIT cost accounting).
  - `facts/ergoscript-sigma.md`: sigma-protocol verifier (`verifySignature`, 6-variant `SigmaBoolean`, 9 `VerifyError` codes).
- `facts/transaction.md`: `@ergots/transaction` transaction and block-transactions codecs, `VersionContext`, and stateless/stateful validation.

## Project overview

- Pure-TypeScript, browser-compatible Ergo consensus libraries under npm workspaces (`@ergots/*`).
- Published packages:
  - `@ergots/scorex` (`0.4.0`): Scorex wire codec, `Header` / `AutolykosSolution` codecs (`'sigma'` and `'node'` formats), Autolykos v2 PoW verifier, `blake2b256`, and `activatedVersion` reader support.
  - `@ergots/avltree` (`0.8.0`): batch AVL+ verifier (`verifyAvlBatch`, `verifyAvlBatchPartial`, `verifyAvlLookup`, `BatchAVLVerifier`), prover (`BatchAVLProver`, `PersistentBatchAVLProver`, `VersionedAVLStorage`), node storage codec, and `VerifierCore` extension surface.
  - `@ergots/nipopow` (`0.5.0`): NiPoPoW proof parser, serializer, verifier, comparator, prover (`prove`, `proveWithReader`), continuous-mode difficulty-header checks, node header parser (`parseNodeHeader`, `parseNodeHeaderFromReader`), and P2P envelope codec.
  - `@ergots/ergoscript` (`0.6.0`): ErgoTree parser, serializer, evaluator (92 `EvalError` codes, 71 expression arms, 148 method handlers), and sigma-protocol verifier (`verifySignature`, 9 `VerifyError` codes).
  - `@ergots/transaction` (`0.2.0`): transaction and block-transactions wire codec, signing message and ID derivation, `VersionContext` helpers, and stateless/stateful validation (`validateStateless`, `validateStateful`).
- Runtime dependencies: `@noble/hashes@2.5.0` in `@ergots/scorex`, `@ergots/avltree`, and `@ergots/ergoscript`; `@noble/curves@2.5.0` in `@ergots/ergoscript`. `@ergots/nipopow` hashes via `@ergots/scorex`'s `blake2b256`.
- Conformance and references:
  - Authoritative consensus references are the JVM implementations: `sigma-state` v6.0.7 and `ergo-core` v6.0.8.
  - [SANTA](https://github.com/mwaddip/santa) grades `ergots` (`dasher`, via `santa/`) across `eval`, `wire`, `transaction`, `authds`, and `nipopow` up to protocol version `v6`.
  - `fixture-gen/` generates committed unit fixtures against `sigma-rust` and `ergo_avltree_rust`. Where Rust and JVM references disagree, the JVM wins.

## Verification commands

Run from the repo root before finishing a change:

```bash
npm run build           # build all workspaces in dependency order
npm run typecheck       # tsc --noEmit in every workspace
npm test                # vitest run across packages/* and santa
```

For cross-runtime browser checks (`jsdom`), run per package:

```bash
npm run test:browser -w @ergots/<pkg>
```

For a single-package typecheck while iterating:

```bash
npx tsc --noEmit --project packages/<pkg>/tsconfig.json
```

For local SANTA conformance grading (Linux, requires `git`, `mise`, `jq`):

```bash
santa/grade
```

For `fixture-gen/` changes:

```bash
cd fixture-gen
cargo build
cargo test
cargo run               # determinism check: diff against committed fixtures must be empty
```

Important command notes:

- **Do not run bare `npx tsc --noEmit` from the repo root.** There is no root `tsconfig.json` (only `tsconfig.base.json`), so it exits 1 with a usage banner.
- **Do not run bare `npx vitest run` inside a package directory** when validating the full repo; it scopes to that package only.
- **`npm test` vs bare root `npx vitest run`:** `npm test` runs the workspace suites (`packages/*` and `santa`). A bare root `npx vitest run` also globs `tools/mainnet-validate/harness/test/` and `santa/test/harness/*.spec.ts` (two of which require `SANTA_DIR`).
- **Determinism:** if `cargo run` in `fixture-gen/` produces a diff on untouched fixtures, investigate before committing.

## Browser-first hard rules

All published code under `packages/*/src/` must run unchanged in evergreen browsers and Node.js >= 20.19.0 (ESM, ES2022):

- **No `Buffer`** anywhere in `packages/*/src/`. Use `Uint8Array`.
- **No `process`, `fs`, `path`, `os`, or `node:*` imports** outside test files.
- **No `node:crypto` or `globalThis.crypto.subtle`.** Use `@noble/hashes` for hashing and `@noble/curves` for secp256k1.
- **No WASM.** No `.wasm` files and no direct or transitive WASM dependencies in `packages/*/`.
- **ESM only.** No CommonJS exports.
- **No top-level `await`** in published code.

## Hard rules

- **Byte-equality tests are mandatory** for every parse, serialize, or verify primitive.
- **No `@noble/curves` in `@ergots/nipopow`.** Keep secp256k1 point checks in `@ergots/nipopow` self-contained without adding `@noble/curves`.
- **Clean-room TypeScript.** Use JVM and Rust references for behavioral specification, not line-by-line code copying.
- **No relative cross-package imports** (`../../scorex/src/...`). Import across workspaces via published `@ergots/*` package names.
- **No hook-bypassing flags** (`--no-verify`, `--no-gpg-sign`) on git operations.
- **No local filesystem paths.** Never commit a home-relative or absolute home-directory path in code, comments, docs, facts, tests, config, fixtures, or commit messages. Name sibling repositories by repo name (`sigma-state`, `ergo-core`, `ergo-node-rust`, `sigma-rust`, `ergo_avltree_rust`) and pin commits by SHA when needed. Check staged diffs and commit messages before every commit:
  ```bash
  git diff --cached -U0 | grep -E '^\+' | grep -vE '^\+\+\+ ' | grep -nE '[~]/|/[h]ome/'
  printf '%s\n' "$MSG" | grep -nE '[~]/|/[h]ome/'
  ```
- **Documentation style:** describe what is, not what was. Keep sentences short and direct. Do not add backwards-looking comments, dates, phases, plans, tasks, or units.

## Consensus correctness

`ergots` is a consensus validator. It must accept what the JVM reference (`sigma-state` / `ergo-core`) accepts and reject what it rejects for every input, including hand-crafted adversarial bytes.

An adversarial-only divergence carries the same weight as an honest-path bug. Always verify the reference implementation's actual behavior in source rather than assuming it.

## Working discipline

- Write a failing test before implementing production code under `packages/*/src/`.
- Keep each fixture focused on one behavior and one assertion.
- Include mutation tests for wire parsers and verifiers where byte flips must be rejected.
- When uncertain about any cryptographic byte layout (VLQ/ZigZag, `blake2b256` inputs, Merkle proofs, Autolykos v2 seed/indices, `nBits` target decoding, or KMZ17 `compareProofs`), verify directly against the pinned JVM or Rust reference source before coding.

## Common gotchas

- **VLQ vs ZigZag VLQ:** Scorex `putInt` uses ZigZag VLQ; `putUInt` and `putUShort` use unsigned VLQ.
- **Genesis interlinks:** Height 1 has an empty extension on chain; canonical genesis interlinks are `[genesis_id]`, synthesized in process.
- **Extension `header_id` binding:** Reject extension payloads whose embedded `header_id` does not match the queried header.
- **NiPoPoW bounds:** Both `m` and `k` must be positive with `m + k` fitting a signed 32-bit integer; inbound proofs are capped at 2,000,000 bytes.
- **Signed single-byte wire counts:** Context-extension entry counts and variable IDs are read as signed bytes (`getByte()`); any byte `>= 0x80` rejects. Do not parse them as VLQ.
- **Storage rent follows the JVM:** When the rent gate fires, `checkExpiredBox` is final (a `false` verdict never falls back to the script), the fee `storageFeeFactor * boxBytes.length` wraps as 32-bit signed `Int * Int`, a rent input costs `50`, and register equality is JVM node equality (box ID over retained bytes).
- **Size-flagged ErgoTree parsing:** Parse on the arriving reader under a 4096-byte window; use the declared size only on soft-fork degradation, and write box trees re-encoded with their true size.
- **`Buffer#slice` returns a view:** A Node `Buffer` passes `instanceof Uint8Array`, but `.slice()` shares backing memory. Always copy caller buffers with `new Uint8Array(x)`.
