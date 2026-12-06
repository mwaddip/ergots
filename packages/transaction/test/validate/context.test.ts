import { describe, it, expect } from 'vitest';
import { promoteCandidate } from '../../src/context';
import { hexToBytes } from '../_helpers';

describe('context helpers', () => {
  it('promoteCandidate assigns txId + index, preserving the body', () => {
    const cand = { value: 5n, ergoTreeBytes: hexToBytes('0008cd' + '02'.repeat(33)), creationHeight: 1, tokens: [], registers: {} };
    const txId = hexToBytes('ab'.repeat(32));
    const box = promoteCandidate(cand as any, txId, 2);
    expect(box.value).toBe(5n);
    expect(box.index).toBe(2);
    expect(Array.from(box.txId)).toEqual(Array.from(txId));
  });
});
