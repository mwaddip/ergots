/**
 * Per-block validation passes for the mainnet-validate harness.
 *
 * This module owns the harness's block-level validation phases. T8 adds the
 * header pass; T9 will add the output round-trip pass; the per-tx evaluate
 * + signature-verify passes live in `validate-tx.ts` (T10).
 *
 * The walk loop in `main.ts` (T11) drives the pipeline: for each block it
 * calls `validateHeader(bundle, state)`, then `validateOutputRoundtrips(...)`
 * (T9), then per-tx `validateTransaction(...)` (T10). Each function throws
 * `HarnessError` on the first detected mismatch — halt-on-first-failure is
 * the harness's contract.
 *
 * # Why a `WalkerState` instead of bare globals?
 *
 * Three pieces of cross-block state need to survive between `validateHeader`
 * calls:
 *
 *   1. `lastHeader` — the previous block's header, for parent-link checks.
 *   2. `rollingHeaders` — the most recent 10 headers, consumed by T10's
 *      `evaluate` pass as `ctx.headers` (ErgoScript exposes `CONTEXT.headers`
 *      to scripts, capped at 10 by sigma-rust).
 *   3. `network` + `v2ActivationHeight` — config constants that affect V1
 *      acceptance semantics; carried in state so the harness can be re-used
 *      against testnet by callers (no rebuild needed).
 *
 * Bundling them in a mutable state struct lets the walk loop pass one object
 * to every validation function without threading multiple parameters or
 * exposing module-level mutable globals (which break test isolation).
 *
 * # Why throw vs return a Result?
 *
 * The harness halts on the first failure — no aggregation, no recovery. A
 * thrown `HarnessError` is the JS-idiomatic shape for this: the walk loop
 * catches once at the top, builds an `ErrorReport`, writes the sidecar,
 * exits non-zero. A `Result<void, HarnessError>` return would be heavier
 * with no benefit (every caller would `if (result.err) throw`).
 */

import type { Header } from '@ergots/scorex';
import {
    ByteReader,
    ByteWriter,
    parseHeader,
    serializeHeader,
    verifyAutolykosV2,
    AutolykosV1NotSupportedError,
} from '@ergots/scorex';
import {
    parseSValue,
    serializeSValue,
    type SValue,
} from '@ergots/ergoscript';

import type { BlockBundle, TxBundle } from './bundle-types.js';
import type { DegradeCensus } from './degrade-census.js';
import { HarnessError } from './errors.js';
import { validateTx } from './validate-tx.js';

/**
 * Cross-block validation state. Mutated in-place by `validateHeader`.
 *
 * # Field semantics
 *
 *   - `lastHeader` is `null` only before the first block has validated;
 *     once any block has been processed it carries that block's parsed
 *     `Header` for the next call's parent-link check.
 *   - `rollingHeaders` is most-recent-first (index 0 = most recent), capped
 *     at 10 entries. Mirrors sigma-rust's `Context::headers` invariant; T10
 *     will pass this into `makeContext` for ergoscript evaluation.
 *   - `network` distinguishes mainnet from testnet — currently consumed
 *     only via `v2ActivationHeight`, but kept distinct so future tasks can
 *     dispatch network-specific config (e.g. NIP activation heights) on it
 *     without reshaping the state struct.
 *   - `v2ActivationHeight` is the block height at which the chain switches
 *     from Autolykos v1 to Autolykos v2. For mainnet it's 417792 (sourced
 *     from `@ergots/nipopow`'s `V2_ACTIVATION_HEIGHT_MAINNET` and matching
 *     sigma-rust's chain config). Carried in state — not hardcoded — so
 *     testnet runs can override it.
 */
export interface WalkerState {
    lastHeader: Header | null;
    rollingHeaders: Header[];
    network: 'mainnet' | 'testnet';
    v2ActivationHeight: number;
}

/**
 * Mainnet V2 activation height. Hard-coded here for harness convenience —
 * callers constructing a `WalkerState` for mainnet should set
 * `v2ActivationHeight: V2_ACTIVATION_HEIGHT_MAINNET`.
 *
 * Source: sigma-rust chain config — matched by `@ergots/nipopow`'s
 * `V2_ACTIVATION_HEIGHT_MAINNET`. Re-declared here (rather than imported
 * from nipopow) because the harness intentionally does not depend on
 * @ergots/nipopow.
 */
export const V2_ACTIVATION_HEIGHT_MAINNET = 417792;

const SECP256K1_PRIME = (1n << 256n) - (1n << 32n) - 977n;
const SECP256K1_SQRT_EXP = (SECP256K1_PRIME + 1n) / 4n;

/**
 * Decode and normalize a 33-byte secp256k1 header key (Ergo v6.0.8
 * `AutolykosSolution.scala:78-84,102-105`; sigma-state v6.0.7
 * `GroupElementSerializer.scala:20-41`): tag 0 normalizes to 33 zero bytes
 * (canonical infinity); tags 2 and 3 must lie on `y^2 = x^3 + 7 (mod p)`.
 */
export function decodeNodeHeaderPoint(bytes: Uint8Array, field: 'minerPk' | 'powOnetimePk'): Uint8Array {
    const tag = bytes[0];
    if (tag === 0) return new Uint8Array(bytes.length);
    if (tag !== 2 && tag !== 3) {
        throw new Error(`${field}: invalid compressed point tag ${tag}`);
    }
    let x = 0n;
    for (const byte of bytes.subarray(1)) {
        x = (x << 8n) | BigInt(byte);
    }
    if (x >= SECP256K1_PRIME) {
        throw new Error(`${field}: x coordinate is outside the secp256k1 field`);
    }
    const rhs = (x * x * x + 7n) % SECP256K1_PRIME;
    let y = 1n;
    let power = rhs;
    for (let exp = SECP256K1_SQRT_EXP; exp > 0n; exp >>= 1n) {
        if ((exp & 1n) === 1n) y = (y * power) % SECP256K1_PRIME;
        power = (power * power) % SECP256K1_PRIME;
    }
    if ((y * y) % SECP256K1_PRIME !== rhs) {
        throw new Error(`${field}: compressed point is outside the secp256k1 curve`);
    }
    return bytes;
}

/**
 * Header validation pass. Implements PLAN.md T8 in seven steps:
 *
 *   1. Parse the wire bytes into a `Header`.
 *   2. Assert `serializeHeader(parsed, { format: 'node' })` is byte-identical to
 *      the input bytes - protects against silent parse-then-mutate bugs that
 *      would otherwise pass step 4 (PoW verifies on `parsed`, not on the wire).
 *   3-4. PoW verification with V1-below-activation skip semantics:
 *        - V1 header at height < activation → catch `AutolykosV1NotSupportedError`,
 *          accept structurally (no PoW verify). Mirrors sigma-rust + the
 *          existing `@ergots/nipopow` verifier behavior.
 *        - V1 header at height >= activation → throw
 *          `v1-header-after-v2-activation`. A V1 header past V2 activation
 *          is consensus-invalid (it's the forged-prefix attack pattern
 *          patched by NIP-02; we treat it as a hard failure here).
 *        - V2+ header → `verifyAutolykosV2` must return true.
 *   5. Parent-link: header.parentId must equal state.lastHeader.id. Skipped
 *      at the first block (state.lastHeader === null) — the harness may
 *      resume at any height, so we cannot precondition on parent state.
 *   6. Prepend the validated header to the 10-deep rolling window.
 *   7. Update lastHeader so the next call's parent-link check has context.
 *
 * On any failure, throws `HarnessError { phase: 'header', code, message }`.
 * The walk loop catches and writes the error-report sidecar.
 *
 * Mutates `state` in place on success. Does NOT mutate state on throw —
 * the rolling window and lastHeader updates are deferred to after the PoW
 * + parent-link checks complete, so a thrown error leaves state pointing
 * at the last-successful block.
 */
export function validateHeader(bundle: BlockBundle, state: WalkerState): void {
    // Step 1: parse the wire bytes under the Ergo node HeaderSerializer format
    let header: Header;
    try {
        header = parseHeader(new ByteReader(bundle.headerBytes), {
            format: 'node',
            validatePoint: decodeNodeHeaderPoint,
        });
    } catch (err) {
        // parseHeader throws ReaderError on malformed input; surface as a
        // header-phase harness error so the operator sees the structural
        // diagnosis rather than a bare ReaderError stack.
        const message = err instanceof Error ? err.message : String(err);
        throw new HarnessError(
            'header',
            'parse-failed',
            `parseHeader failed at height ${bundle.height}: ${message}`,
        );
    }

    // Step 2: byte-equal round-trip under the Ergo node HeaderSerializer format
    const reSerialized = serializeHeader(header, { format: 'node' });
    if (!bytesEqual(reSerialized, bundle.headerBytes)) {
        throw new HarnessError(
            'header',
            'byte-roundtrip-mismatch',
            `serializeHeader(parseHeader(bytes, { format: 'node' }), { format: 'node' }) !== bytes at height ${bundle.height}`,
        );
    }

    // Steps 3-4: PoW verification with V1 activation gating
    if (header.version === 1) {
        if (header.height >= state.v2ActivationHeight) {
            // V1 past V2 activation: consensus-invalid (forged-prefix
            // pattern; matches @ergots/nipopow's `v1-header-after-v2-activation`).
            throw new HarnessError(
                'header',
                'v1-header-after-v2-activation',
                `version 1 header at height ${header.height} >= v2 activation height ${state.v2ActivationHeight}`,
            );
        }
        // V1 below activation: structurally accept; no PoW verification.
        // Calling verifyAutolykosV2 would throw AutolykosV1NotSupportedError;
        // we don't call it (preferred to catch-and-ignore so the throw never
        // shows up in the error stack of unrelated bugs).
    } else {
        // V2+ header: PoW must verify. Re-throw any unexpected throws from
        // the verifier as-is (they indicate a library bug, not a chain
        // validation failure) per Rule #5 (no band-aids).
        let ok: boolean;
        try {
            ok = verifyAutolykosV2(header);
        } catch (err) {
            if (err instanceof AutolykosV1NotSupportedError) {
                // Reaching here means verifyAutolykosV2 disagrees with our
                // version check above — defensive guard, should be unreachable.
                throw new HarnessError(
                    'header',
                    'autolykos-v1-not-supported',
                    `verifyAutolykosV2 unexpectedly threw AutolykosV1NotSupportedError on version=${header.version} header at height ${header.height}`,
                );
            }
            throw err;
        }
        if (!ok) {
            throw new HarnessError(
                'header',
                'autolykos-v2-verify-false',
                `verifyAutolykosV2 returned false at height ${header.height}`,
            );
        }
    }

    // Step 5: parent-link (skip at the first block in this run)
    if (state.lastHeader !== null) {
        if (!bytesEqual(header.parentId, state.lastHeader.id)) {
            throw new HarnessError(
                'header',
                'parent-link-mismatch',
                `header.parentId at height ${header.height} does not match previous block's id (height ${state.lastHeader.height})`,
            );
        }
    }

    // Steps 6-7: only mutate state after all checks pass. PLAN.md prescribes
    // an array re-assignment via `slice(0, 10)` rather than in-place truncation;
    // either is observably equivalent for the harness (the state struct is the
    // only ref), but we mirror the spec literally for clarity.
    state.rollingHeaders.unshift(header);
    state.rollingHeaders = state.rollingHeaders.slice(0, 10);
    state.lastHeader = header;
}

/**
 * Output round-trip validation pass (PLAN.md T9; the box rules since spec
 * 2026-09-28 §12).
 *
 * For every output box across every transaction in the block:
 *   1. `parseSValue({tag:'SBox'}, treeVersion, reader)` against the canonical
 *      box bytes the indexer serves. Box ingest parses the tree under the box
 *      rules and seeds the box-tree cache with it, keyed by the span it returns.
 *   2. Extract `.ergoTreeBytes` from the parsed `ErgoBox`: the tree's bytes as
 *      received, the instance the cache holds.
 *   3. Re-serialize the box as the JVM does (`serializeSValue(SBox)`, the JVM's
 *      `ErgoBox.sigmaSerializer`), which writes the tree re-encoded
 *      (`ErgoBoxCandidate.scala:142`) and every register from its value.
 *   4. With a `census`, the tree is checked against the degrade census
 *      (`degrade-census.ts`), which halts on any difference from the expected set.
 *   5. The re-serialized box must equal the chain's box bytes. Those bytes are
 *      the JVM's own serialization of the box: they hash to the box id, which
 *      the indexer client checks against the block. So they are a fixed point of
 *      the JVM's re-encoding, and ergots must reproduce them. The premise is the
 *      JVM's, not that a tree re-encodes to itself: the JVM rewrites some honest
 *      encodings (a Boolean-constant collection read as 0x83 is written 0x85, a
 *      method call without arguments read as 0xdc is written 0xdb), which the
 *      chain's bytes therefore never carry. A tree that degraded re-encodes as
 *      received (`ErgoTreeSerializer.scala:112`), as the burn box at mainnet
 *      h=545,684 does.
 *
 * After the block's outputs, a census also checks that each of its entries at
 * this height names an output the block has.
 *
 * On the first failure the function throws a `HarnessError` carrying
 * `phase: 'output-roundtrip'` (or `'census'`), code = the specific reason, and
 * `location = { txIndex, outputIndex }`. The walk loop (T11) catches and
 * writes the error-report sidecar.
 *
 * # `treeVersionFn` injection
 *
 * `parseSValue` takes a `treeVersion` parameter, the version the box's
 * registers are read at, types and data. The JVM reads a box's registers under
 * the enclosing context, not the box tree's own version:
 * `VersionContext.withVersions` scopes only the tree's parse
 * (`ErgoTreeSerializer.scala:154`), and the registers are read after it
 * (`ErgoBoxCandidate.scala:226-234`). For an output, that is the ergo node's
 * (3, 3) since 6.0. The version decides the registers' type reads (below 3 an
 * SFunc type code is no type, so an empty `Coll[Int => Int]` register would
 * fail); their data's SHeader and SOption gates are moot at top level, where
 * rule 1019 (`CheckV6Type`, `ValidationRules.scala:165-205`, in both rule
 * sets) refuses those registers at every version. `main.ts` passes 3.
 *
 * The PLAN signature accepts a function rather than a constant so that
 * callers can swap the strategy. The function is invoked once per output box.
 *
 * The function MUST be deterministic and side-effect-free; it MUST return a
 * value in `0..7`. If it throws, `validateOutputRoundtrips` wraps the error
 * as a `HarnessError` with code `'tree-version-derivation-failed'`.
 *
 * Halt-on-first-failure: the loop exits on the first byte-roundtrip
 * mismatch. The pass mutates no walker state; its only side effect is the
 * census's log of observed degrades, when a census is given.
 */
export function validateOutputRoundtrips(
    bundle: BlockBundle,
    treeVersionFn: (boxBytes: Uint8Array) => number,
    census?: DegradeCensus,
): void {
    for (let txIndex = 0; txIndex < bundle.transactions.length; txIndex++) {
        const tx = bundle.transactions[txIndex]!;
        for (let outputIndex = 0; outputIndex < tx.outputs.length; outputIndex++) {
            const boxBytes = tx.outputs[outputIndex]!;

            // Step 1a: derive treeVersion via the injected function.
            // Per Rule #5, we surface a tree-version-derivation failure as a
            // distinct code so the operator can tell it apart from a real
            // wire-shape mismatch (the function being wrong is a harness-side
            // bug; the bytes being wrong is a shim/chain disagreement).
            let treeVersion: number;
            try {
                treeVersion = treeVersionFn(boxBytes);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                throw new HarnessError(
                    'output-roundtrip',
                    'tree-version-derivation-failed',
                    `treeVersionFn threw at tx ${txIndex}, output ${outputIndex}: ${message}`,
                    { txIndex, outputIndex },
                );
            }
            if (
                !Number.isInteger(treeVersion) ||
                treeVersion < 0 ||
                treeVersion > 7
            ) {
                throw new HarnessError(
                    'output-roundtrip',
                    'tree-version-derivation-failed',
                    `treeVersionFn returned out-of-range value ${String(treeVersion)} at tx ${txIndex}, output ${outputIndex} (expected 0..7)`,
                    { txIndex, outputIndex },
                );
            }

            // Step 1b: parse the canonical box bytes as SValue(SBox, ...).
            // parseSValue throws SValueParseError on malformed input; surface
            // as a harness error tagged with the failure code so the report
            // distinguishes structural from byte-equality failures.
            //
            // Per `facts/ergoscript-wire.md`, parseSValue does NOT enforce
            // `isExhausted` — trailing-byte checks are the caller's
            // responsibility. The shim's wire contract is that each output's
            // `boxBytes` is exactly one `ErgoBox::sigma_serialize` payload;
            // trailing bytes indicate corruption, so we explicitly check.
            let sbox: SValue;
            const reader = new ByteReader(boxBytes);
            try {
                sbox = parseSValue({ tag: 'SBox' }, treeVersion, reader, new Map());
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                throw new HarnessError(
                    'output-roundtrip',
                    'sbox-parse-failed',
                    `parseSValue(SBox) failed at tx ${txIndex}, output ${outputIndex}: ${message}`,
                    { txIndex, outputIndex },
                );
            }
            if (!reader.isExhausted) {
                throw new HarnessError(
                    'output-roundtrip',
                    'sbox-parse-failed',
                    `${reader.remaining} trailing bytes after SBox at tx ${txIndex}, output ${outputIndex}`,
                    { txIndex, outputIndex },
                );
            }

            // Defensive: parseSValue returned the wrong SValue variant. The
            // SType-driven dispatcher should never produce a non-Box result
            // for a `{tag:'SBox'}` request, but a future refactor could
            // silently break this invariant — pin it with an explicit check.
            if (sbox.kind !== 'Box') {
                throw new HarnessError(
                    'output-roundtrip',
                    'sbox-parse-failed',
                    `parseSValue(SBox) returned unexpected SValue.kind=${sbox.kind} at tx ${txIndex}, output ${outputIndex}`,
                    { txIndex, outputIndex },
                );
            }

            // Step 2: extract the box's internal ErgoTree bytes, as received.
            // Pass this instance on, never a copy: box ingest seeded the
            // box-tree cache under it, and a copy would be parsed again,
            // standalone, without the bytes after the tree in its box.
            const ergoTreeBytes = sbox.value.ergoTreeBytes;

            // Step 3: re-serialize the box as the JVM does: the tree re-encoded
            // under the box rules (ErgoBoxCandidate.scala:142; a degraded tree, such
            // as the burn box at mainnet h=545,684 tx 1 output 0, as received,
            // ErgoTreeSerializer.scala:112), and every register from its value. The
            // tree is the ingest parse (a cache hit), so only the writes can throw,
            // where the JVM's would too (e.g. an index it holds as a negative Short).
            let reserialized: Uint8Array;
            try {
                const w = new ByteWriter();
                serializeSValue({ tag: 'SBox' }, sbox, treeVersion, w);
                reserialized = w.toBytes();
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                throw new HarnessError(
                    'output-roundtrip',
                    'box-serialize-failed',
                    `re-serializing the box failed at tx ${txIndex}, output ${outputIndex}: ${message}`,
                    { txIndex, outputIndex },
                );
            }

            // Step 4: the degrade census, when one is kept.
            census?.record(bundle.height, txIndex, outputIndex, ergoTreeBytes);

            // Step 5: byte-compare against the chain's box bytes. The headline
            // check: any disagreement is a real validation finding (the parser
            // drops information, or the writer departs from the JVM's).
            if (!bytesEqual(reserialized, boxBytes)) {
                throw new HarnessError(
                    'output-roundtrip',
                    'byte-roundtrip-mismatch',
                    `the re-serialized box differs from the chain's box bytes at tx ${txIndex}, output ${outputIndex} ` +
                        `(first difference at byte ${firstDifference(reserialized, boxBytes)}; ` +
                        `${reserialized.length} bytes against ${boxBytes.length})`,
                    { txIndex, outputIndex },
                );
            }
        }
    }

    // Every census entry at this height must name an output the block has:
    // the per-output check above sees only outputs that exist.
    census?.checkExpectedPositions(
        bundle.height,
        bundle.transactions.map((tx) => tx.outputs.length),
    );
}

/**
 * The lib validator receives the block's accumulated cost so far and returns
 * the updated cumulative block cost (`ErgoState.scala:140-157`). Oracle mode
 * limits each input to the full block budget and returns 0; ids mode evaluates
 * no script and returns 0.
 */
export type TxValidator = (
    tx: TxBundle,
    block: BlockBundle,
    state: WalkerState,
    txIndex: number,
    accumulatedCost: number,
) => number;

/**
 * Per-block orchestrator: wires header, output round-trip, and per-tx
 * validation passes in sequence. Halt-on-first-failure: each phase throws
 * `HarnessError` on detected mismatch and the orchestrator propagates without catching.
 *
 * The order MUST be header -> output -> per-tx because the per-tx pass
 * reads `walkerState.rollingHeaders[0]` for the current PreHeader and
 * the header pass is what populates it.
 *
 * `treeVersionFn` is plumbed through to `validateOutputRoundtrips`.
 *
 * `txValidator` defaults to `validateTx` (oracle mode). Pass
 * `validateTxLib` to route the per-tx step through `validateStateful`, or
 * `validateTxIds` to check only the transaction and output box ids.
 *
 * `census`, when given, is passed to `validateOutputRoundtrips`, which checks
 * every output tree against it.
 *
 * Block cost accumulates in transaction order (ergo v6.0.8,
 * ErgoState.scala:140-157 and ErgoTransaction.scala:356-398).
 */
export function validateBlock(
    bundle: BlockBundle,
    state: WalkerState,
    treeVersionFn: (boxBytes: Uint8Array) => number,
    txValidator: TxValidator = validateTx,
    census?: DegradeCensus,
): void {
    validateHeader(bundle, state);
    validateOutputRoundtrips(bundle, treeVersionFn, census);
    let accumulatedCost = 0;
    for (let txIndex = 0; txIndex < bundle.transactions.length; txIndex++) {
        accumulatedCost = txValidator(bundle.transactions[txIndex]!, bundle, state, txIndex, accumulatedCost);
    }
}

/** The offset of the first byte at which `a` and `b` differ (the shorter length if one is a prefix). */
function firstDifference(a: Uint8Array, b: Uint8Array): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        if (a[i] !== b[i]) {
            return i;
        }
    }
    return n;
}

/**
 * Byte-by-byte Uint8Array equality. Used by header round-trip + parent-link
 * checks. Constant-time is NOT required here — all comparisons are over
 * public data with no secret-dependent timing surface.
 */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}
