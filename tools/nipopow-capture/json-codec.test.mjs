import { describe, expect, it } from 'vitest';
import { batchProofFromJson } from './json-codec.mjs';

describe('nipopow-capture json-codec', () => {
  it('preserves the index digest bytes from JVM JSON', () => {
    const proof = batchProofFromJson({ indices: [{ index: 0, digest: '' }], proofs: [] });
    expect(proof.indices[0].digestHex).toBe('');
  });

  it('encodes an empty proof sibling as the wire sentinel', () => {
    const proof = batchProofFromJson({ indices: [], proofs: [{ digest: '', side: 1 }] });
    expect(proof.proofs[0].digestHex).toBe('00'.repeat(32));
  });
});
