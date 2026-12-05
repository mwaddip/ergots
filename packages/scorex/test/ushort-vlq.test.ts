import { describe, it, expect } from 'vitest';
import { ByteReader, ReaderError } from '../src/index.ts';

function vlqBig(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return out;
}

describe('ByteReader.readUShortVLQ (JVM VLQReader.getUShort parity)', () => {
  it('accepts [0, 0xFFFF] directly', () => {
    const r0 = new ByteReader(Uint8Array.from([0x00]));
    expect(r0.readUShortVLQ('count')).toBe(0);
    expect(r0.position).toBe(1);

    const rMax = new ByteReader(Uint8Array.from(vlqBig(0xffffn)));
    expect(rMax.readUShortVLQ('count')).toBe(0xffff);
    expect(rMax.position).toBe(3);
  });

  it('truncates 64-bit VLQ to 32-bit before checking <= 0xFFFF', () => {
    // 2^32 = [0x80, 0x80, 0x80, 0x80, 0x10] -> low 32 bits = 0
    const r0 = new ByteReader(Uint8Array.from(vlqBig(1n << 32n)));
    expect(r0.readUShortVLQ('count')).toBe(0);
    expect(r0.position).toBe(5);

    const r1 = new ByteReader(Uint8Array.from(vlqBig((1n << 32n) + 1n)));
    expect(r1.readUShortVLQ('count')).toBe(1);
    expect(r1.position).toBe(5);

    const rMax = new ByteReader(Uint8Array.from(vlqBig((1n << 32n) + 0xffffn)));
    expect(rMax.readUShortVLQ('count')).toBe(0xffff);
    expect(rMax.position).toBe(5);

    // 2^63 -> low 32 bits = 0
    const r63 = new ByteReader(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]));
    expect(r63.readUShortVLQ('count')).toBe(0);
    expect(r63.position).toBe(10);
  });

  it('matches JVM 10-byte VLQ high-bit drop and 11-byte overflow', () => {
    // 10th byte 0x7e has bits 64..69 set and bit 63 clear -> dropped on JVM lshl 63 -> 0
    const rDrop0 = new ByteReader(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7e]));
    expect(rDrop0.readUShortVLQ('count')).toBe(0);
    expect(rDrop0.position).toBe(10);

    // 10-byte encoding whose low 32 bits are 0xFFFF and bit 64 set (0x02) -> 0xFFFF
    const rDropMax = new ByteReader(Uint8Array.from([0xff, 0xff, 0x83, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]));
    expect(rDropMax.readUShortVLQ('count')).toBe(0xffff);
    expect(rDropMax.position).toBe(10);

    // 11-byte VLQ -> vlq-overflow
    const r11 = new ByteReader(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]));
    expect(() => r11.readUShortVLQ('count')).toThrow(ReaderError);
    try {
      new ByteReader(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00])).readUShortVLQ('count');
    } catch (e) {
      expect(e).toBeInstanceOf(ReaderError);
      expect((e as ReaderError).code).toBe('vlq-overflow');
    }
  });

  it('rejects values whose low 32 bits exceed 0xFFFF with ReaderError("value-out-of-range") by default', () => {
    for (const bad of [0x10000n, (1n << 32n) + 0x10000n, 0x80000000n, 0xffffffffn, (1n << 64n) - 1n]) {
      let err: unknown;
      try {
        new ByteReader(Uint8Array.from(vlqBig(bad))).readUShortVLQ('count');
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ReaderError);
      expect((err as ReaderError).code).toBe('value-out-of-range');
    }
  });

  it('delegates out-of-range errors to optional onOutOfRange factory', () => {
    class DomainError extends Error {
      constructor(msg: string, readonly code: string) {
        super(msg);
      }
    }
    let err: unknown;
    try {
      new ByteReader(Uint8Array.from(vlqBig(0x10000n))).readUShortVLQ(
        'items',
        (n) => new DomainError(`items ${n} too large`, 'items-out-of-range'),
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('items-out-of-range');
    expect((err as DomainError).message).toContain('65536');
  });

  it('performs a single positionLimit check at entry (CoreByteReader.getUShort)', () => {
    // Starts at position 0 <= limit 0 -> straddles limit and succeeds
    const rOk = new ByteReader(Uint8Array.from(vlqBig(1n << 32n)));
    rOk.positionLimit = 0;
    expect(rOk.readUShortVLQ('count')).toBe(0);

    // Starts at position 1 > limit 0 -> position-limit-exceeded
    const rPast = new ByteReader(Uint8Array.from([0x00, ...vlqBig(1n << 32n)]));
    rPast.positionLimit = 0;
    expect(rPast.readU8()).toBe(0);
    let err: unknown;
    try {
      rPast.readUShortVLQ('count');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ReaderError);
    expect((err as ReaderError).code).toBe('position-limit-exceeded');
  });
});
