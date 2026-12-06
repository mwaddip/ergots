import { describe, it, expect } from 'vitest'
import {
  ByteReader,
  ByteWriter,
  ReaderError,
  autolykosHitForMessageWithChecks,
  PowHitInvalidParamsError,
} from '../src/index'

describe('pre-release boundary hardening (@ergots/scorex)', () => {
  it('ByteReader.slice rejects NaN and non-integer offsets', () => {
    const r = new ByteReader(new Uint8Array([1, 2, 3]))
    expect(() => r.slice(Number.NaN, 2)).toThrow(ReaderError)
    expect(() => r.slice(0, Number.NaN)).toThrow(ReaderError)
    expect(() => r.slice(0.5, 2)).toThrow(ReaderError)
  })

  it('ByteWriter.writeVlqU rejects unsafe integers and writeBytes detaches Node Buffers', () => {
    const w = new ByteWriter()
    expect(() => w.writeVlqU(Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError)
    expect(() => w.writeVlqU(-1)).toThrow(RangeError)
    expect(() => w.writeVlqU(Number.NaN)).toThrow(RangeError)

    const buf = Buffer.from([1, 2, 3])
    w.writeBytes(buf)
    buf.fill(0)
    expect(Array.from(w.toBytes())).toEqual([1, 2, 3])
  })

  it('autolykosHitForMessageWithChecks rejects NaN and non-integer k or N', () => {
    const msg = new Uint8Array(32)
    const nonce = new Uint8Array(8)
    const h = new Uint8Array(4)
    expect(() => autolykosHitForMessageWithChecks(Number.NaN, msg, nonce, h, 16)).toThrow(PowHitInvalidParamsError)
    expect(() => autolykosHitForMessageWithChecks(2.5, msg, nonce, h, 16)).toThrow(PowHitInvalidParamsError)
    expect(() => autolykosHitForMessageWithChecks(2, msg, nonce, h, Number.NaN)).toThrow(PowHitInvalidParamsError)
    expect(() => autolykosHitForMessageWithChecks(2, msg, nonce, h, 16.5)).toThrow(PowHitInvalidParamsError)
  })
})
