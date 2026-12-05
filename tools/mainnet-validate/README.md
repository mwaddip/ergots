# tools/mainnet-validate

Mainnet validation harness for the `@ergots/*` library stack. Pure stop-on-error. Validates blocks from a live `ergo-node-rust` + indexer via REST; uses `ergo-lib-wasm-nodejs` (built locally from `external/sigma-rust/`) solely as the cost oracle.

A single TypeScript binary (`harness/`) walks the chain block-by-block, fetching block data from the node REST at `:9052` and box bytes from the indexer REST at `:9054/api/v1`. It runs four validation passes per block (header / output round-trip / evaluate / verify-signature), plus a cost-equivalence pass comparing our `ctx.jitCost` against the WASM oracle's per-input cost. The harness halts on the first divergence — writing a structured `error-report.json` for triage.

The harness is a developer tool, not a published surface. It is the loom on which the `@ergots/ergoscript` evaluator was calibrated per-arm against the live chain — driving the iter-1..31 cost/semantics fixes plus the JVM-alignment lockstep, and ultimately validating h=2 → tip byte-for-byte against the sigma-rust cost oracle.

## Prerequisites

- A locally running `ergo-node-rust` node exposing:
  - `:9052` — node REST surface, with the `validation-fragments` endpoint enabled (per the user's node-side `facts/api.md`)
  - `:9054/api/v1` — indexer addon REST surface, with the `/boxes/{id}/bytes` endpoint enabled (per the user's `addons/indexer/CONTRACT.md`)
  - Both endpoints are required; see `docs/specs/2026-05-24-ergoscript-2j-rest-design.md` §4 for the wire contract.
- Rust toolchain (stable) + `wasm-pack` + `cross-env` — for building `ergo-lib-wasm-nodejs` locally from `external/sigma-rust/bindings/ergo-lib-wasm/`. Per spec §9, the npm-registry-published version may lack behavioral fixes that landed on the `integration/ergots` branch.
- Node.js ≥ 20. The harness is ESM, single-process, ~600 LOC of orchestration TS.
- Disk: harness is stateless w.r.t. chain data — no sidecar redb, no snapshot required. ~5 MB for checkpoint + per-block HTTP fetches.

## Build

From the repo root:

```bash
cd tools/mainnet-validate/harness
npm run build:wasm   # builds ergo-lib-wasm-nodejs from external/sigma-rust/; verifies commit pin
npm install          # installs WASM (path-dep) + workspace packages
npm run build        # compiles harness TS to dist/
```

The harness entry point lands at `tools/mainnet-validate/harness/dist/main.js`. WASM artifacts at `external/sigma-rust/bindings/ergo-lib-wasm/pkg-nodejs/`.

`npm test` covers REST clients, WASM oracle wrapper, bundle assembler, validation passes, and a mock-REST integration walk h=2..h=10.

## Run

The mainnet examples use node port `9052` and indexer port `9054`. The testnet fixture scripts use node port `9053`. Give each walk its own checkpoint and error-report paths.

```bash
WALK=tools/mainnet-validate/walks/oracle-2-100   # a fresh directory per walk
mkdir -p "$WALK"
node tools/mainnet-validate/harness/dist/main.js \
  --node-url http://localhost:9052 \
  --indexer-url http://localhost:9054 \
  --checkpoint-path "$WALK/checkpoint.json" \
  --error-report-path "$WALK/error-report.json" \
  --start-height 2 \
  --max-height 100
```

A fresh `--checkpoint-path` starts a new walk. To continue a walk with the same build and settings, run the same command without `--start-height`.

The ids-and-parse-only mode (`--mode ids`) evaluates no script: it checks each transaction id and each output box against the chain's. It requires a degrade census (`--census`), the output trees expected to degrade, one justified entry each, and starts at h=1:

```bash
WALK=tools/mainnet-validate/walks/ids-1-tip
mkdir -p "$WALK"
printf '%s\n' '[{"height":545684,"txIndex":1,"outputIndex":0,"reason":"burn box: rule 1001"}]' > "$WALK/census-expected.json"
nice -n 15 node tools/mainnet-validate/harness/dist/main.js \
  --node-url http://localhost:9052 --indexer-url http://localhost:9054 \
  --checkpoint-path "$WALK/checkpoint.json" --error-report-path "$WALK/error-report.json" \
  --mode ids --census "$WALK/census-expected.json" --start-height 1
```

The standard checkpoint and error-report names and their lock files are git-ignored; census files (`census-expected.json`, `*.observed.jsonl`) are not git-ignored, so keep them outside tracked paths or in an untracked walk directory.

Defaults assume invocation from the repo root.

| Flag | Required? | Default | Purpose |
|---|---|---|---|
| `--node-url URL` | no | `http://localhost:9052` | ergo-node REST surface |
| `--indexer-url URL` | no | `http://localhost:9054` | indexer addon REST surface |
| `--checkpoint-path PATH` | no | `./tools/mainnet-validate/checkpoint.json` | one walk's resume state, with its `--mode` and `--census`; a checkpoint is only ever continued, never replaced (see "Resume semantics") |
| `--error-report-path PATH` | no | `./tools/mainnet-validate/error-report.json` | structured halt report |
| `--network mainnet\|testnet` | no | `mainnet` | network identifier |
| `--mode oracle\|lib\|ids` | no | `oracle` | per-tx validator: `oracle` evaluates each input and compares its cost with the WASM oracle's; `lib` runs `@ergots/transaction`'s `validateStateful`; `ids` evaluates no script and checks each transaction id and output box against the chain's (spec 2026-09-28 §12) |
| `--census PATH` | with `--mode ids` | none | degrade census: a JSON array of `{height, txIndex, outputIndex, reason}`, one per output tree expected to degrade to an unparsed tree; halts on a degrade it does not list, on a listed degrade that does not happen, and on a listed position the block at that height does not have; every observed degrade is appended once to `PATH.observed.jsonl`. The only degrade detector in ids mode, so that mode requires it |
| `--start-height N` | no | resume from the checkpoint; with none, h=1 (`--mode ids`) or h=2 (oracle, lib) | start a new walk at N. Refused when a checkpoint already exists at `--checkpoint-path`: pass a fresh path. The ids mode runs from h=1 (the indexer client serves the genesis-state boxes) |
| `--max-height M` | no | tip | end-of-walk cap |
| `--sleep-ms N` | no | `0` | rate-limit pause between blocks |

Completing the requested range clears the error report and exits with code 0. The checkpoint records `tipReachedAt` when the last validated block is at the node tip observed at startup. A height cap below that tip leaves the field absent.

### Migration from the pre-REST harness

If you previously ran the shim-based harness, **delete any pre-REST checkpoint** before the first REST run:

```bash
rm -f tools/mainnet-validate/checkpoint.json
```

The harness REJECTS pre-REST checkpoints loudly (per spec §8) — they have `shimPath`/`storePath` fields that the new architecture does not understand. The harness exits with a clear error on startup if it detects either field in the checkpoint file.

## Interpreting halts

The harness halts on the **first** divergence and writes a structured `error-report.json`. It does not retry, skip, or aggregate — every halt is load-bearing.

### What lands in `error-report.json`

```jsonc
{
  "timestamp": "2026-05-24T15:31:14.020Z",
  "firstHeight": 2,
  "height": 3849,
  "phase": "output-roundtrip",          // see "phase classes" below
  "errorClass": "HarnessError",
  "errorCode": "byte-roundtrip-mismatch",
  "message": "...",
  "stack": "...",                       // diagnostic; safe to ignore
  "location": {
    "txIndex": 0,
    "txId": "...",
    "outputIndex": 0,
    "ergoTreeHex": "00..."
  },
  "bundleExcerpt": {
    "headerHex": "..."                  // hex of the failing block's header
  }
}
```

### Phase classes

| `phase` | Source | Typical `errorCode` values |
|---|---|---|
| `header` | `validate-block.ts` header pass | `byte-roundtrip-mismatch`, `autolykos-v2-verify-false`, `v1-header-after-v2-activation`, `parent-link-mismatch` |
| `output-roundtrip` | `validate-block.ts` per-output pass (the box re-serialized as the JVM does, its tree re-encoded under the box rules, against the chain's box bytes, which hash to the box id) | `byte-roundtrip-mismatch`, `tree-version-derivation-failed`, `sbox-parse-failed`, `box-serialize-failed` |
| `census` | `degrade-census.ts`, from the per-output pass (`--census`) | `census-unexpected-degrade`, `census-expected-degrade-missing`, `census-expected-position-missing`, `census-log-write-failed` (at startup, stderr only: `census-dir-unwritable`, `census-file-unreadable`, `census-file-malformed`) |
| `ids` | `validate-tx-ids.ts` (`--mode ids`) | `tx-id-mismatch`, `output-count-mismatch`, `output-bytes-mismatch`, `ids-tx-bytes-missing`, `ids-parse-failed`, `ids-tx-id-failed`, `ids-output-serialize-failed` |
| `lib-validate` | `validate-tx-lib.ts` (`--mode lib`) | `lib-tx-bytes-missing`, `lib-parse-failed`, `lib-deps-failed`, `lib-validate-rejected` |
| `evaluate` | `validate-tx.ts` evaluate pass | per-`EvalError` code (see `facts/ergoscript-eval.md`) |
| `evaluate-cost` | `validate-tx.ts` cost-equivalence sub-step | `cost-drift`, `cost-overflow` |
| `evaluate-oracle-mismatch` | `validate-tx.ts` cost-equivalence | `ours-succeeded-oracle-errored`, `ours-errored-oracle-succeeded` |
| `verify-signature` | `validate-tx.ts` verifier pass | per-`VerifyError` code |
| `node-rest` | `NodeClient` REST failures | `block-not-found`, `block-pruned`, `fragments-not-available`, `fragments-malformed`, `node-internal-error`, `network-error`, `unexpected-status` |
| `indexer-rest` | `IndexerClient` REST failures | `box-not-found`, `box-hash-mismatch`, `indexer-internal-error`, `network-error`, `unexpected-status` |
| `wasm-oracle` | `WasmCostOracle` failures | `wasm-not-loaded`, `wasm-call-threw`, `jit-cost-overflow` |

### Two halt-vs-error distinctions

- **Validation halts write `error-report.json`.** Caught around `NodeClient.getBlock` and `validateBlock` in the per-block try blocks; the report's `phase` field tells you which side surfaced the divergence.
- **Startup halts write stderr only — no sidecar.** Failures BEFORE the per-block walk loop (WASM load failure, `getTipHeight` failure, `readCheckpoint` parse error, rejected pre-REST checkpoint, malformed `--census` file) are operational and surface to stderr without a structured report. If you don't see an `error-report.json` after a halt, check stderr.

### Triage flow

1. Read `error-report.json`. The `phase` + `errorCode` pair is the dispatch axis.
2. If `phase: node-rest` with `errorCode: block-not-found` or `block-pruned`: the node doesn't have the block or validation fragments at that height. Verify the node is running with full-archive storage and the `validation-fragments` endpoint is enabled.
3. If `phase: indexer-rest` with `errorCode: box-not-found` (or `indexer-internal-error`/500 on the box-bytes endpoint): the indexer couldn't serve a box's bytes. Expected for the 3 genesis-state boxes (emission, no_premine, founders) — those have a hardcoded fallback in `IndexerClient`. Otherwise the indexer genuinely cannot serve that box, in one of two ways: (a) it is not fully synced; or (b) the box belongs to a **legacy reorg-orphan gap** — a pre-v0.6.6 block the indexer indexed as an *orphan* (vs the canonical block at that height), so a box created intra-block on the canonical side was never indexed. Class (b) is **not** an `@ergots/*` bug — it is node/indexer data state, and the harness has no way to reconstruct the box (it keeps no UTXO/box→creating-block index, and box-by-id 404s on the node too). Fix is node-side: truncate the indexer below the affected height and re-index forward canonical. Capture the box id + height and route to the node/indexer maintainer. (Two occurred this campaign, both fixed by truncate+reindex: h≈1,767,449 and h≈1,781,017.)
4. If `phase: header`/`output-roundtrip`/`evaluate`/`verify-signature`: the divergence is in the `@ergots/*` library. Cross-reference the `errorCode` against the per-package facts file; reproduce by feeding the `bundleExcerpt.headerHex` (and the indexed `location`) into a unit fixture.
5. If `phase: evaluate-cost` with `errorCode: cost-drift`: our TS evaluator and sigma-rust agree the input succeeded but disagree on cost. The `evaluateCost.{expected, actual, delta}` payload tells you the magnitude + direction (positive `delta` ⇒ ours undercharged, negative ⇒ ours overcharged). Reproduce by extracting `(ergoTreeHex, spentBoxId, ...)` from `location` into a per-arm fixture under `packages/ergoscript/test/eval/`; source-read the relevant sigma-rust arms for the actual charge.
6. If `phase: evaluate-cost` with `errorCode: cost-overflow`: oracle cost exceeded `Number.MAX_SAFE_INTEGER` (defensive guard; not expected on mainnet). Indicates an integration bug, not a chain divergence.
7. If `phase: evaluate-oracle-mismatch`: our eval and sigma-rust disagree on success/failure. `errorCode: ours-succeeded-oracle-errored` means we accept a tree sigma-rust rejects; `errorCode: ours-errored-oracle-succeeded` means we reject a tree sigma-rust accepts. The `oracleError` / `ourError` / `ourEvaluateCost` fields tell you what each side did. Both directions are bugs in the library; reproduce as in step 5.
8. If `phase: wasm-oracle` with `errorCode: wasm-call-threw`: the WASM oracle threw during cost evaluation. Usually WASM heap exhaustion (`memory access out of bounds`) — see Known limits; restart the process (checkpoint resumes) and re-run. The chunked restart loop absorbs this automatically.
9. Resume a walk with the same build by omitting `--start-height`. The first block retried is `lastValidatedHeight + 1`. To test a different build from a specific height, use `--start-height N` with a fresh `--checkpoint-path`.

### Resume semantics edge cases

- A checkpoint records the original `firstHeight`, Git commit, SHA-256 build digest, node URL, mode and absolute census path (if used). Resume requires a match for the build, node URL, mode and census path. The digest covers the harness, the four workspace library builds (`scorex`, `avltree`, `ergoscript`, `transaction`), and the installed WASM files in oracle mode. A checkpoint without a required field produces a startup error. Use a fresh checkpoint path for a different build or walk.
- Each run creates exclusive `.lock` files next to its checkpoint, error report and census observation log (if used). A run releases its locks when it finishes. If a process terminates abruptly, confirm it has exited before removing any locks it left.
- An ids walk with its census, from h=1 on its own checkpoint, then its resume:

  ```bash
  node tools/mainnet-validate/harness/dist/main.js --node-url URL --indexer-url URL \
    --checkpoint-path WALK/checkpoint.json --error-report-path WALK/error-report.json \
    --mode ids --census WALK/census-expected.json --start-height 1
  # resume with the same build and census path, omitting --start-height 1
  ```
- The package version strings are diagnostic. Changes to the Git commit or build digest require a fresh checkpoint.
- `--max-height M` past the node's reported tip at startup clamps to the tip — the harness will not wait for new blocks to be mined.

### Cost accounting

Lib mode gives each transaction the block budget left after the preceding transactions. It subtracts the block-unit cost returned by `validateStateful`, including storage-rent and substitution charges.

Oracle mode loads the pinned WASM build, limits each input to the full block budget (ignoring the remaining budget across transactions), and compares the evaluator's raw per-input JIT cost with the binding's result. It skips script evaluation for spends that pass its storage-rent check. Ids mode evaluates no script. Lib and ids modes run without the WASM binding.

## Tuning the rate limit

Per-block work is dominated by sigma-protocol verification at high heights (mainnet's later blocks carry transactions with substantial `SigmaBoolean` walks), plus M parallel indexer box fetches (M = box-ref count per block). At depth the walk is **I/O-bound on node/indexer store reads** (disk, not CPU); observed sustained throughput is ~5–10 blocks/s on a workstation. Two ways to throttle:

- **In-harness:** `--sleep-ms N` adds an `await sleep(N)` between blocks. Cheap; the timer fires inside the same event loop tick that just finished `validateBlock`, so it's a soft cap.
- **OS-level:** For long unattended walks:

```bash
# Lower CPU + IO priority:
nice -n 19 ionice -c idle node tools/mainnet-validate/harness/dist/main.js \
  --node-url http://localhost:9052 \
  --indexer-url http://localhost:9054

# Or hard-cap CPU% (Linux):
cpulimit -l 50 -p $(pgrep -f 'node.*main.js') &
```

## Current status: full mainnet walk complete — h=2 → tip

The harness has validated the mainnet chain from h=2 through to the **tip** (h=1,797,470 as
of 2026-05-31) with **zero unhandled halts** — every tx-input's JIT cost compared
byte-for-byte against the sigma-rust WASM oracle, alongside clean header /
output-roundtrip / evaluate / verify-signature passes. Reaching tip without an unhandled
divergence was the campaign goal. The walk surfaced and fixed 31 divergences (iters 1–31)
plus the JVM-alignment lockstep — per-iter history in `findings/iter-*.md` and
`findings/overnight-*.md`.

It is a pure-TypeScript REST client (per spec
`docs/specs/2026-05-24-ergoscript-2j-rest-design.md`):

- Fetches block data from the node REST at `:9052` (validation-fragments endpoint) + indexer REST at `:9054/api/v1` (boxes/{id}/bytes endpoint).
- Uses `ergo-lib-wasm-nodejs` (built locally from `external/sigma-rust/`) solely as the cost oracle; per-input `oracleCost = ctx.jit_cost_value()` post-`reduce_to_crypto`.
- Hardcodes the 3 mainnet genesis-state boxes (emission, no_premine, founders) as a fallback in `IndexerClient` since the indexer cannot index them (they are not transaction outputs).
- Long walks run under a chunked restart loop (~125-block chunks under `nice`) that auto-respawns on WASM OOM + transient REST errors and halts on the first validation divergence.

Per-block flow:
1. `GET /blocks/at/{h}` (node) → headerId
2. `GET /blocks/{id}` (node) → block JSON
3. `GET /blocks/{id}/validation-fragments` (node) → headerBytes + parameters + signingMessages
4. M parallel `GET /api/v1/boxes/{box_id}/bytes` (indexer) — M = inputs + data-inputs + outputs in the block
5. WasmCostOracle per-tx call → per-input oracleCost / oracleSucceeded / oracleError
6. validateBlock (header / output-roundtrip / evaluate / verify-signature / cost-equivalence) — halt on first divergence

## Known limits

- **WASM memory growth.** `compute_tx_oracle_costs` eventually hits `memory access out of bounds` from WASM heap fragmentation. The ceiling is **depth-dependent** — thousands of blocks on the sparse early chain, but only ~600–1,500 on dense later blocks (allocator state, not raw budget). Fresh process restart resolves it; checkpoint resume continues from the next height. The standard operating mode wraps the harness in a chunked restart loop (~125-block chunks) that respawns on OOM — the checkpoint persists progress across restarts. Not a consensus bug; pure WASM heap exhaustion.
- **h=1 deferred in the oracle and lib modes.** Their walks start at h=2 by default. h=1 validation requires special-casing the 3 genesis-state boxes' creation context (they have no creating tx); see spec §11 for the follow-up. The ids mode starts at h=1: it evaluates no script, and the indexer client serves the three genesis-state boxes (walked live from h=1).
- **No continuous mode.** The harness exits when it reaches `--max-height` (or the node's reported tip at startup). It does NOT poll for new blocks. Re-running picks up from the checkpoint.
- **No retries beyond the REST client's per-call retry policy** (3 attempts with 250/500/1000ms backoff, 30s timeout per call). A persistent REST failure halts the walk.
- **No per-block parallelism.** Sequential block walk; cleaner halt semantics. The within-block parallelism is bounded to 64 concurrent indexer box fetches.
- **Pre-REST checkpoints rejected.** Any `checkpoint.json` with `shimPath`/`storePath` fields fails loudly on startup; delete the file, or pass a fresh `--checkpoint-path`.

## References

- Design spec: [`docs/specs/2026-05-24-ergoscript-2j-rest-design.md`](../../docs/specs/2026-05-24-ergoscript-2j-rest-design.md)
- Plan: [`PLAN-2j-rest.md`](../../PLAN-2j-rest.md) at the repo root
- Project conventions: [`CLAUDE.md`](../../CLAUDE.md) at the repo root
- Library facts:
  - [`facts/scorex.md`](../../facts/scorex.md), [`facts/nipopow.md`](../../facts/nipopow.md), [`facts/avltree.md`](../../facts/avltree.md), [`facts/ergoscript.md`](../../facts/ergoscript.md)
- Reference implementations (consensus oracles):
  - `~/projects/ergo-node-rust/` (consensus pipeline + REST endpoints)
  - `~/projects/ergots/external/sigma-rust/` (parser + evaluator + verifier reference; integration/ergots branch carries our WASM binding addition)
