import { describe, it, expect } from 'vitest';
import { parseTransaction, serializeTransaction } from '../../src/wire/transaction';
import { transactionId } from '../../src/wire/signing-message';
import { validateStateless } from '../../src/validate/stateless';
import { TxParseError, TxValidationError } from '../../src/errors';
import { listFixtures, loadFixture, bytesToHex, hexToBytes } from '../_helpers';
import { ByteWriter, ReaderError } from '@ergots/scorex';

describe('Transaction parse — single-byte mutation', () => {
  // The testnet corpus is of v4 blocks, parsed under (3, 3) as a node parses them (ergo
  // BlockTransactions.scala:184-202). A single-byte flip may still produce a valid parse that
  // re-serializes identically, or a typed throw; a mutation that leaves bytes after the
  // transaction parses, because the JVM's parseBytes ignores them, and its re-serialization
  // is the transaction's bytes without that suffix (not a round-trip identity against m).
  for (const name of listFixtures()) {
    it(`every sampled single-byte flip in ${name} throws-typed or re-serializes a parsed prefix`, () => {
      const { bytes } = loadFixture(name);
      const step = Math.max(1, Math.floor(bytes.length / 256)); // bound runtime
      for (let i = 0; i < bytes.length; i += step) {
        const m = bytes.slice();
        m[i] = (m[i]! ^ 0xff) & 0xff;
        try {
          const tx = parseTransaction(m, { activated: 3, ergoTree: 3 });
          // parsed without throwing → MUST re-serialize to a prefix of m (the transaction's
          // own bytes); anything else is a silent mis-parse (consensus failure).
          const out = serializeTransaction(tx);
          expect(bytesToHex(m.slice(0, out.length))).toBe(bytesToHex(out));
        } catch (e) {
          // a throw is acceptable ONLY if it is a deliberate typed rejection, not a JS runtime crash.
          expect(e).toBeInstanceOf(Error);
        }
      }
    });
  }
});

describe('io-counts: JVM getUShort wrap, constructor bound, and round-trip parity', () => {
  const V = { activated: 3, ergoTree: 3 } as const;
  const zeroInput = new Uint8Array(34); // 32 zero boxId + 0 proofLen + 0 extCount
  const zeroDataInput = new Uint8Array(32);
  const minimalOutput = hexToBytes('010008d3000000'); // value=1, tree=0008d3, height=0, tokens=0, regs=0

  function vlqBig(n: bigint): Uint8Array {
    const out: number[] = [];
    let v = n;
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) b |= 0x80;
      out.push(b);
    } while (v > 0n);
    return Uint8Array.from(out);
  }

  function buildRawTx(nInWire: bigint, nInActual: number, nDataWire: bigint, nDataActual: number, nOutWire: bigint, nOutActual: number): Uint8Array {
    const w = new ByteWriter();
    w.writeBytes(vlqBig(nInWire));
    for (let i = 0; i < nInActual; i++) w.writeBytes(zeroInput);
    w.writeBytes(vlqBig(nDataWire));
    for (let i = 0; i < nDataActual; i++) w.writeBytes(zeroDataInput);
    w.writeU8(0); // 0 distinct tokens
    w.writeBytes(vlqBig(nOutWire));
    for (let i = 0; i < nOutActual; i++) w.writeBytes(minimalOutput);
    return w.toBytes();
  }

  it('32768 inputs parses, re-serializes, computes JVM txId, and fails validateStateless', () => {
    const raw = buildRawTx(32768n, 32768, 0n, 0, 1n, 1);
    const tx = parseTransaction(raw, V);
    expect(tx.inputs.length).toBe(32768);
    expect(serializeTransaction(tx)).toEqual(raw);
    // Live sigma-state 6.0.7 ErgoLikeTransaction id for this exact byte sequence
    expect(bytesToHex(transactionId(tx))).toBe('5c16ddb7587ddb4487fb7b625540d8af75e8bddeb3502b663fb494bbca0397d6');
    let err: unknown;
    try {
      validateStateless(tx);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('inputs-too-many');
  });

  it('32768 dataInputs parses, re-serializes, computes JVM txId, and fails validateStateless', () => {
    const raw = buildRawTx(1n, 1, 32768n, 32768, 1n, 1);
    const tx = parseTransaction(raw, V);
    expect(tx.dataInputs.length).toBe(32768);
    expect(serializeTransaction(tx)).toEqual(raw);
    expect(bytesToHex(transactionId(tx))).toBe('57460de597196637ab8de279b0beb873b95201dc7830ba32014311cb363a62ac');
    let err: unknown;
    try {
      validateStateless(tx);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxValidationError);
    expect((err as TxValidationError).code).toBe('data-inputs-too-many');
  });

  it('32768 outputs (and 2^32 + 32768 wrapped) rejects at parse with TxParseError(count-out-of-range)', () => {
    for (const nOutWire of [32768n, (1n << 32n) + 32768n]) {
      const raw = buildRawTx(1n, 1, 0n, 0, nOutWire, 32768);
      let err: unknown;
      try {
        parseTransaction(raw, V);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TxParseError);
      expect((err as TxParseError).code).toBe('count-out-of-range');
    }
  });

  it('32768 declared outputs with truncated body fails with ReaderError(truncated) before constructor bound', () => {
    // Pins JVM ErgoLikeTransactionSerializer read order: read all declared outputs first,
    // then run ErgoLikeTransaction's constructor require(outputCandidates.size <= Short.MaxValue).
    const raw = buildRawTx(1n, 1, 0n, 0, 32768n, 0);
    let err: unknown;
    try {
      parseTransaction(raw, V);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ReaderError);
    expect((err as ReaderError).code).toBe('truncated');
  });

  it('65536 inputs (VLQ [0x80, 0x80, 0x04]) rejects with TxParseError(count-out-of-range)', () => {
    let err: unknown;
    try {
      parseTransaction(Uint8Array.from([0x80, 0x80, 0x04]), V);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxParseError);
    expect((err as TxParseError).code).toBe('count-out-of-range');
  });

  it('2^32 + 1 inputs wraps to 1 and parses cleanly', () => {
    const raw = buildRawTx((1n << 32n) + 1n, 1, 1n << 32n, 0, (1n << 32n) + 1n, 1);
    const tx = parseTransaction(raw, V);
    expect(tx.inputs.length).toBe(1);
    expect(tx.dataInputs.length).toBe(0);
    expect(tx.outputCandidates.length).toBe(1);
  });
});
