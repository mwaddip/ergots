// SANTA JVM-blessed boundary pair over testnet tx multi-input-3 (h402800, cost 18415).
// accept@18415 + reject@18414 together pin the exact tx cost = 18415 block.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ByteReader } from '@ergots/scorex';
import type { Header } from '@ergots/scorex';
import { EvalError, parseSValue } from '@ergots/ergoscript';
import type { ErgoBox, PreHeader } from '@ergots/ergoscript';

import { parseTransaction, blockVersionContext } from '../../src/index.ts';
import { validateStateful } from '../../src/validate/stateful';
import { TxValidationError } from '../../src/errors';
import type { ChainParameters } from '../../src/types.ts';
import { TESTNET_GENESIS_STATE_DIGEST } from '../_helpers';
import { loadSantaTxEntries, nodeHeaderToSigma, parseNodeHeader, santaTxInputs } from './_santa-tx';

const hexToBytes = (h: string): Uint8Array => {
  const a = new Uint8Array(h.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return a;
};
const parseBox = (h: string): ErgoBox => {
  const sv = parseSValue({ tag: 'SBox' }, 0, new ByteReader(hexToBytes(h)), new Map());
  if (sv.kind !== 'Box') throw new Error(`parseSValue kind=${sv.kind}, expected Box`);
  return sv.value;
};

interface Entry {
  name: string;
  tx_bytes_hex: string;
  input_boxes_hex: string[];
  data_input_boxes_hex: string[];
  headers_hex: string[];
  preHeader: { version: number; parentId: string; timestamp: string; nBits: number; height: number; minerPk: string; votes: string };
  /** The vendored fixture captures the economic parameters without a voted block version;
   *  `depsFor` threads the pre-header's version through, as SANTA's engine does. */
  parameters: Omit<ChainParameters, 'blockVersion'>;
}

const vectorPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'conformance', 'cost-limit-boundary.json',
);
const vector = JSON.parse(fs.readFileSync(vectorPath, 'utf8')) as { entries: Entry[] };
const entry = (name: string): Entry => {
  const e = vector.entries.find((x) => x.name === name);
  if (!e) throw new Error(`entry ${name} not found`);
  return e;
};

function depsFor(e: Entry) {
  const blockVersion = e.preHeader.version;
  const tx = parseTransaction(hexToBytes(e.tx_bytes_hex), blockVersionContext(blockVersion));
  const inputBoxes = e.input_boxes_hex.map(parseBox);
  const dataInputBoxes = e.data_input_boxes_hex.map(parseBox);
  const nodeHeaders: Header[] = e.headers_hex.map(parseNodeHeader);
  const headers: Header[] = nodeHeaders.map(nodeHeaderToSigma);
  const ph = e.preHeader;
  const preHeader: PreHeader = {
    version: ph.version, parentId: nodeHeaders.length > 0 ? nodeHeaders[0]!.id : new Uint8Array(32), timestamp: BigInt(ph.timestamp),
    nBits: ph.nBits, height: ph.height, minerPk: hexToBytes(ph.minerPk), votes: hexToBytes(ph.votes),
  };
  const parameters: ChainParameters = { ...e.parameters, blockVersion };
  const stateContext = { headers, genesisStateDigest: TESTNET_GENESIS_STATE_DIGEST, preHeader, parameters };
  return { tx, deps: { inputBoxes, dataInputBoxes, stateContext } };
}

describe('SANTA cost-limit-boundary (jvm-blessed) — sigma-verification cost', () => {
  it('cost-limit-accept (maxBlockCost=18415) validates', () => {
    const { tx, deps } = depsFor(entry('cost-limit-accept'));
    expect(() => validateStateful(tx, deps)).not.toThrow();
  });

  it('cost-limit-reject (maxBlockCost=18414) rejects with cost-limit-exceeded', () => {
    const { tx, deps } = depsFor(entry('cost-limit-reject'));
    let err: unknown;
    try { validateStateful(tx, deps); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('cost-limit-exceeded');
  });
});

describe('StatefulDeps.accumulatedCost (ErgoTransaction.scala:356-459)', () => {
  const withBudget = (maxBlockCost: number, accumulatedCost?: number) => {
    const { tx, deps } = depsFor(entry('cost-limit-accept'));
    return {
      tx,
      deps: {
        ...deps,
        ...(accumulatedCost !== undefined ? { accumulatedCost } : {}),
        stateContext: {
          ...deps.stateContext,
          parameters: { ...deps.stateContext.parameters, maxBlockCost },
        },
      },
    };
  };

  it('defaults omitted accumulatedCost to 0 and returns the transaction cost', () => {
    const { tx, deps } = withBudget(18415);
    expect(validateStateful(tx, deps)).toBe(18415);
  });

  it('accepts when accumulatedCost + txCost === maxBlockCost and returns cumulative total', () => {
    const { tx, deps } = withBudget(20_000, 1_585);
    expect(validateStateful(tx, deps)).toBe(20_000);
  });

  it('rejects with cost-limit-exceeded when accumulatedCost leaves 1 unit too little', () => {
    const { tx, deps } = withBudget(20_000, 1_586);
    let err: unknown;
    try { validateStateful(tx, deps); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('cost-limit-exceeded');
  });

  it('rejects at init cost when accumulatedCost + initBlock > maxBlockCost', () => {
    const { tx, deps } = withBudget(20_000, 10_000);
    let err: unknown;
    try { validateStateful(tx, deps); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('cost-limit-exceeded');
  });

  it('threads cumulative cost across multiple transactions in a block', () => {
    const limit = 18415 * 2;
    const first = withBudget(limit, 0);
    const afterFirst = validateStateful(first.tx, first.deps);
    expect(afterFirst).toBe(18415);

    const second = withBudget(limit, afterFirst);
    const afterSecond = validateStateful(second.tx, second.deps);
    expect(afterSecond).toBe(18415 * 2);

    const third = withBudget(limit, afterSecond);
    expect(() => validateStateful(third.tx, third.deps)).toThrow(TxValidationError);
  });

  it('rejects mid-reduction with EvalError(cost-limit-exceeded) when accumulatedCost leaves too little JIT headroom', () => {
    // multi-input-3 has initBlock = 17_000 and input 0 is a bare P2PK (50 JitCost = 5 block units).
    // With maxBlockCost = 20_000 and accumulatedCost = 2_996, startBlock = 19_996 leaves 4 block units
    // (40 JitCost < 50), tripping reduceWith before post-eval accounting.
    const { tx, deps } = withBudget(20_000, 2_996);
    let err: unknown;
    try { validateStateful(tx, deps); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(EvalError);
    expect((err as EvalError).code).toBe('cost-limit-exceeded');
  });

  it('rejects safe-integer overflow on accumulatedCost + initBlock with exact sum', () => {
    const { tx, deps } = withBudget(1_000_000, Number.MAX_SAFE_INTEGER);
    let err: unknown;
    try { validateStateful(tx, deps); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('cost-limit-exceeded');
    expect((err as TxValidationError).message).toContain(String(BigInt(Number.MAX_SAFE_INTEGER) + 17_000n));
  });

  it('adds accumulatedCost on storage-rent inputs and enforces the exact cumulative boundary', () => {
    const rentEntry = loadSantaTxEntries('storage-rent-dust.json').find(
      (e) => e.name === 'rent-dust-value-equals-fee-accept',
    )!;
    const txCost = rentEntry.expected.cost!;
    const prior = 750;

    const ok = santaTxInputs(rentEntry, { ...rentEntry.parameters, maxBlockCost: prior + txCost });
    expect(validateStateful(ok.tx, { ...ok.deps, accumulatedCost: prior })).toBe(prior + txCost);

    const tight = santaTxInputs(rentEntry, { ...rentEntry.parameters, maxBlockCost: prior + txCost - 1 });
    let err: unknown;
    try { validateStateful(tight.tx, { ...tight.deps, accumulatedCost: prior }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('cost-limit-exceeded');
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid accumulatedCost (%s) with RangeError',
    (bad) => {
      const { tx, deps } = withBudget(1_000_000, bad);
      expect(() => validateStateful(tx, deps)).toThrow(RangeError);
    },
  );
});
