import { ByteReader, deriveHeaderId, parseHeader, ReaderError, type Header } from '@ergots/scorex';
import { ProofParseError } from './errors.ts';

const FIELD_PRIME = (1n << 256n) - (1n << 32n) - 977n;
const SQRT_EXPONENT = (FIELD_PRIME + 1n) / 4n;

/**
 * Decode the 33 bytes read for pk or w (Ergo v6.0.8, AutolykosSolution.scala:78-84,102-105).
 * A zero tag yields canonical infinity. The JVM delegates finite points to
 * Bouncy Castle (sigma-state v6.0.7, GroupElementSerializer.scala:20-41,
 * CryptoContextJvm.scala:29-30).
 */
function decodePoint(bytes: Uint8Array, field: 'minerPk' | 'powOnetimePk'): Uint8Array {
  const tag = bytes[0];
  if (tag === 0) return new Uint8Array(bytes.length);
  if (tag !== 2 && tag !== 3) {
    throw new ProofParseError(`${field}: invalid compressed point tag ${tag}`, 'invalid-header-point');
  }

  let x = 0n;
  for (const byte of bytes.subarray(1)) {
    x = (x << 8n) | BigInt(byte);
  }
  if (x >= FIELD_PRIME) {
    throw new ProofParseError(`${field}: x coordinate is outside the secp256k1 field`, 'invalid-header-point');
  }

  const rhs = (x * x * x + 7n) % FIELD_PRIME;
  // p ≡ 3 mod 4, so a square root candidate is rhs^((p + 1) / 4).
  let y = 1n;
  let power = rhs;
  for (let exponent = SQRT_EXPONENT; exponent > 0n; exponent >>= 1n) {
    if ((exponent & 1n) === 1n) y = (y * power) % FIELD_PRIME;
    power = (power * power) % FIELD_PRIME;
  }
  if ((y * y) % FIELD_PRIME !== rhs) {
    throw new ProofParseError(`${field}: compressed point is outside the secp256k1 curve`, 'invalid-header-point');
  }
  // The prime-order curve has no point with y = 0. The tag selects one of
  // the two opposite-parity roots, so these compressed bytes are canonical.
  return bytes;
}

/**
 * Parse the node header used in a PoPowHeader or suffix tail. The node hashes
 * the serialized header object (Ergo v6.0.8, NipopowProof.scala:218-234,
 * PoPowHeader.scala:159-166, HeaderSerializer.scala:77-80, Header.scala:62,
 * BytesSerializable.scala:12).
 */
export function parseProofHeader(reader: ByteReader): Header {
  const header = parseHeader(reader, { validatePoint: decodePoint, format: 'node' });
  header.id = deriveHeaderId(header, { format: 'node' });
  return header;
}

/**
 * Parse one Ergo node header from a `ByteReader` using `format: 'node'`,
 * curve-point decoding/normalization (`decodePoint`), and canonical node ID
 * derivation (`Header.scala:62`, `BytesSerializable.scala:12`). Leaves any
 * trailing bytes unread in `reader` (matching `ErgoSerializer.parseBytes`,
 * `ErgoSerializer.scala:27-30`) and wraps `ReaderError` as `ProofParseError`.
 */
export function parseNodeHeaderFromReader(reader: ByteReader): Header {
  try {
    return parseProofHeader(reader);
  } catch (e) {
    if (e instanceof ProofParseError) throw e;
    if (e instanceof ReaderError) throw new ProofParseError(e.message, e.code);
    throw e;
  }
}

/**
 * Parse a standalone Ergo node header from wire bytes using `format: 'node'`,
 * curve-point decoding/normalization (`decodePoint`), and canonical node ID
 * derivation (`Header.scala:62`, `BytesSerializable.scala:12`). Rejects
 * undeclared trailing bytes and wraps `ReaderError` as `ProofParseError`.
 */
export function parseNodeHeader(bytes: Uint8Array): Header {
  const reader = new ByteReader(bytes);
  const header = parseNodeHeaderFromReader(reader);
  if (!reader.isExhausted) {
    throw new ProofParseError(
      `header: ${reader.remaining} trailing bytes after end of header`,
      'trailing-bytes',
    );
  }
  return header;
}
