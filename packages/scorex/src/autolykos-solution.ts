// Wire format for AutolykosSolution (header context):
//
// Autolykos v1 (header version == 1):
//   [minerPk: 33 bytes][powOnetimePk: 33 bytes][nonce: 8 bytes]
//   [d_len: 1 byte][d_bytes: d_len bytes]
//
// Autolykos v2 (header version >= 2):
//   [minerPk: 33 bytes][nonce: 8 bytes] = 41 bytes total
//
// This matches sigma-rust AutolykosSolution::serialize_bytes(version, w).
// The `version` is the enclosing Header's version field.

import { ByteReader } from './reader.ts';
import { ByteWriter } from './writer.ts';
import { readFixed, writeFixed, EC_POINT_LEN } from './digests.ts';
import { ReaderError } from './errors.ts';

export interface AutolykosSolution {
  minerPk: Uint8Array;            // 33 bytes
  powOnetimePk: Uint8Array | null; // v1 only: 33 bytes
  nonce: Uint8Array;              // 8 bytes
  powDistance: bigint | null;     // v1 only: big-endian unsigned int from d_bytes
}

const NONCE_LEN = 8;

/**
 * Hook applied right after each header point (`minerPk`, and v1's
 * `powOnetimePk`) is read off the wire — before the next field is read. The
 * JVM decodes each point through `GroupElementSerializer.parse` as it reads
 * it (`ErgoHeader.scala:73-74` v1 `pk`/`w`, `:90` v2 `pk`): a bad point fails
 * before the caller can even attempt the next read. Returns the (possibly
 * normalized) bytes to store on the field.
 */
export type ValidatePointFn = (bytes: Uint8Array, field: 'minerPk' | 'powOnetimePk') => Uint8Array;

/**
 * Wire encoding basis for v1 Autolykos `powDistance`:
 *   - `'sigma'` (default): `sigma-state` `ErgoHeader.sigmaSerializer`
 *     (`ErgoHeader.scala:67,77`, `sigma.crypto.BigIntegers.scala:110-118`) -
 *     enforces signed-256 `d < 2^255` on parse and writes `d = 0n` as `d_len = 0` (`00`).
 *   - `'node'`: `ergo-core` `AutolykosV1SolutionSerializer`
 *     (`AutolykosSolution.scala:7,69,82-83`, `org.bouncycastle.util.BigIntegers`
 *     from `bcprov-jdk15to18 1.85.1`) - accepts any unsigned `d` up to 255 bytes on
 *     parse and writes `d = 0n` as `d_len = 1, [0x00]` (`01 00`).
 */
export type HeaderWireFormat = 'sigma' | 'node';

export interface AutolykosSolutionParseOptions {
  validatePoint?: ValidatePointFn;
  format?: HeaderWireFormat;
}

export interface AutolykosSolutionSerializeOptions {
  format?: HeaderWireFormat;
}

export function parseAutolykosSolution(
  reader: ByteReader,
  version: number,
  validatePointOrOpts?: ValidatePointFn | AutolykosSolutionParseOptions,
): AutolykosSolution {
  const validatePoint =
    typeof validatePointOrOpts === 'function' ? validatePointOrOpts : validatePointOrOpts?.validatePoint;
  const format: HeaderWireFormat =
    typeof validatePointOrOpts === 'function' ? 'sigma' : (validatePointOrOpts?.format ?? 'sigma');
  const minerPkBytes = readFixed(reader, EC_POINT_LEN, 'minerPk');
  const minerPk = validatePoint ? validatePoint(minerPkBytes, 'minerPk') : minerPkBytes;
  if (version === 1) {
    // Autolykos v1: additional fields
    const powOnetimePkBytes = readFixed(reader, EC_POINT_LEN, 'powOnetimePk');
    const powOnetimePk = validatePoint ? validatePoint(powOnetimePkBytes, 'powOnetimePk') : powOnetimePkBytes;
    const nonce = readFixed(reader, NONCE_LEN, 'nonce');
    const dLen = reader.readU8();
    // Always read `d`, even for dLen === 0: JVM ErgoHeader.scala:76-77 calls
    // `r.getBytes(dBytesLength)` unconditionally, so a 0-length read still
    // runs the window check (readBytes(0) -> checkPositionLimit()). Skipping
    // the read for dLen === 0 would silently skip that check.
    const dBytes = readFixed(reader, dLen, 'powDistance');
    let powDistance = 0n;
    for (const b of dBytes) {
      powDistance = (powDistance << 8n) | BigInt(b);
    }
    // sigma-state BigIntegers.fromUnsignedByteArray(d).toSignedBigIntValueExact
    // (ErgoHeader.scala:77) requires bitLength <= 255 (d < 2^255); ergo-core's
    // AutolykosV1SolutionSerializer (AutolykosSolution.scala:83) imposes no parse bound.
    if (format === 'sigma' && powDistance >= (1n << 255n)) {
      throw new ReaderError(`powDistance exceeds 256-bit signed range (JVM fitsIn256Bits)`, 'value-out-of-range');
    }
    return { minerPk, powOnetimePk, nonce, powDistance };
  } else {
    // Autolykos v2: only minerPk + nonce
    const nonce = readFixed(reader, NONCE_LEN, 'nonce');
    return { minerPk, powOnetimePk: null, nonce, powDistance: null };
  }
}

export function serializeAutolykosSolution(
  s: AutolykosSolution,
  version: number,
  opts: AutolykosSolutionSerializeOptions = {},
): Uint8Array {
  const format: HeaderWireFormat = opts.format ?? 'sigma';
  const w = new ByteWriter();
  writeFixed(w, s.minerPk, EC_POINT_LEN, 'minerPk');
  if (version === 1) {
    // Autolykos v1: write powOnetimePk, nonce, d_len, d_bytes
    if (!s.powOnetimePk) throw new Error('AutolykosSolution v1: powOnetimePk is required');
    if (s.powDistance === null) throw new Error('AutolykosSolution v1: powDistance is required');
    if (s.powDistance < 0n) {
      throw new RangeError(`AutolykosSolution v1: powDistance must be non-negative, got ${s.powDistance}`);
    }
    writeFixed(w, s.powOnetimePk, EC_POINT_LEN, 'powOnetimePk');
    writeFixed(w, s.nonce, NONCE_LEN, 'nonce');
    // Encode powDistance as big-endian unsigned bytes, minimal length.
    // sigma-state (ErgoHeader.scala:67 -> sigma.crypto.BigIntegers.scala:110-118)
    // strips the sole 0x00 byte for ZERO and emits d_len = 0 (empty d_bytes).
    // ergo-core (AutolykosSolution.scala:7,69 -> org.bouncycastle.util.BigIntegers
    // in bcprov-jdk15to18 1.85.1) checks `bytes[0] == 0 && bytes.length != 1`,
    // preserving [0x00] and emitting d_len = 1, [0x00].
    if (s.powDistance === 0n) {
      if (format === 'node') {
        w.writeU8(1);
        w.writeU8(0);
      } else {
        w.writeU8(0);
      }
    } else {
      // Encode BigInt as big-endian bytes, minimal length
      let d = s.powDistance;
      const dBytes: number[] = [];
      while (d > 0n) {
        dBytes.unshift(Number(d & 0xffn));
        d >>= 8n;
      }
      w.writeU8(dBytes.length);
      w.writeBytes(new Uint8Array(dBytes));
    }
  } else {
    // Autolykos v2: only nonce
    writeFixed(w, s.nonce, NONCE_LEN, 'nonce');
  }
  return w.toBytes();
}
