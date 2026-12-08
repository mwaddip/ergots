# tools/mainnet-validate

Stop-on-error live-chain validation harness for `@ergots/*`. Walks blocks from a local `ergo-node-rust` node (`:9052`) and its indexer REST addon (`:9054/api/v1`), halting on the first divergence with a structured `error-report.json`.

This harness is a developer verification tool, not a published package.

## Prerequisites

- Local `ergo-node-rust` node exposing:
  - `:9052` with the `validation-fragments` endpoint enabled.
  - `:9054/api/v1` indexer addon with `/boxes/{id}/bytes` enabled.
- Node.js >= 20.19.0.
- For `oracle` mode only: Rust toolchain (stable), `wasm-pack`, and `cross-env` to build `ergo-lib-wasm-nodejs` from `external/sigma-rust/bindings/ergo-lib-wasm/`. `lib` and `ids` modes run without WASM.

## Build and test

```bash
cd tools/mainnet-validate/harness
npm run build:wasm   # required for oracle mode only
npm install
npm run build
npm test
```

The entry point builds to `tools/mainnet-validate/harness/dist/main.js`.

## Modes

- **`oracle` (default):** runs header round-trip, output box round-trip, script evaluation, sigma signature verification, and per-input JIT cost comparison against the local `ergo-lib-wasm-nodejs` oracle. Starts at height `2`.
- **`lib`:** validates each transaction through `@ergots/transaction`'s `validateStateful`, threading accumulated block cost across transactions in each block. Starts at height `2`.
- **`ids`:** evaluates no scripts; checks every transaction ID and output box against the chain from height `1`. Requires `--census` listing every output tree expected to degrade to an unparsed tree.

## Running

Give each walk its own untracked directory for its checkpoint and error report:

```bash
WALK=tools/mainnet-validate/walks/lib-2-100
mkdir -p "$WALK"
node tools/mainnet-validate/harness/dist/main.js \
  --node-url http://localhost:9052 \
  --indexer-url http://localhost:9054 \
  --checkpoint-path "$WALK/checkpoint.json" \
  --error-report-path "$WALK/error-report.json" \
  --mode lib \
  --start-height 2 \
  --max-height 100
```

Resume an interrupted walk with the same build and settings by omitting `--start-height`.

Example `ids` walk from height `1`:

```bash
WALK=tools/mainnet-validate/walks/ids-1-tip
mkdir -p "$WALK"
printf '%s\n' '[{"height":545684,"txIndex":1,"outputIndex":0,"reason":"burn box: rule 1001"}]' > "$WALK/census-expected.json"
node tools/mainnet-validate/harness/dist/main.js \
  --node-url http://localhost:9052 \
  --indexer-url http://localhost:9054 \
  --checkpoint-path "$WALK/checkpoint.json" \
  --error-report-path "$WALK/error-report.json" \
  --mode ids \
  --census "$WALK/census-expected.json" \
  --start-height 1
```

### CLI flags

| Flag | Required | Default | Purpose |
|---|---|---|---|
| `--node-url URL` | no | `http://localhost:9052` | Node REST base URL. |
| `--indexer-url URL` | no | `http://localhost:9054` | Indexer REST base URL. |
| `--checkpoint-path PATH` | no | `./tools/mainnet-validate/checkpoint.json` | Resume state file (`mode`, `census`, build digest, last validated height). |
| `--error-report-path PATH` | no | `./tools/mainnet-validate/error-report.json` | Structured halt report output path. |
| `--network mainnet\|testnet` | no | `mainnet` | Network identifier. |
| `--mode oracle\|lib\|ids` | no | `oracle` | Validation mode. |
| `--census PATH` | in `ids` mode | none | JSON array of `{height, txIndex, outputIndex, reason}` for expected output-tree degrades. Observed degrades append to `PATH.observed.jsonl`. |
| `--start-height N` | no | resume from checkpoint; `1` (`ids`) or `2` (`oracle`/`lib`) | Start height for a fresh checkpoint. Refused if a checkpoint already exists at `--checkpoint-path`. |
| `--max-height M` | no | tip at startup | Stop height (clamped to the node tip observed at startup). |
| `--sleep-ms N` | no | `0` | Delay in milliseconds between blocks. |

Completing the range clears the error report, records `tipReachedAt` if the walk reached the startup tip, and exits `0`.

## Per-block flow

1. `GET /blocks/at/{h}` -> `headerId`
2. `GET /blocks/{id}` -> block JSON
3. `GET /blocks/{id}/validation-fragments` -> header bytes, parameters, signing messages
4. Parallel `GET /api/v1/boxes/{box_id}/bytes` (up to 64 in flight; 3 mainnet genesis-state boxes are served from a built-in fallback)
5. Mode validation (`oracle`, `lib`, or `ids`); halt on the first error

## Interpreting halts

Operational startup errors (WASM load failure, tip lookup failure, invalid checkpoint or census file) write to stderr only and exit without writing `error-report.json`. Validation and REST failures during the walk write `error-report.json` with a `phase` and `errorCode`:

| `phase` | Source | Typical `errorCode` values |
|---|---|---|
| `header` | `validate-block.ts` header pass | `byte-roundtrip-mismatch`, `autolykos-v2-verify-false`, `v1-header-after-v2-activation`, `parent-link-mismatch` |
| `output-roundtrip` | `validate-block.ts` output box pass | `byte-roundtrip-mismatch`, `tree-version-derivation-failed`, `sbox-parse-failed`, `box-serialize-failed` |
| `census` | `degrade-census.ts` (`--census`) | `census-unexpected-degrade`, `census-expected-degrade-missing`, `census-expected-position-missing`, `census-log-write-failed` |
| `ids` | `validate-tx-ids.ts` (`--mode ids`) | `tx-id-mismatch`, `output-count-mismatch`, `output-bytes-mismatch`, `ids-tx-bytes-missing`, `ids-parse-failed`, `ids-tx-id-failed`, `ids-output-serialize-failed` |
| `lib-validate` | `validate-tx-lib.ts` (`--mode lib`) | `lib-tx-bytes-missing`, `lib-parse-failed`, `lib-deps-failed`, `lib-validate-rejected` |
| `evaluate` | `validate-tx.ts` evaluator pass | `EvalError` code (see `facts/ergoscript-eval.md`) |
| `evaluate-cost` | `validate-tx.ts` cost comparison | `cost-drift`, `cost-overflow` |
| `evaluate-oracle-mismatch` | `validate-tx.ts` oracle parity | `ours-succeeded-oracle-errored`, `ours-errored-oracle-succeeded` |
| `verify-signature` | `validate-tx.ts` sigma verifier | `VerifyError` code (see `facts/ergoscript-sigma.md`) |
| `node-rest` | `NodeClient` | `block-not-found`, `block-pruned`, `fragments-not-available`, `fragments-malformed`, `node-internal-error`, `network-error`, `unexpected-status` |
| `indexer-rest` | `IndexerClient` | `box-not-found`, `box-hash-mismatch`, `indexer-internal-error`, `network-error`, `unexpected-status` |
| `wasm-oracle` | `WasmCostOracle` | `wasm-not-loaded`, `wasm-call-threw`, `jit-cost-overflow` |

## Checkpoints, locks, and limits

- **Resume binding:** A checkpoint stores `firstHeight`, Git commit, SHA-256 build digest (covering the harness, workspace builds, and WASM files in `oracle` mode), node URL, mode, and absolute census path. Resuming requires all of these to match; use a fresh `--checkpoint-path` for a different build or walk.
- **Exclusive locks:** Runs create `.lock` files beside the checkpoint, error report, and census log, and remove them on exit. Confirm no harness process is running before clearing stale locks.
- **Cost accounting:** `lib` mode subtracts each transaction's cumulative block cost returned by `validateStateful` from the block budget. `oracle` mode checks each input independently against the full block budget and skips script evaluation on storage-rent spends.
- **WASM heap growth (`oracle` mode):** Long `oracle` runs can exhaust the WASM allocator on dense blocks (`wasm-call-threw`). Restarting in chunks resumes cleanly from the checkpoint.
- **Height 1:** `oracle` and `lib` modes start at height `2`. `ids` mode starts at height `1` using the built-in genesis-state box fallback.
- **No continuous polling:** The harness exits once it reaches `--max-height` or the startup tip.
- **Throttling:** Use `--sleep-ms N` or OS priority controls (`nice -n 19 ionice -c idle ...`).

## References

- [`CLAUDE.md`](../../CLAUDE.md)
- [`facts/scorex.md`](../../facts/scorex.md), [`facts/nipopow.md`](../../facts/nipopow.md), [`facts/avltree.md`](../../facts/avltree.md), [`facts/ergoscript.md`](../../facts/ergoscript.md), [`facts/transaction.md`](../../facts/transaction.md)
