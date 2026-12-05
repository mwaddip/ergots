import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessMode } from './cli.js';

export interface BuildIdentity {
    gitCommit: string;
    digest: string;
}

/** Fingerprint the harness, workspace library builds, and the oracle build when used. */
export function currentBuildIdentity(mode: HarnessMode): BuildIdentity {
    const here = dirname(fileURLToPath(import.meta.url));
    const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim();
    const hash = createHash('sha256');

    function addFile(name: string, file: string): void {
        const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
        hash.update(JSON.stringify([name, digest]));
    }

    function addDirectory(prefix: string, root: string, extension: RegExp): void {
        const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
            .map((file) => ({ raw: file, normalized: file.replaceAll('\\', '/') }))
            .sort((a, b) => (a.normalized < b.normalized ? -1 : a.normalized > b.normalized ? 1 : 0));
        for (const { raw, normalized } of files) {
            if (extension.test(normalized)) {
                addFile(prefix + '/' + normalized, join(root, raw));
            }
        }
    }

    addDirectory('harness', here, /(?<!\.d)\.(?:js|ts)$/);
    const packages = join(here, '..', '..', '..', '..', 'packages');
    for (const pkg of ['scorex', 'avltree', 'ergoscript', 'transaction']) {
        addDirectory(pkg, join(packages, pkg, 'dist'), /\.js$/);
    }
    if (mode === 'oracle') {
        let entry: string;
        try {
            entry = createRequire(import.meta.url).resolve('ergo-lib-wasm-nodejs');
        } catch (error) {
            throw new Error('oracle mode requires the pinned ergo-lib-wasm-nodejs build', { cause: error });
        }
        addDirectory('oracle', dirname(entry), /\.(?:js|wasm)$/);
    }

    return { gitCommit, digest: hash.digest('hex') };
}

/** Require the build and revision that produced the saved progress. */
export function assertSameBuild(saved: BuildIdentity, current: BuildIdentity): void {
    if (saved.gitCommit !== current.gitCommit || saved.digest !== current.digest) {
        throw new Error(
            `checkpoint build identity ${saved.gitCommit}/${saved.digest} does not match ` +
            `the current build identity ${current.gitCommit}/${current.digest}; ` +
            'to start a new walk, pass a fresh --checkpoint-path with --start-height',
        );
    }
}
