import { describe, expect, it } from 'vitest'
import {
  ByteWriter,
  PowZeroTargetError,
  encodeVlqZigZag,
  serializeAutolykosSolution,
  verifyAutolykosV2,
} from '../src/index.ts'
import type { AutolykosSolution, Header } from '../src/index.ts'

describe('SCX-01: verifyAutolykosV2 throws PowZeroTargetError before hashing', () => {
  it('throws PowZeroTargetError BEFORE serializing header / computing hit when decoded nBits == 0', () => {
    // Deliberately supply a 0-byte parentId so serializeHeaderWithoutPow would throw
    // if reached before target validation. Getting PowZeroTargetError proves the
    // zero-target division check runs first (matching JVM Autolykos2PowValidation.scala:176).
    const malformedHeader: Header = {
      version: 2,
      id: new Uint8Array(32),
      parentId: new Uint8Array(0),
      adProofsRoot: new Uint8Array(32),
      transactionRoot: new Uint8Array(32),
      stateRoot: new Uint8Array(33),
      timestamp: 0n,
      nBits: 0x01000000,
      height: 100,
      extensionRoot: new Uint8Array(32),
      autolykosSolution: {
        minerPk: new Uint8Array(33),
        powOnetimePk: null,
        nonce: new Uint8Array(8),
        powDistance: null,
      },
      votes: new Uint8Array(3),
      unparsedBytes: new Uint8Array(0),
    }

    for (const nBits of [0, 0x01000000, 0x02000000, 0x03000000]) {
      let caught: unknown
      try {
        verifyAutolykosV2({ ...malformedHeader, nBits })
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(PowZeroTargetError)
      expect((caught as PowZeroTargetError).code).toBe('pow-zero-target')
    }
  })
})

describe('SCX-02: signed i64 bounds on ZigZag VLQ encoders', () => {
  const I64_MIN = -(1n << 63n)
  const I64_MAX = (1n << 63n) - 1n

  it('encodeVlqZigZag accepts i64 boundaries and rejects out-of-range BigInts', () => {
    expect(encodeVlqZigZag(I64_MIN).length).toBeGreaterThan(0)
    expect(encodeVlqZigZag(I64_MAX).length).toBeGreaterThan(0)
    expect(() => encodeVlqZigZag(I64_MIN - 1n)).toThrow(RangeError)
    expect(() => encodeVlqZigZag(I64_MAX + 1n)).toThrow(RangeError)
    expect(() => encodeVlqZigZag(1n << 100n)).toThrow(RangeError)
    expect(() => encodeVlqZigZag(-(1n << 100n))).toThrow(RangeError)
  })

  it('ByteWriter.writeVlqBigIntSigned enforces signed i64 range', () => {
    const ok = new ByteWriter()
    ok.writeVlqBigIntSigned(I64_MIN)
    ok.writeVlqBigIntSigned(I64_MAX)
    expect(ok.length).toBeGreaterThan(0)

    const w = new ByteWriter()
    expect(() => w.writeVlqBigIntSigned(I64_MIN - 1n)).toThrow(RangeError)
    expect(() => w.writeVlqBigIntSigned(I64_MAX + 1n)).toThrow(RangeError)
  })

  it('ByteWriter.writeVlqS enforces Number.isSafeInteger', () => {
    const ok = new ByteWriter()
    ok.writeVlqS(Number.MAX_SAFE_INTEGER)
    ok.writeVlqS(Number.MIN_SAFE_INTEGER)
    expect(ok.length).toBeGreaterThan(0)

    const w = new ByteWriter()
    for (const bad of [
      NaN,
      Infinity,
      -Infinity,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      1e20,
    ]) {
      expect(() => w.writeVlqS(bad)).toThrow(RangeError)
    }
  })
})

describe('SCX-03: serializeAutolykosSolution v1 rejects negative powDistance', () => {
  const baseSolution: AutolykosSolution = {
    minerPk: new Uint8Array(33).fill(2),
    powOnetimePk: new Uint8Array(33).fill(3),
    nonce: new Uint8Array(8),
    powDistance: 0n,
  }

  it('throws RangeError for negative powDistance on version 1', () => {
    expect(() => serializeAutolykosSolution({ ...baseSolution, powDistance: -1n }, 1)).toThrow(
      RangeError,
    )
    expect(() => serializeAutolykosSolution({ ...baseSolution, powDistance: -999999n }, 1)).toThrow(
      RangeError,
    )
    // Zero encodes canonically as d_len = 0 (empty d_bytes, matching JVM BigIntegers.asUnsignedByteArray(ZERO));
    // positive 1-byte values encode as d_len = 1 + 1 byte.
    expect(serializeAutolykosSolution({ ...baseSolution, powDistance: 0n }, 1).length).toBe(
      33 + 33 + 8 + 1,
    )
    expect(serializeAutolykosSolution({ ...baseSolution, powDistance: 255n }, 1).length).toBe(
      33 + 33 + 8 + 2,
    )
  })
})
