/**
 * Mainnet-validate harness entry point (PLAN-2j-rest.md T12).
 *
 * Orchestrates a per-block validation walk against an ergo-node REST
 * surface + an indexer REST surface, with a WASM cost-oracle for
 * cost-equivalence comparisons. Reuses the validation pipeline
 * (validateBlock + validate-tx) verbatim from the pre-REST architecture;
 * only the data-fetch path is replaced.
 *
 * Per-block flow:
 *   1. assembler.assemble(h, rollingHeadersJson) — composes a
 *      BlockBundle from node REST fragments + indexer-served box bytes
 *      + WASM cost-oracle results.
 *   2. validateBlock(bundle, walkerState, treeVersionFn, txValidator, census)
 *      — runs the header and output-roundtrip passes (each output box
 *      re-serialized against the chain's box bytes, and its tree checked
 *      against the degrade census, when `--census` is given), then the
 *      per-tx pass of the `--mode`: evaluate + verify-signature (oracle),
 *      `validateStateful` (lib), or the tx and output box ids (ids).
 *   3. Update + persist checkpoint; advance the rolling-headers window.
 *
 * The walk loop is straight-line — no retries, no skip-and-continue,
 * no per-block parallelism. Halt on the first failure.
 *
 * # On the `treeVersionFn` we inject into `validateBlock`
 *
 * We pass the ergo node's version, 3 (`topLevelTreeVersion`). Per
 * `validate-block.ts` `# treeVersionFn injection` doc, the JVM reads a box's
 * registers under the enclosing context, not the box tree's version, and a
 * node reads a block's transactions under (3, 3) since 6.0; the version
 * decides the registers' type reads.
 *
 * # Rolling-headers JSON propagation
 *
 * The WASM oracle's `computeTxOracleCosts` takes
 * `rollingHeadersJson: string[]` — up to 10 newest-first preceding-
 * header JSON strings. The main loop maintains this rolling array as
 * the walk progresses, sourcing each new entry from
 * `currentBundle.headerJson` (populated by BundleAssembler from the
 * node's `/blocks/{id}.header` JSON).
 *
 * On resume from a mid-chain checkpoint, the rolling-headers-JSON array
 * starts empty. The first ~10 blocks of the walk have a shorter window
 * than ideal, but the WASM oracle pads the rolling collection with the
 * current header when short (matches the prior shim's defensive
 * pattern in `cost_oracle.rs:194-200`), so cost-oracle results remain
 * sound. After 10 blocks the window is full and accurate.
 *
 * # Why the walker-state rebuild fetches headers via node REST
 *
 * For resume from h > 1 we deserialise headers via NodeClient's
 * `/blocks/{id}/validation-fragments` endpoint, which returns the
 * canonical Scorex `headerBytes` (the same shape parsed by
 * `parseHeader`). We deliberately do NOT walk via getBlock — that
 * would re-fetch all the tx data we don't need for header
 * reconstruction.
 *
 * # Why we DON'T pad walker state with synthetic headers
 *
 * `validateTx` skips per-tx evaluation when `rollingHeaders.length <= 1`
 * (mirrors sigma-rust at height 1). For a resume mid-chain we always
 * have a full preceding window, so the skip branch is only relevant
 * to the genesis range (`startHeight ∈ {0, 1}`: the ids mode's default
 * start is h=1, while the oracle and lib modes default to h=2).
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseCliArgs, defaultStartHeight, USAGE, type CliArgs } from './cli.js';
import { NodeClient, NodeRestError } from './rest/node-client.js';
import { IndexerClient, IndexerRestError } from './rest/indexer-client.js';
import { BundleAssembler } from './bundle-assembler.js';
import type { BlockBundle } from './bundle-types.js';
import {
    readCheckpoint,
    writeCheckpoint,
    currentLibraryVersions,
    assertCheckpointUsable,
    type Checkpoint,
} from './checkpoint.js';
import {
    writeErrorReport,
    deleteErrorReport,
    type ErrorReport,
} from './error-report.js';
import { HarnessError, WasmCostOracleError } from './errors.js';
import { assertSameBuild, currentBuildIdentity, type BuildIdentity } from './build-identity.js';
import { lockWalkOutputs } from './walk-lock.js';
import {
    validateBlock,
    V2_ACTIVATION_HEIGHT_MAINNET,
    type WalkerState,
} from './validate-block.js';
import { validateTx } from './validate-tx.js';
import { validateTxLib } from './validate-tx-lib.js';
import { validateTxIds } from './validate-tx-ids.js';
import { DegradeCensus } from './degrade-census.js';
import {
    ByteReader,
    parseHeader,
    type Header,
} from '@ergots/scorex';

/**
 * Testnet v2-activation height. Sourced from ergo-node-rust's
 * `prompts/chain-voting-and-nipopow.md` line 46:
 *
 *   `pub version2_activation_height: u32,  // mainnet 417792, testnet 0 (not applicable)`
 *
 * Testnet was launched with Autolykos v2 from genesis, so the activation
 * gate trivially passes for any non-zero height. Setting the constant to
 * 0 turns `validateHeader`'s "V1 header at >= v2ActivationHeight" check
 * into "any V1 header rejected on testnet", which matches the JVM/Rust
 * semantics for a chain that never had V1 in the first place.
 */
export const V2_ACTIVATION_HEIGHT_TESTNET = 0;

/**
 * The number of rolling-window headers `validateTx` expects (the
 * `[Header; 10]` sigma-rust shape). Used by `rebuildWalkerState` to
 * size the pre-fetch loop.
 */
const ROLLING_WINDOW_SIZE = 10;

/**
 * The `treeVersion` an output box's registers are read at: the ergo node's,
 * which reads a block's transactions under (3, 3) since 6.0 (spec
 * docs/specs/2026-09-30-jvm-node-construction-design.md §4a), whatever the
 * box's own tree version.
 */
function topLevelTreeVersion(): number {
    return 3;
}

/**
 * Compare two `libraryVersions` records for exact equality. Used for the
 * resume-time version-mismatch warning (Open item #2: warn, don't fail).
 */
function versionsMatch(
    a: Checkpoint['libraryVersions'],
    b: Checkpoint['libraryVersions'],
): boolean {
    return (
        a.scorex === b.scorex &&
        a.nipopow === b.nipopow &&
        a.avltree === b.avltree &&
        a.ergoscript === b.ergoscript
    );
}

/** Hex-decode helper for header-id strings returned by the node REST API. */
function hexDecode(s: string): Uint8Array {
    const out = new Uint8Array(s.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

/**
 * Resume helper: fetch the 10 headers immediately preceding `startHeight`
 * and assemble a `WalkerState` ready for `validateBlock(startHeight)`.
 *
 * Behaviour:
 *   - If `startHeight <= 2`: return a fresh-empty `WalkerState`. A new
 *     walk starts at h=1 (ids) or h=2 (oracle, lib) by default
 *     (`defaultStartHeight`), so this is the common fresh-run case.
 *     `validateHeader`'s parent-link check skips when `lastHeader === null`.
 *   - Otherwise: fetch headers from `max(2, startHeight - 10)` up to
 *     `startHeight - 1` via the node REST API. For each height, look
 *     up the canonical header id via `getHeaderIdsAtHeight`, then read
 *     the Scorex-encoded header bytes from
 *     `getValidationFragments(headerId).headerBytes`. The resulting
 *     list is reversed to most-recent-first (the walker-state
 *     convention).
 *
 * Throws if any node call fails; the caller (`main`) is responsible for
 * surfacing the failure to the operator. We deliberately do NOT write
 * an error-report here — resume failures are operational (wrong
 * --node-url, node not running) rather than chain-validation findings.
 */
export interface RebuildResult {
    state: WalkerState;
    /**
     * Newest-first bytes of the same up-to-10 preceding headers stored in
     * `state.rollingHeaders`. Used to seed the WASM oracle's
     * `rollingHeaderBytes` so its `ctx.headers` matches what our evaluator
     * sees via `walkerState.rollingHeaders`. Without this seeding (and
     * starting `rollingHeaderBytes = []`), the oracle's `compute_tx_oracle_costs`
     * pads with the current block header × 10, producing divergent
     * `Context.headers` and silent cost-drift on any script that reads
     * `CONTEXT.headers(i)` for `i >= 1`. Found at h=680,341 iter-12.
     */
    initialRollingHeaderBytes: Uint8Array[];
}

export async function rebuildWalkerState(
    node: NodeClient,
    startHeight: number,
    network: 'mainnet' | 'testnet',
): Promise<RebuildResult> {
    const v2ActivationHeight =
        network === 'mainnet'
            ? V2_ACTIVATION_HEIGHT_MAINNET
            : V2_ACTIVATION_HEIGHT_TESTNET;

    if (startHeight <= 2) {
        return {
            state: {
                lastHeader: null,
                rollingHeaders: [],
                network,
                v2ActivationHeight,
            },
            initialRollingHeaderBytes: [],
        };
    }

    const firstHeight = Math.max(2, startHeight - ROLLING_WINDOW_SIZE);
    const lastHeight = startHeight - 1;

    // Fetch oldest-first so we can simply reverse() at the end. Sequential
    // by necessity — keep-alive amortizes connection cost, and resume is
    // a one-time cost per harness invocation.
    const ascending: Header[] = [];
    const ascendingBytes: Uint8Array[] = [];
    for (let h = firstHeight; h <= lastHeight; h++) {
        const ids = await node.getHeaderIdsAtHeight(h);
        if (ids.length === 0) {
            throw new Error(`no header at height ${h} during walker-state rebuild`);
        }
        const headerId = ids[0]!;
        const fragments = await node.getValidationFragments(headerId);
        const headerBytes = hexDecode(fragments.headerBytes);
        const header = parseHeader(new ByteReader(headerBytes));
        ascending.push(header);
        ascendingBytes.push(headerBytes);
    }

    // WalkerState convention: rollingHeaders is most-recent-first
    // (index 0 = lastHeader). Reverse the ascending fetch order.
    const rollingHeaders = ascending.slice().reverse();
    const initialRollingHeaderBytes = ascendingBytes.slice().reverse();
    const lastHeader = rollingHeaders[0] ?? null;

    return {
        state: {
            lastHeader,
            rollingHeaders,
            network,
            v2ActivationHeight,
        },
        initialRollingHeaderBytes,
    };
}

/**
 * Build an `ErrorReport` from an exception caught around
 * `assembler.assemble` or `validateBlock`. Discriminates on instanceof
 * to produce the most informative `phase` + `errorCode` available.
 *
 * `bundle` may be `undefined` when the assembler call itself failed (no
 * bundle to excerpt). In that case `bundleExcerpt` is left empty.
 */
export function classifyError(
    err: unknown,
    height: number,
    bundle: BlockBundle | undefined,
    firstHeight: number,
): ErrorReport {
    const timestamp = new Date().toISOString();
    const bundleExcerpt: ErrorReport['bundleExcerpt'] = {};
    if (bundle !== undefined) {
        bundleExcerpt.headerHex = bytesToHex(bundle.headerBytes);
    }

    if (err instanceof HarnessError) {
        const out: ErrorReport = {
            timestamp,
            height, firstHeight,
            phase: err.phase,
            errorClass: err.name,
            errorCode: err.code,
            message: err.message,
            location: err.location ?? {},
            bundleExcerpt,
        };
        if (err.stack !== undefined) {
            out.stack = err.stack;
        }
        // Phase 2j-a structured payload — flatten the HarnessError's
        // cost-equivalence fields into the top-level ErrorReport keys
        // per spec lines 146-177. Only `evaluate-cost` and
        // `evaluate-oracle-mismatch` halts populate these; everything
        // else leaves them `undefined`.
        if (err.evaluateCost !== undefined) {
            out.evaluateCost = err.evaluateCost;
        }
        if (err.oracleError !== undefined) {
            out.oracleError = err.oracleError;
        }
        if (err.ourError !== undefined) {
            out.ourError = err.ourError;
        }
        if (err.ourEvaluateCost !== undefined) {
            out.ourEvaluateCost = err.ourEvaluateCost;
        }
        return out;
    }

    if (err instanceof NodeRestError) {
        const out: ErrorReport = {
            timestamp,
            height, firstHeight,
            phase: 'node-rest',
            errorClass: err.name,
            errorCode: err.code,
            message: err.message,
            location: {},
            bundleExcerpt,
        };
        if (err.stack !== undefined) {
            out.stack = err.stack;
        }
        return out;
    }

    if (err instanceof IndexerRestError) {
        const out: ErrorReport = {
            timestamp,
            height, firstHeight,
            phase: 'indexer-rest',
            errorClass: err.name,
            errorCode: err.code,
            message: err.message,
            location: {},
            bundleExcerpt,
        };
        if (err.stack !== undefined) {
            out.stack = err.stack;
        }
        return out;
    }

    if (err instanceof WasmCostOracleError) {
        const out: ErrorReport = {
            timestamp,
            height, firstHeight,
            phase: 'wasm-oracle',
            errorClass: err.name,
            errorCode: err.code,
            message: err.message,
            location: {},
            bundleExcerpt,
        };
        if (err.stack !== undefined) {
            out.stack = err.stack;
        }
        return out;
    }

    // Generic fallback — anything else (TypeError from re-key layer,
    // unhandled assertion, etc.) is bucketed as `phase: 'node-rest'` by
    // elimination: assemble() drives all three of node REST + indexer
    // REST + WASM oracle, and a non-classed throw most likely surfaced
    // from one of those paths.
    const errorClass = err instanceof Error ? err.constructor.name : 'Error';
    const message =
        err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : JSON.stringify(err);
    const out: ErrorReport = {
        timestamp,
        height, firstHeight,
        phase: 'node-rest',
        errorClass,
        message,
        location: {},
        bundleExcerpt,
    };
    if (err instanceof Error && err.stack !== undefined) {
        out.stack = err.stack;
    }
    return out;
}

/**
 * Update an in-flight checkpoint to reflect successful validation of
 * `bundle`. Mutates in place to keep the per-block hot path allocation-
 * free.
 *
 * `elapsedMs` is recomputed from the original `startedAt` so a
 * mid-run pause (operator hits Ctrl+C, fixes a flag, resumes) doesn't
 * double-count time across runs — each new run gets its own
 * `startedAt` via `createInitialCheckpoint`.
 */
export function updateCheckpointStats(
    checkpoint: Checkpoint,
    bundle: BlockBundle,
): void {
    checkpoint.stats.totalBlocks += 1;
    checkpoint.stats.totalTxs += bundle.transactions.length;
    let boxes = 0;
    let spends = 0;
    for (const tx of bundle.transactions) {
        boxes += tx.outputs.length;
        spends += tx.inputs.length;
    }
    checkpoint.stats.totalBoxesValidated += boxes;
    checkpoint.stats.totalSpendsValidated += spends;
    checkpoint.lastValidatedHeight = bundle.height;
    checkpoint.lastValidatedAt = new Date().toISOString();
    const startedAtMs = Date.parse(checkpoint.stats.startedAt);
    if (!Number.isNaN(startedAtMs)) {
        checkpoint.stats.elapsedMs = Date.now() - startedAtMs;
    }
}

/**
 * Build the initial in-memory checkpoint for a new walk: no checkpoint on
 * disk at `--checkpoint-path` (`assertCheckpointUsable` refuses to replace
 * one). It records the walk's mode and census (`census`: the expected file
 * as an absolute path, or `null`), which every resume must keep.
 *
 * `lastValidatedHeight` is set to `startHeight - 1` so the resume math
 * (`startHeight = checkpoint.lastValidatedHeight + 1`) round-trips
 * correctly on a subsequent invocation without `--start-height`.
 */
function createInitialCheckpoint(
    args: CliArgs,
    census: string | null,
    startHeight: number,
    tipHeight: number,
    buildIdentity: BuildIdentity,
): Checkpoint {
    const now = new Date().toISOString();
    return {
        firstHeight: startHeight,
        lastValidatedHeight: startHeight - 1,
        tipHeightAtStart: tipHeight,
        lastValidatedAt: now,
        nodeUrl: args.nodeUrl,
        indexerUrl: args.indexerUrl,
        buildIdentity,
        libraryVersions: currentLibraryVersions(),
        stats: {
            totalBlocks: 0,
            totalTxs: 0,
            totalBoxesValidated: 0,
            totalSpendsValidated: 0,
            startedAt: now,
            elapsedMs: 0,
        },
        mode: args.mode,
        census,
    };
}

/** Hex-encode a `Uint8Array` for `ErrorReport.bundleExcerpt.headerHex`. */
function bytesToHex(bytes: Uint8Array): string {
    let s = '';
    for (let i = 0; i < bytes.length; i++) {
        s += bytes[i]!.toString(16).padStart(2, '0');
    }
    return s;
}

/** Async sleep helper. */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Main walk loop. Returns the process exit code; the entry point at
 * the bottom of this file calls `process.exit(code)` on the resolved
 * value.
 */
export async function main(argv: readonly string[]): Promise<number> {
    let args: CliArgs;
    try {
        args = parseCliArgs(argv);
    } catch (err) {
        process.stderr.write(
            `error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.stderr.write(USAGE);
        return 2;
    }

    let node: NodeClient | undefined;
    let indexer: IndexerClient | undefined;
    let unlock: (() => void) | undefined;
    const signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
    try {
        const censusPath = args.census !== undefined ? resolve(args.census) : null;
        const census = censusPath !== null ? new DegradeCensus(censusPath) : undefined;
        const outputs = [args.checkpointPath, args.errorReportPath];
        if (censusPath !== null) outputs.push(censusPath + '.observed.jsonl');
        unlock = lockWalkOutputs(outputs);
        const signals: NodeJS.Signals[] = process.platform === 'win32'
            ? ['SIGINT', 'SIGTERM']
            : ['SIGINT', 'SIGTERM', 'SIGHUP'];
        for (const sig of signals) {
            const onSignal = () => {
                unlock?.();
                process.off(sig, onSignal);
                if (process.platform === 'win32') {
                    process.exit(sig === 'SIGINT' ? 130 : 143);
                } else {
                    process.kill(process.pid, sig);
                }
            };
            signalHandlers.push([sig, onSignal]);
            process.on(sig, onSignal);
        }

        const existingCheckpoint = readCheckpoint(args.checkpointPath);
        assertCheckpointUsable(existingCheckpoint, args.checkpointPath, {
            mode: args.mode,
            census: censusPath,
            startHeight: args.startHeight,
            nodeUrl: args.nodeUrl,
        });
        const buildIdentity = currentBuildIdentity(args.mode);
        if (existingCheckpoint !== null) assertSameBuild(existingCheckpoint.buildIdentity, buildIdentity);

        const oracle = args.mode === 'oracle'
            ? await (await import('./wasm-oracle.js')).WasmCostOracle.init()
            : null;
        node = new NodeClient(args.nodeUrl);
        indexer = new IndexerClient(args.indexerUrl);
        const assembler = new BundleAssembler(node, indexer, oracle, args.network);
        const txValidator =
            args.mode === 'lib' ? validateTxLib : args.mode === 'ids' ? validateTxIds : validateTx;
        const tipHeight = (await node.getInfo()).fullHeight;

        if (existingCheckpoint?.tipReachedAt !== undefined && existingCheckpoint.lastValidatedHeight !== tipHeight) {
            delete existingCheckpoint.tipReachedAt;
            existingCheckpoint.tipHeightAtStart = tipHeight;
            writeCheckpoint(args.checkpointPath, existingCheckpoint);
        }

        // Step 3: resolve start/end heights. A new walk starts at
        // `--start-height`, or at the mode's default (`defaultStartHeight`:
        // h=1 in ids mode, h=2 otherwise); a resume continues its checkpoint.
        let startHeight: number;
        if (args.startHeight !== undefined) {
            startHeight = args.startHeight;
        } else if (existingCheckpoint !== null) {
            startHeight = existingCheckpoint.lastValidatedHeight + 1;
        } else {
            startHeight = defaultStartHeight(args.mode);
        }
        const requestedEnd = args.maxHeight ?? tipHeight;
        const endHeight = Math.min(requestedEnd, tipHeight);

        if (startHeight > endHeight) {
            // Nothing to do — already validated past the requested end (or
            // tip), or the operator supplied a degenerate range.
            process.stdout.write(
                `Nothing to do: startHeight=${startHeight} > endHeight=${endHeight} (tip=${tipHeight})\n`,
            );
            return 0;
        }

        // Step 4: package versions are diagnostic: a mismatch warns.
        // Only relevant when there IS an existing checkpoint.
        if (existingCheckpoint !== null) {
            const current = currentLibraryVersions();
            if (!versionsMatch(existingCheckpoint.libraryVersions, current)) {
                process.stderr.write(
                    'warning: library versions changed since last checkpoint; continuing anyway.\n',
                );
            }
        }

        const checkpoint: Checkpoint =
            existingCheckpoint ?? createInitialCheckpoint(args, censusPath, startHeight, tipHeight, buildIdentity);
        checkpoint.tipHeightAtStart = tipHeight;

        // Step 5: rebuild the rolling-window walker state.
        const { state: walkerState, initialRollingHeaderBytes } =
            await rebuildWalkerState(node, startHeight, args.network);

        // Rolling-headers BYTES window for the WASM oracle. Seeded from
        // `initialRollingHeaderBytes` (the bytes of the same headers stored
        // in `walkerState.rollingHeaders`) so the oracle's `ctx.headers`
        // matches our evaluator's view. Pre-iter-12 this was initialized
        // empty; the oracle padded with the current block header × 10,
        // producing divergent `Context.headers` and a silent cost-drift
        // on any script reading `CONTEXT.headers(i)` for `i >= 1`. Bytes
        // (not JSON) because `BlockHeader::from_json` cannot parse
        // Autolykos v2+ headers (null `powSolutions.d`/`w`); the binary
        // path via `sigma_parse_bytes` handles every chain version.
        let rollingHeaderBytes: Uint8Array[] = initialRollingHeaderBytes.slice();

        const censusNote = census !== undefined
            ? `${censusPath} (${census.expectedCount} expected)`
            : 'none';
        process.stdout.write(
            `Walking ${startHeight}..${endHeight} (tip=${tipHeight}, network=${args.network}, mode=${args.mode}, census=${censusNote})\n`,
        );
        // Heartbeat startup line — load-bearing for the 2j-b orchestrator's
        // tip-reach disambiguation: the `tip=` value here is what the loop
        // compares `checkpoint.lastValidatedHeight` against on harness exit 0.
        process.stdout.write(
            `[heartbeat] starting at h=${startHeight} (tip=${tipHeight})\n`,
        );

        // Step 6: per-block walk.
        let currentBundle: BlockBundle | undefined;
        // Heartbeat-tracking state (per main() invocation, not module-level).
        let hbLastHeight = startHeight;
        let hbLastWallMs = Date.now();
        const HB_BLOCK_CADENCE = 100;
        const MILESTONE_INTERVAL = 100000;
        for (let h = startHeight; h <= endHeight; h++) {
            if (args.sleepMs > 0) {
                await sleep(args.sleepMs);
            }

            // 6a: assemble bundle (node REST + indexer REST + WASM oracle).
            try {
                currentBundle = await assembler.assemble(h, rollingHeaderBytes);
            } catch (err) {
                const report = classifyError(err, h, undefined, checkpoint.firstHeight);
                writeErrorReport(args.errorReportPath, report);
                process.stderr.write(
                    `halt at height ${h} (REST/oracle): ${err instanceof Error ? err.message : String(err)}\n`,
                );
                process.stdout.write(
                    `[heartbeat] halt at h=${h} — phase=${report.phase} errorCode=${report.errorCode ?? '<none>'}\n`,
                );
                return 1;
            }

            // 6b: validate.
            try {
                validateBlock(currentBundle, walkerState, topLevelTreeVersion, txValidator, census);
            } catch (err) {
                const report = classifyError(err, h, currentBundle, checkpoint.firstHeight);
                writeErrorReport(args.errorReportPath, report);
                process.stderr.write(
                    `halt at height ${h} (validation): ${err instanceof Error ? err.message : String(err)}\n`,
                );
                process.stdout.write(
                    `[heartbeat] halt at h=${h} — phase=${report.phase} errorCode=${report.errorCode ?? '<none>'}\n`,
                );
                return 1;
            }

            // 6c: advance the rolling-headers-BYTES window for the next
            // block's WASM oracle call. Newest-first; cap at 10.
            rollingHeaderBytes.unshift(currentBundle.headerBytes);
            if (rollingHeaderBytes.length > ROLLING_WINDOW_SIZE) {
                rollingHeaderBytes = rollingHeaderBytes.slice(0, ROLLING_WINDOW_SIZE);
            }

            // 6d: update + persist checkpoint.
            updateCheckpointStats(checkpoint, currentBundle);
            if (h === tipHeight) checkpoint.tipReachedAt = checkpoint.lastValidatedAt;
            writeCheckpoint(args.checkpointPath, checkpoint);

            // 6e: heartbeat cadence — per HB_BLOCK_CADENCE successful blocks.
            if (h - hbLastHeight >= HB_BLOCK_CADENCE) {
                const now = Date.now();
                const blockSpan = h - hbLastHeight;
                const avgMsPerBlk = Math.round((now - hbLastWallMs) / blockSpan);
                const epoch = Math.floor(h / 1024);
                process.stdout.write(
                    `[heartbeat] h=${h} (epoch ${epoch}) — txs=${checkpoint.stats.totalTxs} boxes=${checkpoint.stats.totalBoxesValidated} spends=${checkpoint.stats.totalSpendsValidated} — avg=${avgMsPerBlk}ms/blk\n`,
                );
                hbLastHeight = h;
                hbLastWallMs = now;
            }

            // 6f: 100k-block milestone heartbeat (orchestrator schedules full
            // rewalk after this). Fires exactly once per crossing.
            if (
                Math.floor(h / MILESTONE_INTERVAL) >
                Math.floor((h - 1) / MILESTONE_INTERVAL) &&
                h >= MILESTONE_INTERVAL
            ) {
                process.stdout.write(
                    `[heartbeat] crossed h=${h} milestone — orchestrator will schedule full rewalk next iteration\n`,
                );
            }
        }

        // Clear any stale error-report from a prior failed run that this
        // successful walk has now superseded.
        deleteErrorReport(args.errorReportPath);
        if (endHeight === tipHeight) {
            process.stdout.write(`Tip reached at height ${endHeight}.\n`);
            process.stdout.write(`[heartbeat] tip reached at h=${endHeight}\n`);
        } else {
            process.stdout.write(`Max height reached at height ${endHeight} (tip=${tipHeight}).\n`);
        }
        return 0;
    } catch (err) {
        // Anything that escaped the per-block try blocks: setup failures
        // (readCheckpoint, currentLibraryVersions, rebuildWalkerState).
        // No error-report (no specific height); surface to stderr.
        process.stderr.write(
            `error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        if (err instanceof Error && err.stack !== undefined) {
            process.stderr.write(`${err.stack}\n`);
        }
        return 1;
    } finally {
        for (const [sig, handler] of signalHandlers) {
            process.off(sig, handler);
        }
        try {
            await Promise.all([node?.close(), indexer?.close()]);
        } finally {
            unlock?.();
        }
    }
}

// Only run the main loop when executed as a CLI (not when imported by
// unit tests). The argv check is the standard ESM-friendly test for
// "is this the entry module" — see node docs:
// https://nodejs.org/api/modules.html#module_module_main_module
const isMainModule = process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
    main(process.argv.slice(2)).then(
        (code) => {
            process.exit(code);
        },
        (err: unknown) => {
            process.stderr.write(
                `unhandled: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
            );
            process.exit(1);
        },
    );
}
