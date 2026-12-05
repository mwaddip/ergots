import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/main.js';
import { lockWalkOutputs } from '../src/walk-lock.js';

const mocks = vi.hoisted(() => ({ getInfo: vi.fn(), assemble: vi.fn() }));

vi.mock('../src/rest/node-client.js', () => ({
    NodeRestError: class extends Error {},
    NodeClient: class {
        getInfo = mocks.getInfo;
        close() {}
        getHeaderIdsAtHeight() { return ['header']; }
        getValidationFragments() {
            const { headerBytes } = JSON.parse(readFileSync(new URL('./fixtures/rest/h2-validation-fragments.json', import.meta.url), 'utf8'));
            return { headerBytes };
        }
    },
}));
vi.mock('../src/rest/indexer-client.js', () => ({
    IndexerRestError: class extends Error {},
    IndexerClient: class { close() {} },
}));
vi.mock('../src/bundle-assembler.js', () => ({
    BundleAssembler: class { assemble = mocks.assemble; },
}));
vi.mock('../src/validate-block.js', () => ({
    validateBlock() {},
    V2_ACTIVATION_HEIGHT_MAINNET: 417792,
}));
const silenceStderr = () => vi.spyOn(process.stderr, 'write').mockReturnValue(true);

describe('walk state', () => {
    let dir: string;
    let checkpoint: string;
    let report: string;
    let stderr: ReturnType<typeof silenceStderr>;
    const nodeUrl = 'http://localhost:9052';

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'ergots-walk-test-'));
        checkpoint = join(dir, 'checkpoint.json');
        report = join(dir, 'error-report.json');
        mocks.getInfo.mockReset().mockResolvedValue({ fullHeight: 4 });
        mocks.assemble.mockReset().mockImplementation(async (height: number) => ({
            height, transactions: [], headerBytes: new Uint8Array(0),
        }));
        stderr = silenceStderr();
    });

    afterEach(() => {
        stderr.mockRestore();
        rmSync(dir, { recursive: true, force: true });
    });

    function run(maxHeight: number, url = nodeUrl, path = checkpoint, errorPath = report): Promise<number> {
        return main([
            '--mode', 'lib', '--max-height', String(maxHeight), '--node-url', url,
            '--checkpoint-path', path, '--error-report-path', errorPath,
        ]);
    }

    function saved() {
        return JSON.parse(readFileSync(checkpoint, 'utf8'));
    }

    it('records the build and Git identities on disk', async () => {
        expect(await run(2)).toBe(0);
        expect(saved().buildIdentity).toEqual({
            gitCommit: expect.stringMatching(/^[0-9a-f]{40}$/),
            digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
    });

    it.each(['gitCommit', 'digest'])('refuses a checkpoint with a different build identity %s', async (field) => {
        expect(await run(2)).toBe(0);
        const c = saved();
        const length = field === 'gitCommit' ? 40 : 64;
        c.buildIdentity[field] = '0'.repeat(length);
        writeFileSync(checkpoint, JSON.stringify(c));
        expect(await run(3)).toBe(1);
        expect(stderr.mock.calls.flat().join('')).toMatch(/build identity/i);
    });

    it('preserves the first height on resume', async () => {
        expect(await run(2)).toBe(0);
        expect(await run(3)).toBe(0);
        expect(saved()).toMatchObject({ firstHeight: 2, lastValidatedHeight: 3 });
    });

    it('reports the first height on a halt', async () => {
        mocks.assemble.mockRejectedValueOnce(new Error('unavailable'));
        expect(await run(3)).toBe(1);
        expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ firstHeight: 2, height: 2 });
    });

    it('records tip completion at the observed tip', async () => {
        expect(await run(4)).toBe(0);
        expect(saved().tipReachedAt).toEqual(expect.any(String));
    });

    it('clears tip completion when a resume stops below the new tip', async () => {
        mocks.getInfo.mockResolvedValueOnce({ fullHeight: 2 });
        expect(await run(2)).toBe(0);
        expect(await run(3)).toBe(0);
        expect(saved().tipReachedAt).toBeUndefined();
    });

    it('leaves tip completion absent on a capped new walk', async () => {
        expect(await run(2)).toBe(0);
        expect(saved().tipReachedAt).toBeUndefined();
    });

    it('clears a stale tip timestamp when a new cap leaves no blocks to walk', async () => {
        mocks.getInfo.mockResolvedValueOnce({ fullHeight: 2 });
        expect(await run(2)).toBe(0);
        mocks.assemble.mockClear();
        expect(await run(2)).toBe(0);
        expect(saved().tipReachedAt).toBeUndefined();
        expect(mocks.assemble).not.toHaveBeenCalled();
    });

    it('rejects a node URL mismatch before contacting the node', async () => {
        expect(await run(2)).toBe(0);
        mocks.getInfo.mockClear();
        expect(await run(3, 'http://localhost:9053')).toBe(1);
        expect(stderr.mock.calls.flat().join('')).toMatch(/node URL.*9052.*9053/i);
        expect(mocks.getInfo).not.toHaveBeenCalled();
    });

    it.each(['checkpoint', 'report'])('excludes a second walk sharing a fresh %s path', async (shared) => {
        let release!: () => void;
        const started = new Promise<void>((ready) => {
            mocks.getInfo.mockImplementationOnce(() => {
                ready();
                return new Promise((resolve) => {
                    release = () => resolve({ fullHeight: 4 });
                });
            });
        });
        const first = run(2);
        await Promise.race([started, first.then(() => {
            throw new Error('first walk exited before reaching the node');
        })]);
        try {
            expect(existsSync(checkpoint)).toBe(false);
            const path = shared === 'checkpoint' ? checkpoint : join(dir, 'other.json');
            const errorPath = shared === 'report' ? report : join(dir, 'other-report.json');
            expect(await run(2, nodeUrl, path, errorPath)).toBe(1);
            expect(stderr.mock.calls.flat().join('')).toMatch(/locked/i);
        } finally {
            release();
            await first;
        }
        expect(await run(3)).toBe(0);
    });

    it('reclaims a stale lock left behind by a dead process', () => {
        const lockPath = checkpoint + '.lock';
        // PID 2147483647 is outside active process ranges across OSes.
        writeFileSync(lockPath, '2147483647\n');
        const release = lockWalkOutputs([checkpoint, report]);
        try {
            expect(readFileSync(lockPath, 'utf8').trim()).toBe(String(process.pid));
        } finally {
            release();
        }
        expect(existsSync(lockPath)).toBe(false);
    });

    it('rejects duplicate walk output paths', () => {
        expect(() => lockWalkOutputs([checkpoint, checkpoint])).toThrow(/must be distinct/);
    });

    it('ignores already-removed lock files during release', () => {
        const release = lockWalkOutputs([checkpoint, report]);
        rmSync(checkpoint + '.lock');
        expect(() => release()).not.toThrow();
        expect(existsSync(report + '.lock')).toBe(false);
    });

    it('surfaces census-dir-unwritable before taking walk locks when census directory is absent', async () => {
        const missingCensus = join(dir, 'no-such-dir', 'census.json');
        const code = await main([
            '--mode', 'ids', '--census', missingCensus, '--max-height', '2',
            '--node-url', nodeUrl, '--checkpoint-path', checkpoint, '--error-report-path', report,
        ]);
        expect(code).toBe(1);
        expect(stderr.mock.calls.flat().join('')).toMatch(/census-dir-unwritable|not writable|does not exist/i);
    });
});
