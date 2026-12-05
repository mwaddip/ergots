import { describe, expect, it } from 'vitest';
import { blake2b256, ByteWriter, serializeHeader } from '@ergots/scorex';
import { parseProof, serializeProof } from '../src/proof.ts';
import { ProofParseError } from '../src/errors.ts';
import { buildSyntheticProof, hexToBytes } from './helpers.ts';

// SANTA vectors/wire/v6/authored/Constant.group_element_compressed_prefix.json @ 889e518.
// The leading byte is the SGroupElement type tag. The remaining bytes are the point.
// ge-constant-05-generator-reject#0: errored.
const badTag = hexToBytes('070579be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798').subarray(1);
// ge-constant-02-generator-accept#1: accepted, byte-identical.
const even = hexToBytes('070279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798').subarray(1);
// ge-constant-03-generator-accept#2: accepted, byte-identical.
const odd = hexToBytes('070379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798').subarray(1);

// secp256k1 prime p = 2^256 - 2^32 - 977 (big-endian 32 bytes).
const FIELD_PRIME_BYTES = hexToBytes('fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f');

function proofWithHeaders() {
  const proof = buildSyntheticProof({ prefixHeights: [1], suffixHeadHeight: 2, suffixTailHeights: [3] });
  const genesisId = proof.prefix[0]!.header.id;
  proof.prefix[0]!.interlinks = [genesisId];
  proof.suffixHead.interlinks = [genesisId];
  return proof;
}

/**
 * Rebuild a serialized proof whose single suffix-tail header is replaced by
 * arbitrary raw header bytes (keeping the rest of the proof unchanged).
 */
function proofBytesWithRawSuffixTailHeader(
  baseProof: ReturnType<typeof proofWithHeaders>,
  rawTailHeader: Uint8Array,
): Uint8Array {
  const canonicalTail = serializeHeader(baseProof.suffixTail[0]!);
  const baseBytes = serializeProof(baseProof);
  // Layout at end of proof: [...beforeTail, vlq(canonicalTail.length), ...canonicalTail, continuousByte]
  const lenWriter = new ByteWriter();
  lenWriter.writeVlqU(canonicalTail.length);
  const oldLenBytes = lenWriter.toBytes();
  const tailEntryLen = oldLenBytes.length + canonicalTail.length;
  const continuousByte = baseBytes[baseBytes.length - 1]!;
  const beforeTail = baseBytes.subarray(0, baseBytes.length - 1 - tailEntryLen);

  const w = new ByteWriter();
  w.writeBytes(beforeTail);
  w.writeVlqU(rawTailHeader.length);
  w.writeBytes(rawTailHeader);
  w.writeU8(continuousByte);
  return w.toBytes();
}

describe('parseProof header points', () => {
  const locations = [
    { name: 'prefix', getHeader: (p: ReturnType<typeof proofWithHeaders>) => p.prefix[0]!.header },
    { name: 'suffix head', getHeader: (p: ReturnType<typeof proofWithHeaders>) => p.suffixHead.header },
    { name: 'suffix tail', getHeader: (p: ReturnType<typeof proofWithHeaders>) => p.suffixTail[0]! },
  ];

  it.each(locations)('rejects an invalid miner key tag in the $name', ({ getHeader }) => {
    const proof = proofWithHeaders();
    getHeader(proof).autolykosSolution.minerPk = badTag;
    expect(() => parseProof(serializeProof(proof))).toThrow(
      expect.objectContaining({ name: ProofParseError.name, code: 'invalid-header-point' }),
    );
  });

  it.each([1, 4, 5, 6, 7])('rejects invalid compressed point tag %d', tag => {
    // sigma-state v6.0.7 GroupElementSerializer.scala:35-42, CryptoContextJvm.scala:29-30:
    // only tag 0 (infinity) and compressed tags 2 and 3 are valid.
    const point = new Uint8Array(even);
    point[0] = tag;
    const proof = proofWithHeaders();
    proof.suffixHead.header.autolykosSolution.minerPk = point;
    expect(() => parseProof(serializeProof(proof))).toThrow(
      expect.objectContaining({ name: ProofParseError.name, code: 'invalid-header-point' }),
    );
  });

  it('rejects an invalid version 1 one-time key tag', () => {
    const proof = proofWithHeaders();
    const header = proof.suffixHead.header;
    header.version = 1;
    header.autolykosSolution.powOnetimePk = badTag;
    header.autolykosSolution.powDistance = 1n;
    expect(() => parseProof(serializeProof(proof))).toThrow(
      expect.objectContaining({ code: 'invalid-header-point', message: expect.stringContaining('powOnetimePk') }),
    );
  });

  it('rejects an x coordinate outside the field', () => {
    // SANTA vectors/eval/v5/authored/GroupElement.canonical_bytes.json @ 889e518.
    // invalid-point-eq-errored#1: point 02 || ff × 32, errored.
    const point = new Uint8Array(33).fill(0xff);
    point[0] = 2;
    const proof = proofWithHeaders();
    proof.suffixHead.header.autolykosSolution.minerPk = point;
    expect(() => parseProof(serializeProof(proof))).toThrow(
      expect.objectContaining({ code: 'invalid-header-point', message: expect.stringContaining('coordinate') }),
    );
  });

  it('rejects x equal to the secp256k1 field prime p', () => {
    // sigma-state v6.0.7 GroupElementSerializer.scala:35-42, CryptoContextJvm.scala:29-30:
    // Bouncy Castle rejects x >= p (x = p = 2^256 - 2^32 - 977 is outside F_p).
    const point = new Uint8Array(33);
    point[0] = 2;
    point.set(FIELD_PRIME_BYTES, 1);
    const proof = proofWithHeaders();
    proof.suffixHead.header.autolykosSolution.minerPk = point;
    expect(() => parseProof(serializeProof(proof))).toThrow(
      expect.objectContaining({ code: 'invalid-header-point', message: expect.stringContaining('coordinate') }),
    );
  });

  it('rejects a field coordinate whose curve equation has no square root', () => {
    // sigma-state v6.0.7 GroupElementSerializer.scala:35-42, CryptoContextJvm.scala:29-30:
    // secp256k1 y² = x³ + 7 (mod p); at x = 0, 7 is a quadratic nonresidue mod p.
    const point = new Uint8Array(33);
    point[0] = 2;
    const proof = proofWithHeaders();
    proof.suffixHead.header.autolykosSolution.minerPk = point;
    expect(() => parseProof(serializeProof(proof))).toThrow(
      expect.objectContaining({ code: 'invalid-header-point', message: expect.stringContaining('curve') }),
    );
  });

  it.each([{ tag: 2, point: even }, { tag: 3, point: odd }])(
    'round-trips the compressed point with tag $tag',
    ({ point }) => {
      const proof = proofWithHeaders();
      proof.suffixHead.header.autolykosSolution.minerPk = point;
      const bytes = serializeProof(proof);
      expect(serializeProof(parseProof(bytes))).toEqual(bytes);
    },
  );

  function proofWithInfinityPayload() {
    // SANTA vectors/eval/v5/authored/GroupElement.canonical_bytes.json @ 889e518.
    // garbage-identity-getEncoded#4: point 00 || aa × 32, re-encodes as 33 zeros.
    const point = new Uint8Array(33).fill(0xaa);
    point[0] = 0;
    const proof = proofWithHeaders();
    proof.suffixHead.header.autolykosSolution.minerPk = point;
    return proof;
  }

  it('serializes a zero-led point as canonical infinity', () => {
    const proof = proofWithInfinityPayload();
    const parsed = parseProof(serializeProof(proof));
    proof.suffixHead.header.autolykosSolution.minerPk.fill(0);
    expect(serializeProof(parsed)).toEqual(serializeProof(proof));
  });

  it('hashes the canonical header bytes for the header ID on non-canonical infinity', () => {
    const proof = proofWithInfinityPayload();
    const parsed = parseProof(serializeProof(proof));
    proof.suffixHead.header.autolykosSolution.minerPk.fill(0);
    expect(parsed.suffixHead.header.id).toEqual(blake2b256(serializeHeader(proof.suffixHead.header)));
  });

  it('hashes canonical header bytes for a v2 header with a non-zero new-fields size byte', () => {
    // Ergo v6.0.8 HeaderSerializer.scala:35-38,61-71, Header.scala:62:
    // for v2..v4 the new-fields size byte is read and discarded; re-serialization writes 0x00.
    const proof = proofWithHeaders();
    const canonical = serializeHeader(proof.suffixTail[0]!);
    const nonCanonical = new Uint8Array(canonical);
    // Offset 171 is the v2 unparsedBytes length prefix (1 + 32*3 + 33 + 1 + 32 + 4 + 1 + 3).
    expect(nonCanonical[171]).toBe(0);
    nonCanonical[171] = 5;

    const parsed = parseProof(proofBytesWithRawSuffixTailHeader(proof, nonCanonical));
    const tail = parsed.suffixTail[0]!;
    expect(blake2b256(nonCanonical)).not.toEqual(blake2b256(canonical));
    expect(tail.id).toEqual(blake2b256(serializeHeader(tail)));
    expect(tail.id).toEqual(blake2b256(canonical));
  });

  it('reports invalid-header-point before reading subsequent truncated header fields', () => {
    // A complete malformed minerPk fails point validation before the remaining
    // header fields (nonce) are read, whereas an incomplete minerPk reports truncated.
    const proof = proofWithHeaders();
    proof.suffixTail[0]!.autolykosSolution.minerPk = badTag;
    const rawWithBadTag = serializeHeader(proof.suffixTail[0]!);
    // Solution starts at 172 for v2 (after unparsedBytes length byte 0x00 at 171);
    // keep the full 33-byte bad minerPk (172..205) and drop the 8-byte nonce.
    const truncatedAfterBadPoint = rawWithBadTag.subarray(0, 205);
    expect(() => parseProof(proofBytesWithRawSuffixTailHeader(proof, truncatedAfterBadPoint))).toThrow(
      expect.objectContaining({ name: ProofParseError.name, code: 'invalid-header-point' }),
    );

    const truncatedMidPoint = rawWithBadTag.subarray(0, 182);
    expect(() => parseProof(proofBytesWithRawSuffixTailHeader(proof, truncatedMidPoint))).toThrow(
      expect.objectContaining({ name: ProofParseError.name, code: 'truncated' }),
    );
  });

  it('hashes canonical header bytes for an over-long VLQ timestamp encoding', () => {
    // Ergo v6.0.8 HeaderSerializer.scala:26, Header.scala:62:
    // timestamp at offset 130 (0x00 -> 0x80 0x00).
    const proof = proofWithHeaders();
    const canonical = serializeHeader(proof.suffixTail[0]!);
    expect(canonical[130]).toBe(0x00);

    const w = new ByteWriter();
    w.writeBytes(canonical.subarray(0, 130));
    w.writeBytes(new Uint8Array([0x80, 0x00])); // over-long VLQ 0n
    w.writeBytes(canonical.subarray(131));
    const nonCanonical = w.toBytes();

    const parsed = parseProof(proofBytesWithRawSuffixTailHeader(proof, nonCanonical));
    const tail = parsed.suffixTail[0]!;
    expect(tail.timestamp).toBe(0n);
    expect(blake2b256(nonCanonical)).not.toEqual(blake2b256(canonical));
    expect(tail.id).toEqual(blake2b256(serializeHeader(tail)));
    expect(tail.id).toEqual(blake2b256(canonical));
  });

  it('hashes canonical header bytes for an over-long VLQ height encoding', () => {
    // Ergo v6.0.8 HeaderSerializer.scala:29, Header.scala:62:
    // height at offset 167 (0x03 -> 0x83 0x00).
    const proof = proofWithHeaders();
    const canonical = serializeHeader(proof.suffixTail[0]!);
    expect(canonical[167]).toBe(0x03);

    const w = new ByteWriter();
    w.writeBytes(canonical.subarray(0, 167));
    w.writeBytes(new Uint8Array([0x83, 0x00])); // over-long VLQ 3
    w.writeBytes(canonical.subarray(168));
    const nonCanonical = w.toBytes();

    const parsed = parseProof(proofBytesWithRawSuffixTailHeader(proof, nonCanonical));
    const tail = parsed.suffixTail[0]!;
    expect(tail.height).toBe(3);
    expect(blake2b256(nonCanonical)).not.toEqual(blake2b256(canonical));
    expect(tail.id).toEqual(blake2b256(serializeHeader(tail)));
    expect(tail.id).toEqual(blake2b256(canonical));
  });

  it('hashes canonical header bytes for a non-minimal v1 powDistance d encoding', () => {
    // Ergo v6.0.8 AutolykosSolution.scala:69,74-75, Header.scala:62:
    // d = 1n encoded as d_len = 2, [0x00, 0x01] re-serializes canonically as d_len = 1, [0x01].
    const proof = proofWithHeaders();
    const header = proof.suffixTail[0]!;
    header.version = 1;
    header.autolykosSolution.powOnetimePk = new Uint8Array(33);
    header.autolykosSolution.powDistance = 1n;

    const canonical = serializeHeader(header);
    // For v1 there is no unparsedBytes byte; solution starts at 171, d_len at 171 + 33 + 33 + 8 = 245.
    expect(canonical[245]).toBe(1);
    expect(canonical[246]).toBe(1);

    const w = new ByteWriter();
    w.writeBytes(canonical.subarray(0, 245));
    w.writeBytes(new Uint8Array([0x02, 0x00, 0x01]));
    const nonCanonical = w.toBytes();

    const parsed = parseProof(proofBytesWithRawSuffixTailHeader(proof, nonCanonical));
    const tail = parsed.suffixTail[0]!;
    expect(tail.autolykosSolution.powDistance).toBe(1n);
    expect(blake2b256(nonCanonical)).not.toEqual(blake2b256(canonical));
    expect(tail.id).toEqual(blake2b256(serializeHeader(tail)));
    expect(tail.id).toEqual(blake2b256(canonical));
  });
});
