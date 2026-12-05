import { describe, expect, it } from 'vitest';
import { prove, proveWithReader, type PopowHeaderReader } from '../src/prover.ts';
import type { PoPowHeader } from '../src/popow-header.ts';

const fields = ['m', 'k'] as const;
const invalidValues = [NaN, Infinity, 1.5, -1, 0];

function unexpectedRead(): never {
  throw new Error('proof construction began before parameter validation');
}

function makeReader(headersHeight: PopowHeaderReader['headersHeight']): PopowHeaderReader {
  return {
    headersHeight,
    popowHeaderById: unexpectedRead,
    popowHeaderAtHeight: unexpectedRead,
    lastHeaders: unexpectedRead,
    bestHeadersAfter: unexpectedRead,
  };
}

describe.each(fields)('prover parameter %s', field => {
  it.each(invalidValues)('rejects %s before inspecting the in-memory chain', value => {
    const chain = new Proxy<PoPowHeader[]>([], { get: unexpectedRead });
    expect(() => prove(chain, { m: 1, k: 1, [field]: value })).toThrow(
      expect.objectContaining({ name: 'ProofBuildError', code: `invalid-${field}` }),
    );
  });

  it.each(invalidValues)('rejects %s before contacting the reader', async value => {
    await expect(proveWithReader(makeReader(unexpectedRead), { m: 1, k: 1, [field]: value }))
      .rejects.toMatchObject({ name: 'ProofBuildError', code: `invalid-${field}` });
  });

  it('accepts 257 in parameter validation and fails with chain-too-short on an undersized in-memory chain', () => {
    // PoPowParams.scala:23-28 (Ergo v6.0.8) permits 257. The chain needs m + k headers.
    const chain = new Proxy<PoPowHeader[]>([], {
      get: (_target, key) => key === 'length' ? 257 : unexpectedRead(),
    });
    expect(() => prove(chain, { m: 1, k: 1, [field]: 257 })).toThrow(
      expect.objectContaining({ name: 'ProofBuildError', code: 'chain-too-short' }),
    );
  });

  it('accepts 257 in parameter validation and fails with chain-too-short on an undersized reader chain', async () => {
    await expect(proveWithReader(makeReader(async () => 257), { m: 1, k: 1, [field]: 257 }))
      .rejects.toMatchObject({ name: 'ProofBuildError', code: 'chain-too-short' });
  });
});
