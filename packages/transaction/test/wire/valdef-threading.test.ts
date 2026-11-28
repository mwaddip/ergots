import { describe, it, expect } from 'vitest';
import { ByteReader } from '@ergots/scorex';
import { parseTransactionFromReader } from '../../src/wire/transaction';
import { ExprParseError } from '@ergots/ergoscript';
import { hexToBytes } from '../_helpers';

describe('valDefTypes threading through parseBoxCandidate + parseTransactionFromReader', () => {
  // Accept tx (SANTA tx-valdef-out0-valuse-out1-accept#0):
  // JVM verdict: accepted, 2 outputs, round-trip identity
  // Output 0: BlockValue(ValDef(1, SigmaProp(true)), ValUse(1))
  // Output 1: bare ValUse(1)
  const ACCEPT_TX_HEX =
    '0175d49ae507e92170b21cec1ba573c1c9ad3db6e93323773d7d4ade7ecedb6ccc0000000002c0843d00d801d60108d3720101000080897a007201010000';

  // Reject tx (SANTA tx-valuse-out0-valdef-out1-reject#1):
  // JVM verdict: rejected with NoSuchElementException: key not found: 1
  // Same outputs in reverse order — output 0's bare ValUse(1) parses before any ValDef(1)
  const REJECT_TX_HEX =
    '01cb84cc69de00be49937f267ef8eebb2e9ae535f3b03c9514bb692aa7e1a3465a0000000002c0843d00720101000080897a00d801d60108d37201010000';

  const V = { activated: 3, ergoTree: 3 } as const;

  it('parseTransactionFromReader shares valDefTypes across output trees (accept tx)', () => {
    const tx = parseTransactionFromReader(new ByteReader(hexToBytes(ACCEPT_TX_HEX)), V);
    expect(tx.outputCandidates.length).toBe(2);
    // Both output trees must be fully parsed (not degraded) — the shared store
    // let output 1's ValUse(1) find the type registered by output 0's ValDef(1).
    expect(tx.outputCandidates[0]!.ergoTreeBytes.length).toBeGreaterThan(0);
    expect(tx.outputCandidates[1]!.ergoTreeBytes.length).toBeGreaterThan(0);
  });

  it('parseTransactionFromReader with ValUse referencing unknown id rejects (reject tx)', () => {
    expect(() =>
      parseTransactionFromReader(new ByteReader(hexToBytes(REJECT_TX_HEX)), V),
    ).toThrow(ExprParseError);
    try {
      parseTransactionFromReader(new ByteReader(hexToBytes(REJECT_TX_HEX)), V);
    } catch (e) {
      expect((e as ExprParseError).code).toBe('val-use-unknown-id');
    }
  });

  it('parseTransactionFromReader creates independent stores per call', () => {
    // Two successive parses of the same accept tx must each succeed independently.
    // If the Map leaked across calls, the second parse would find stale entries
    // from the first — or worse, the second call with the reject tx would
    // incorrectly succeed because output 0's ValDef(1) from the first call
    // persisted in the store.
    const tx1 = parseTransactionFromReader(new ByteReader(hexToBytes(ACCEPT_TX_HEX)), V);
    expect(tx1.outputCandidates.length).toBe(2);

    const tx2 = parseTransactionFromReader(new ByteReader(hexToBytes(ACCEPT_TX_HEX)), V);
    expect(tx2.outputCandidates.length).toBe(2);

    // The reject tx must still fail on a fresh call (no Map leakage).
    expect(() =>
      parseTransactionFromReader(new ByteReader(hexToBytes(REJECT_TX_HEX)), V),
    ).toThrow(ExprParseError);
  });
});
