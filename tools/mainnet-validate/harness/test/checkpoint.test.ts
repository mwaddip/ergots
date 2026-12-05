/**
 * Unit tests for `checkpoint.ts`. Covers:
 *   1. Missing-file read returns `null`.
 *   2. Round-trip write→read preserves structural equality.
 *   3. `deleteCheckpoint` removes the file and is idempotent when missing.
 *   4. `currentLibraryVersions` returns non-empty strings for all 4 packages.
 *   5. Optional `tipReachedAt` survives the round trip.
 *   6. Corrupt JSON throws (does NOT silently return null).
 *   7. Shape mismatch on read throws with a useful path-prefixed message.
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    readCheckpoint,
    writeCheckpoint,
    deleteCheckpoint,
    currentLibraryVersions,
    assertCheckpointUsable,
    type Checkpoint,
} from '../src/checkpoint.js';

function makeSampleCheckpoint(): Checkpoint {
    return {
        firstHeight: 1,
        buildIdentity: { gitCommit: 'a'.repeat(40), digest: 'b'.repeat(64) },
        mode: 'oracle',
        census: null,
        lastValidatedHeight: 1234,
        tipHeightAtStart: 1790510,
        lastValidatedAt: '2026-05-22T12:00:00.000Z',
        nodeUrl: 'http://127.0.0.1:9053',
        indexerUrl: 'http://127.0.0.1:8080',
        libraryVersions: {
            scorex: '0.1.0',
            nipopow: '0.2.0',
            avltree: '0.2.0',
            ergoscript: '0.2.0',
        },
        stats: {
            totalBlocks: 1234,
            totalTxs: 5678,
            totalBoxesValidated: 9012,
            totalSpendsValidated: 3456,
            startedAt: '2026-05-22T11:00:00.000Z',
            elapsedMs: 3_600_000,
        },
    };
}

describe('checkpoint', () => {
    let dir: string;
    let path: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'ergots-checkpoint-test-'));
        path = join(dir, 'checkpoint.json');
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('readCheckpoint returns null when the file does not exist', () => {
        expect(readCheckpoint(path)).toBeNull();
    });

    it('round-trips a checkpoint via write then read', () => {
        const c = makeSampleCheckpoint();
        writeCheckpoint(path, c);
        const read = readCheckpoint(path);
        expect(read).toEqual(c);
    });

    it('preserves the optional tipReachedAt field across the round trip', () => {
        const c = makeSampleCheckpoint();
        c.tipReachedAt = '2026-05-22T13:00:00.000Z';
        writeCheckpoint(path, c);
        const read = readCheckpoint(path);
        expect(read?.tipReachedAt).toBe('2026-05-22T13:00:00.000Z');
    });

    it('writes a pretty-printed file with a trailing newline', () => {
        const c = makeSampleCheckpoint();
        writeCheckpoint(path, c);
        const raw = readFileSync(path, 'utf8');
        expect(raw.endsWith('\n')).toBe(true);
        // 2-space indent → multi-line. Sanity-check: not on a single line.
        expect(raw.split('\n').length).toBeGreaterThan(5);
    });

    it('deleteCheckpoint removes the file when it exists', () => {
        writeCheckpoint(path, makeSampleCheckpoint());
        expect(existsSync(path)).toBe(true);
        deleteCheckpoint(path);
        expect(existsSync(path)).toBe(false);
    });

    it('deleteCheckpoint is idempotent when the file is missing', () => {
        expect(existsSync(path)).toBe(false);
        expect(() => deleteCheckpoint(path)).not.toThrow();
    });

    it('readCheckpoint throws on corrupted JSON (does not return null)', () => {
        writeFileSync(path, '{not valid json', 'utf8');
        expect(() => readCheckpoint(path)).toThrow();
    });

    it('readCheckpoint throws with a path-prefixed message on shape mismatch', () => {
        const bad = { lastValidatedHeight: 'not a number' };
        writeFileSync(path, JSON.stringify(bad), 'utf8');
        expect(() => readCheckpoint(path)).toThrow(/lastValidatedHeight/);
    });

    it('readCheckpoint throws on missing libraryVersions branch', () => {
        const bad: Record<string, unknown> = {
            ...makeSampleCheckpoint(),
            libraryVersions: { scorex: '0.1.0' /* missing 3 others */ },
        };
        writeFileSync(path, JSON.stringify(bad), 'utf8');
        expect(() => readCheckpoint(path)).toThrow(/libraryVersions/);
    });

    it('rejects pre-REST checkpoint (shimPath/storePath fields present)', () => {
        writeFileSync(path, JSON.stringify({
            lastValidatedHeight: 100,
            tipHeightAtStart: 200,
            lastValidatedAt: '2026-05-23T00:00:00.000Z',
            shimPath: '/some/path/shim',
            storePath: '/some/path/modifiers.redb',
            libraryVersions: { scorex: '0.2.0', nipopow: '0.2.1', avltree: '0.2.0', ergoscript: '0.3.0' },
            stats: { totalBlocks: 100, totalTxs: 100, totalBoxesValidated: 200, totalSpendsValidated: 100, startedAt: '2026-05-23T00:00:00.000Z', elapsedMs: 1000 },
        }), 'utf8');
        expect(() => readCheckpoint(path)).toThrow(/pre-REST checkpoint/);
    });

    it('requires a build identity on disk', () => {
        const checkpoint: Partial<Checkpoint> = makeSampleCheckpoint();
        delete checkpoint.buildIdentity;
        writeFileSync(path, JSON.stringify(checkpoint));
        expect(() => readCheckpoint(path)).toThrow(/buildIdentity.*fresh --checkpoint-path/);
    });

    it('round-trips the walk mode and census path', () => {
        const ids: Checkpoint = { ...makeSampleCheckpoint(), mode: 'ids', census: '/walks/census-expected.json' };
        writeCheckpoint(path, ids);
        expect(readCheckpoint(path)).toEqual(ids);
        writeCheckpoint(path, { ...makeSampleCheckpoint(), mode: 'lib', census: null });
        expect(readCheckpoint(path)).toMatchObject({ mode: 'lib', census: null });
    });

    it('rejects an unknown mode, or a census that is not a path', () => {
        writeFileSync(path, JSON.stringify({ ...makeSampleCheckpoint(), mode: 'fast' }), 'utf8');
        expect(() => readCheckpoint(path)).toThrow(/mode/);
        writeFileSync(path, JSON.stringify({ ...makeSampleCheckpoint(), census: 7 }), 'utf8');
        expect(() => readCheckpoint(path)).toThrow(/census/);
    });
});

describe('assertCheckpointUsable', () => {
    const PATH = '/walks/checkpoint.json';
    const CENSUS = '/walks/census-expected.json';
    const idsWalk = (): Checkpoint => ({ ...makeSampleCheckpoint(), mode: 'ids', census: CENSUS });
    const oracleWalk = makeSampleCheckpoint;
    const { nodeUrl } = makeSampleCheckpoint();
    const run = { nodeUrl, startHeight: undefined };

    it('lets any run start a walk where no checkpoint exists', () => {
        expect(() => assertCheckpointUsable(null, PATH, { ...run, startHeight: 1, mode: 'ids', census: CENSUS })).not.toThrow();
        expect(() => assertCheckpointUsable(null, PATH, { ...run, mode: 'oracle', census: null })).not.toThrow();
    });

    it('resumes a walk with the same mode and census', () => {
        expect(() => assertCheckpointUsable(idsWalk(), PATH, { ...run, mode: 'ids', census: CENSUS })).not.toThrow();
    });

    it('refuses a resume with another mode', () => {
        expect(() => assertCheckpointUsable(idsWalk(), PATH, { ...run, mode: 'lib', census: CENSUS }))
            .toThrow(/--mode ids.*--mode lib/);
    });

    it('refuses a resume that drops, adds or moves the census', () => {
        const oracleWithCensus: Checkpoint = { ...makeSampleCheckpoint(), mode: 'oracle', census: CENSUS };
        expect(() => assertCheckpointUsable(oracleWithCensus, PATH, { ...run, mode: 'oracle', census: null }))
            .toThrow(/census .*census-expected\.json.*census none/);
        expect(() => assertCheckpointUsable(oracleWalk(), PATH, { ...run, mode: 'oracle', census: CENSUS }))
            .toThrow(/census none.*census .*census-expected\.json/);
        expect(() => assertCheckpointUsable(idsWalk(), PATH, { ...run, mode: 'ids', census: '/elsewhere/census.json' }))
            .toThrow(/census \/elsewhere\/census\.json/);
    });

    it('never overwrites a checkpoint: --start-height needs a path with none on it', () => {
        for (const existing of [oracleWalk(), idsWalk()]) {
            expect(() => assertCheckpointUsable(existing, PATH, { ...run, startHeight: 1, mode: 'ids', census: CENSUS }))
                .toThrow(/--start-height.*--checkpoint-path/);
        }
    });
});

describe('readCheckpoint validation of required identity and walk fields', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = mkdtempSync(join(tmpdir(), 'ergots-ckpt-val-'));
    });

    afterEach(() => {
        rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeRaw(obj: Record<string, unknown>): string {
        const path = join(tmpDir, 'bad-checkpoint.json');
        writeFileSync(path, JSON.stringify(obj));
        return path;
    }

    it('rejects missing firstHeight', () => {
        const raw = { ...makeSampleCheckpoint() } as Record<string, unknown>;
        delete raw['firstHeight'];
        expect(() => readCheckpoint(writeRaw(raw))).toThrow(/firstHeight/);
    });

    it('rejects negative firstHeight', () => {
        const neg = { ...makeSampleCheckpoint(), firstHeight: -1 } as Record<string, unknown>;
        expect(() => readCheckpoint(writeRaw(neg))).toThrow(/firstHeight/);
    });

    it('rejects firstHeight above lastValidatedHeight', () => {
        const above = { ...makeSampleCheckpoint(), firstHeight: 1001, lastValidatedHeight: 1000 } as Record<string, unknown>;
        expect(() => readCheckpoint(writeRaw(above))).toThrow(/firstHeight/);
    });

    it('rejects malformed buildIdentity gitCommit', () => {
        const badCommit = {
            ...makeSampleCheckpoint(),
            buildIdentity: { gitCommit: 'not-a-sha', digest: '0'.repeat(64) },
        } as Record<string, unknown>;
        expect(() => readCheckpoint(writeRaw(badCommit))).toThrow(/gitCommit/);
    });

    it('rejects malformed buildIdentity digest', () => {
        const badDigest = {
            ...makeSampleCheckpoint(),
            buildIdentity: { gitCommit: 'a'.repeat(40), digest: 'short' },
        } as Record<string, unknown>;
        expect(() => readCheckpoint(writeRaw(badDigest))).toThrow(/digest/);
    });

    it('rejects invalid mode', () => {
        const badMode = { ...makeSampleCheckpoint(), mode: 'unknown' } as Record<string, unknown>;
        expect(() => readCheckpoint(writeRaw(badMode))).toThrow(/mode/);
    });

    it('rejects missing census field', () => {
        const noCensus = { ...makeSampleCheckpoint() } as Record<string, unknown>;
        delete noCensus['census'];
        expect(() => readCheckpoint(writeRaw(noCensus))).toThrow(/census/);
    });
});

describe('currentLibraryVersions', () => {
    it('returns non-empty version strings for all 4 ergots packages', () => {
        const v = currentLibraryVersions();
        expect(typeof v.scorex).toBe('string');
        expect(v.scorex.length).toBeGreaterThan(0);
        expect(typeof v.nipopow).toBe('string');
        expect(v.nipopow.length).toBeGreaterThan(0);
        expect(typeof v.avltree).toBe('string');
        expect(v.avltree.length).toBeGreaterThan(0);
        expect(typeof v.ergoscript).toBe('string');
        expect(v.ergoscript.length).toBeGreaterThan(0);
    });

    it('returned versions match a SemVer-shaped pattern', () => {
        const v = currentLibraryVersions();
        const semverish = /^\d+\.\d+\.\d+(?:[-+].*)?$/;
        expect(v.scorex).toMatch(semverish);
        expect(v.nipopow).toMatch(semverish);
        expect(v.avltree).toMatch(semverish);
        expect(v.ergoscript).toMatch(semverish);
    });
});
