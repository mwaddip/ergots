import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function tryRemoveStaleLock(lockPath: string): boolean {
    let raw: string;
    try {
        raw = readFileSync(lockPath, 'utf8').trim();
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (!/^[1-9]\d*$/.test(raw)) return false;
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid) || isProcessAlive(pid)) return false;
    try {
        unlinkSync(lockPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return true;
}

function acquireLockFile(lockPath: string): void {
    const fd = openSync(lockPath, 'wx');
    try {
        writeSync(fd, `${process.pid}\n`);
    } finally {
        closeSync(fd);
    }
}

/** Reserve the walk's outputs before writing any of them. */
export function lockWalkOutputs(paths: readonly string[]): () => void {
    const outputs = paths.map((path) => resolve(path));
    if (new Set(outputs).size !== outputs.length) {
        throw new Error('walk output paths must be distinct');
    }
    const locked: string[] = [];
    const release = () => {
        const toRemove = locked.splice(0, locked.length);
        for (const lockPath of toRemove) {
            try {
                unlinkSync(lockPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
    };

    try {
        for (const path of outputs) {
            const lockPath = path + '.lock';
            try {
                acquireLockFile(lockPath);
                locked.push(lockPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                    if (tryRemoveStaleLock(lockPath)) {
                        try {
                            acquireLockFile(lockPath);
                            locked.push(lockPath);
                            continue;
                        } catch (retryError) {
                            if ((retryError as NodeJS.ErrnoException).code === 'EEXIST') {
                                throw new Error(`walk output is locked: ${path} (${lockPath})`);
                            }
                            throw retryError;
                        }
                    }
                    throw new Error(`walk output is locked: ${path} (${lockPath})`);
                }
                throw error;
            }
        }
    } catch (error) {
        release();
        throw error;
    }
    return release;
}
