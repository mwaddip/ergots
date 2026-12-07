import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ByteReader, blake2b256, parseHeader, serializeHeader } from '@ergots/scorex';
import { bytesToHex, hexToBytes } from './hex.mjs';
import { batchProofFromJson, headerFromJson, parseNodeJson } from './json-codec.mjs';

describe('nipopow-capture json-codec', () => {
  it('preserves the index digest bytes from JVM JSON', () => {
    const proof = batchProofFromJson({ indices: [{ index: 0, digest: '' }], proofs: [] });
    expect(proof.indices[0].digestHex).toBe('');
  });

  it('encodes an empty proof sibling as the wire sentinel', () => {
    const proof = batchProofFromJson({ indices: [], proofs: [{ digest: '', side: 1 }] });
    expect(proof.proofs[0].digestHex).toBe('00'.repeat(32));
  });

  it('preserves 64-digit v1 powSolutions.d precision on mainnet height 2 and derives exact node header ID', () => {
    const fixture = JSON.parse(readFileSync(
      new URL('../mainnet-validate/harness/test/fixtures/rest/h2-validation-fragments.json', import.meta.url),
      'utf8',
    ));
    const wireBytes = hexToBytes(fixture.headerBytes);
    const parsed = parseHeader(new ByteReader(wireBytes), { format: 'node' });
    const expectedId = bytesToHex(blake2b256(wireBytes));
    expect(expectedId).toBe('855fc5c9eed868b43ea2c3df99ec17dd9d903187d891e2365a89b98125c994b2');
    expect(parsed.autolykosSolution.powDistance.toString().length).toBeGreaterThanOrEqual(64);

    // Build raw JVM node JSON with an unquoted decimal integer for powSolutions.d.
    const rawJson = `{"id":"${expectedId}","version":${parsed.version},"parentId":"${bytesToHex(parsed.parentId)}",`
      + `"adProofsRoot":"${bytesToHex(parsed.adProofsRoot)}","stateRoot":"${bytesToHex(parsed.stateRoot)}",`
      + `"transactionsRoot":"${bytesToHex(parsed.transactionRoot)}","timestamp":${parsed.timestamp.toString()},`
      + `"nBits":${parsed.nBits},"height":${parsed.height},"extensionHash":"${bytesToHex(parsed.extensionRoot)}",`
      + `"powSolutions":{"pk":"${bytesToHex(parsed.autolykosSolution.minerPk)}",`
      + `"w":"${bytesToHex(parsed.autolykosSolution.powOnetimePk)}",`
      + `"n":"${bytesToHex(parsed.autolykosSolution.nonce)}","d":${parsed.autolykosSolution.powDistance.toString()}},`
      + `"votes":"${bytesToHex(parsed.votes)}"}`;

    // Control: naive JSON.parse (what res.json() did) rounds the 64-digit distance and corrupts the ID.
    const lossyId = bytesToHex(blake2b256(serializeHeader(headerFromJson(JSON.parse(rawJson)), { format: 'node' })));
    expect(lossyId).not.toBe(expectedId);

    // Lossless parseNodeJson preserves full BigInt precision and reproduces exact bytes and header ID.
    const header = headerFromJson(parseNodeJson(rawJson));
    const serialized = serializeHeader(header, { format: 'node' });
    expect(bytesToHex(serialized)).toBe(fixture.headerBytes);
    expect(bytesToHex(blake2b256(serialized))).toBe(expectedId);
  });

  it('round-trips v1 d = 0 (canonical 01 00) and wide d = 2^256 via parseNodeJson and format node', () => {
    const genPk = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
    for (const [dStr, tailHex] of [
      ['0', '0100'],
      [(1n << 256n).toString(), '2101' + '00'.repeat(32)],
    ]) {
      const rawJson = `{"id":"${'00'.repeat(32)}","version":1,"parentId":"${'00'.repeat(32)}",`
        + `"adProofsRoot":"${'00'.repeat(32)}","stateRoot":"${'00'.repeat(33)}",`
        + `"transactionsRoot":"${'00'.repeat(32)}","timestamp":1000000,"nBits":117440512,"height":6,`
        + `"extensionHash":"${'00'.repeat(32)}","powSolutions":{"pk":"${genPk}","w":"${genPk}",`
        + `"n":"${'00'.repeat(8)}","d":${dStr}},"votes":"000000"}`;
      const serialized = serializeHeader(headerFromJson(parseNodeJson(rawJson)), { format: 'node' });
      expect(bytesToHex(serialized).endsWith(tailHex)).toBe(true);
    }
  });
});
