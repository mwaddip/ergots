/**
 * Unit tests for `validate-block.ts` header pass (PLAN.md T8).
 *
 * Covers all five PLAN-required cases plus a few defensive checks:
 *
 *   1. Valid V2 block header → state.lastHeader + rollingHeaders update.
 *   2. Mutated header bytes (trailing-garbage variant) fail serialize-
 *      byte-equal → throws `byte-roundtrip-mismatch`.
 *   3. V1 header below activation → no throw, PoW NOT verified.
 *   4. V1 header at/above activation → throws `v1-header-after-v2-activation`.
 *   5. Wrong parent-id → throws `parent-link-mismatch`.
 *   6. Rolling window cap at 10 entries (defensive).
 *   7. Failed validation does NOT mutate state (defensive).
 *
 * # Fixture sourcing
 *
 * The V2 test fixture is the real mainnet header at height 420000, taken
 * from `packages/scorex/test/fixtures/autolykos_v2.json` (where it is
 * already proven to have a valid PoW). Inlined as hex here so this test
 * does not reach into another package's test fixtures.
 *
 * V1 test fixtures are constructed in-process by building a synthetic V1
 * `Header` object and serializing it — no V1 mainnet header is available
 * in the scorex fixture corpus, and the harness's V1 path does no PoW
 * verification anyway (the whole point: AutolykosV1NotSupportedError is
 * avoided structurally).
 */

import { describe, expect, it } from 'vitest';

import {
    ByteReader,
    parseHeader,
    serializeHeader,
    serializeHeaderWithoutPow,
    type Header,
    type AutolykosSolution,
} from '@ergots/scorex';

import {
    validateHeader,
    V2_ACTIVATION_HEIGHT_MAINNET,
    type WalkerState,
} from '../src/validate-block.js';
import { HarnessError } from '../src/errors.js';
import type { BlockBundle } from '../src/bundle-types.js';

// ─── Helpers ─────────────────────────────────────────────────────────────

function hexToBytes(hex: string): Uint8Array {
    if (hex.length % 2 !== 0) {
        throw new Error(`hexToBytes: odd-length input (${hex.length})`);
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
    }
    return out;
}

/**
 * Mainnet V2 header at height 420000 — known-valid PoW.
 * Source: `packages/scorex/test/fixtures/autolykos_v2.json` (label
 * "mainnet-h420000"). 220 bytes on the wire.
 */
const MAINNET_H420000_HEX =
    '0269f4bb5aec68c7d4d501841f1ecea52dad4fed49e033e35da7003324bc81eec3' +
    '546a9808dd302f55b23b6948d0c71aea7d0cef0fdb24b5f7130490419fa937a9d' +
    '1911820795bae5b836fd244e5fed04d1ba47af9da505d2e539b332c05dc1607cb' +
    '12765b168406222b13117434128c8fd1b83cdbd84a9fd08261d03c267c7e27139' +
    '9adedf6f92ee640a5da07e72c2abbd9b94c71b3d55695e2f9bab9413ab3642cf0' +
    '3dfcfecd8406011765a0d1190000000002ebaaeb381c9d855af1807781fa20ef6' +
    'c0c34833275ce7913a9e4469f7bcb3bec02e634b8da8e9f60';

const MAINNET_H420000_BYTES = hexToBytes(MAINNET_H420000_HEX);

/** Minimal `BlockBundle` factory — only the fields the header pass reads. */
function makeBundle(headerBytes: Uint8Array, height: number): BlockBundle {
    return {
        height,
        blockId: new Uint8Array(32),
        parentId: new Uint8Array(32),
        headerBytes,
        headerJson: '',
        transactions: [],
        parameters: null,
        sectionBlockVersion: 1,
    };
}

/** Fresh WalkerState for mainnet with empty history. */
function freshMainnetState(): WalkerState {
    return {
        lastHeader: null,
        rollingHeaders: [],
        network: 'mainnet',
        v2ActivationHeight: V2_ACTIVATION_HEIGHT_MAINNET,
    };
}

/**
 * Build a synthetic V1 `Header` at the given height. All non-PoW fields
 * are zero-filled placeholders — the harness's V1 path does not verify
 * PoW, so the AutolykosSolution body just needs to be parseable.
 */
function makeSyntheticV1Header(height: number): Header {
    const solution: AutolykosSolution = {
        minerPk: new Uint8Array(33), // any 33 bytes; PoW not verified for V1
        powOnetimePk: new Uint8Array(33),
        nonce: new Uint8Array(8),
        powDistance: 0n,
    };
    // `id` will be re-derived via parseHeader; the field is required by the
    // Header type but is recomputed from serialized bytes on parse.
    const header: Header = {
        version: 1,
        id: new Uint8Array(32),
        parentId: new Uint8Array(32),
        adProofsRoot: new Uint8Array(32),
        stateRoot: new Uint8Array(33),
        transactionRoot: new Uint8Array(32),
        timestamp: 1_000_000n,
        nBits: 0x07_0339_b8, // arbitrary valid-shaped compact bits
        height,
        extensionRoot: new Uint8Array(32),
        autolykosSolution: solution,
        votes: new Uint8Array(3),
        unparsedBytes: new Uint8Array(0), // V1 has no unparsedBytes section
    };
    return header;
}

/** Serialize a synthetic V1 header to its canonical Ergo node wire bytes. */
function makeSyntheticV1Bytes(height: number): Uint8Array {
    return serializeHeader(makeSyntheticV1Header(height), { format: 'node' });
}

// Exact JVM-blessed V1 node header hex bytes from SANTA NipopowProve.v1_pow_distance.json
// (blessed by ergo-core 6.0.8 HeaderSerializer / NipopowAlgos):
// - H1: d = 0 with non-canonical 00 length byte (sigma encoding, rejected by node round-trip)
// - H3: d = 2^255 (32-byte big-endian, length prefix 0x20)
// - H4: d = 2^256 (33-byte big-endian, length prefix 0x21)
// - H6: d = 0 with canonical 01 00 encoding (ergo-core BigIntegers.asUnsignedByteArray(BigInt(0).bigInteger))
const JVM_V1_H1_NONCANON_D0_HEX =
    '010000000000000000000000000000000000000000000000000000000000000000' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '000000000000000000000000000000000000000000000000000000000000000000' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '80d095ffbc310e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8' +
    '0101000001000000' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '000000000000310500';
const JVM_V1_H3_D_2_255_HEX =
    '01643eef31c5c5df2145d9ac203beef7ce1b4e7fadfb5a65be37b9bf6baecc5d3c' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '000000000000000000000000000000000000000000000000000000000000000000' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '80a3a4ffbc31f1150d3de642bb90888ebab870a70b30bc59cc9cbeba6a24a6ba4610680fc45d' +
    '0101000003000000' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '0000000000003105208000000000000000000000000000000000000000000000000000000000000000';
const JVM_V1_H4_D_2_256_HEX =
    '0169027053d7cb0cd03d6dbdf604ba44321e4b0ca2baa62b6d551a9288d9bd5b84' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '000000000000000000000000000000000000000000000000000000000000000000' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    'c0ccabffbc31250058eaac5eb4a529d18c011210983bac986b4e8380acfc2715ae41b07e1347' +
    '0101000004000000' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '000000000000310521010000000000000000000000000000000000000000000000000000000000000000';
const JVM_V1_H6_CANON_D0_HEX =
    '016db2393b8028cbce6f421be32d4265cf4410657f0e2637d62c44ea6626c6a546' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '000000000000000000000000000000000000000000000000000000000000000000' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    'c09fbaffbc310f468b1ce9fd1b2aca11c5770422a5c19805cdbca5c4a133056cb931f13f5f39' +
    '0101000006000000' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '00000000000031050100';

// ─── Tests ───────────────────────────────────────────────────────────────

describe('validateHeader: happy path (V2 mainnet)', () => {
    it('updates state.lastHeader + rollingHeaders on a valid V2 header', () => {
        const state = freshMainnetState();
        const bundle = makeBundle(MAINNET_H420000_BYTES, 420000);

        validateHeader(bundle, state);

        expect(state.lastHeader).not.toBeNull();
        expect(state.lastHeader?.height).toBe(420000);
        expect(state.lastHeader?.version).toBe(2);
        expect(state.rollingHeaders).toHaveLength(1);
        expect(state.rollingHeaders[0]?.height).toBe(420000);
        // Most-recent-first invariant: index 0 IS the just-validated header.
        expect(state.rollingHeaders[0]).toBe(state.lastHeader);
    });

    it('caps rollingHeaders at 10 entries', () => {
        const state = freshMainnetState();
        // Walk the same valid header through 12 times, bypassing the parent-link
        // check by resetting lastHeader=null each iteration. We're only testing
        // the rolling-window cap here — not chain continuity.
        for (let i = 0; i < 12; i++) {
            state.lastHeader = null;
            const bundle = makeBundle(MAINNET_H420000_BYTES, 420000);
            validateHeader(bundle, state);
        }
        expect(state.rollingHeaders.length).toBe(10);
    });
});

describe('validateHeader: byte-roundtrip-mismatch', () => {
    it('throws when bundle.headerBytes has trailing garbage', () => {
        const state = freshMainnetState();
        // Append a single trailing byte. parseHeader stops at the end of the
        // header; serializeHeader produces only the canonical length. So the
        // round-trip output is shorter than the input → byte-roundtrip-mismatch.
        const corrupted = new Uint8Array(MAINNET_H420000_BYTES.length + 1);
        corrupted.set(MAINNET_H420000_BYTES, 0);
        corrupted[MAINNET_H420000_BYTES.length] = 0xff;
        const bundle = makeBundle(corrupted, 420000);

        expect(() => validateHeader(bundle, state)).toThrow(HarnessError);
        try {
            validateHeader(bundle, state);
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).phase).toBe('header');
            expect((err as HarnessError).code).toBe('byte-roundtrip-mismatch');
        }
    });

    it('does not mutate state when validation fails', () => {
        const state = freshMainnetState();
        const corrupted = new Uint8Array(MAINNET_H420000_BYTES.length + 1);
        corrupted.set(MAINNET_H420000_BYTES, 0);
        const bundle = makeBundle(corrupted, 420000);

        expect(() => validateHeader(bundle, state)).toThrow(HarnessError);
        expect(state.lastHeader).toBeNull();
        expect(state.rollingHeaders).toHaveLength(0);
    });
});

describe('validateHeader: V1 below activation (skip PoW)', () => {
    it('accepts a V1 header at height < v2ActivationHeight without PoW verify', () => {
        const state = freshMainnetState();
        // height = 100 << 417792 → V1 path, no PoW verification (would otherwise
        // throw AutolykosV1NotSupportedError; the harness must NOT bubble that
        // up as a header-pass failure on legacy headers).
        const v1Bytes = makeSyntheticV1Bytes(100);
        const bundle = makeBundle(v1Bytes, 100);

        expect(() => validateHeader(bundle, state)).not.toThrow();
        expect(state.lastHeader?.version).toBe(1);
        expect(state.lastHeader?.height).toBe(100);
    });

    it('accepts canonical node V1 d = 0 encoding (01 00) from JVM-blessed height 6', () => {
        const state = freshMainnetState();
        const bytes = hexToBytes(JVM_V1_H6_CANON_D0_HEX);
        expect(() => validateHeader(makeBundle(bytes, 6), state)).not.toThrow();
        expect(state.lastHeader?.height).toBe(6);
        expect(state.lastHeader?.autolykosSolution.powDistance).toBe(0n);
    });

    it('rejects non-canonical sigma V1 d = 0 encoding (00) from JVM-blessed height 1 with byte-roundtrip-mismatch', () => {
        const state = freshMainnetState();
        const bytes = hexToBytes(JVM_V1_H1_NONCANON_D0_HEX);
        try {
            validateHeader(makeBundle(bytes, 1), state);
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).phase).toBe('header');
            expect((err as HarnessError).code).toBe('byte-roundtrip-mismatch');
        }
    });

    it('accepts wide V1 powDistance values (2^255 at height 3 and 2^256 at height 4)', () => {
        const state3 = freshMainnetState();
        expect(() => validateHeader(makeBundle(hexToBytes(JVM_V1_H3_D_2_255_HEX), 3), state3)).not.toThrow();
        expect(state3.lastHeader?.autolykosSolution.powDistance).toBe(1n << 255n);

        const state4 = freshMainnetState();
        expect(() => validateHeader(makeBundle(hexToBytes(JVM_V1_H4_D_2_256_HEX), 4), state4)).not.toThrow();
        expect(state4.lastHeader?.autolykosSolution.powDistance).toBe(1n << 256n);
    });

    it('rejects non-canonical infinity padding (00 ff...) with byte-roundtrip-mismatch and invalid point tags with parse-failed', () => {
        const synthetic = makeSyntheticV1Header(100);
        const nonCanonInf = serializeHeader(synthetic, { format: 'node' });
        const pkOffset = serializeHeaderWithoutPow(synthetic).length;
        nonCanonInf[pkOffset] = 0x00;
        nonCanonInf[pkOffset + 1] = 0xff;
        try {
            validateHeader(makeBundle(nonCanonInf, 100), freshMainnetState());
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).phase).toBe('header');
            expect((err as HarnessError).code).toBe('byte-roundtrip-mismatch');
        }

        const badTag = makeSyntheticV1Bytes(100);
        badTag[pkOffset] = 0x04;
        try {
            validateHeader(makeBundle(badTag, 100), freshMainnetState());
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).phase).toBe('header');
            expect((err as HarnessError).code).toBe('parse-failed');
        }
    });
});

describe('validateHeader: V1 above activation (forged-prefix rejection)', () => {
    it('throws v1-header-after-v2-activation at the boundary height', () => {
        const state = freshMainnetState();
        // height == v2ActivationHeight: must reject (>= comparison).
        const v1Bytes = makeSyntheticV1Bytes(V2_ACTIVATION_HEIGHT_MAINNET);
        const bundle = makeBundle(v1Bytes, V2_ACTIVATION_HEIGHT_MAINNET);

        try {
            validateHeader(bundle, state);
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).phase).toBe('header');
            expect((err as HarnessError).code).toBe('v1-header-after-v2-activation');
        }
    });

    it('throws v1-header-after-v2-activation well past activation', () => {
        const state = freshMainnetState();
        const v1Bytes = makeSyntheticV1Bytes(2_000_000);
        const bundle = makeBundle(v1Bytes, 2_000_000);

        try {
            validateHeader(bundle, state);
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).code).toBe('v1-header-after-v2-activation');
        }
    });
});

describe('validateHeader: parent-link', () => {
    it('throws parent-link-mismatch when header.parentId !== state.lastHeader.id', () => {
        const state = freshMainnetState();
        // Seed state.lastHeader with a synthetic header whose id will NOT
        // match the V2 fixture's parentId. We re-parse the V2 fixture first
        // to get a "previous" header object, then mutate its id to something
        // that cannot match the next header's parentId.
        const prevHeader = parseHeader(new ByteReader(MAINNET_H420000_BYTES), { format: 'node' });
        const tamperedPrev: Header = {
            ...prevHeader,
            id: new Uint8Array(32).fill(0xaa), // guaranteed mismatch
        };
        state.lastHeader = tamperedPrev;

        const bundle = makeBundle(MAINNET_H420000_BYTES, 420001);
        try {
            validateHeader(bundle, state);
            throw new Error('expected throw');
        } catch (err) {
            expect(err).toBeInstanceOf(HarnessError);
            expect((err as HarnessError).phase).toBe('header');
            expect((err as HarnessError).code).toBe('parent-link-mismatch');
        }
    });

    it('skips parent-link check at the first block (state.lastHeader === null)', () => {
        const state = freshMainnetState();
        // state.lastHeader === null on entry; parent-link MUST be skipped.
        const bundle = makeBundle(MAINNET_H420000_BYTES, 420000);
        expect(() => validateHeader(bundle, state)).not.toThrow();
    });
});
