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
    let caught: unknown;
    try {
      parseTransactionFromReader(new ByteReader(hexToBytes(REJECT_TX_HEX)), V);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExprParseError);
    expect((caught as ExprParseError).code).toBe('val-use-unknown-id');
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

  // --- CE value ValDef threading ---

  // Accept: CE with ValDef, output references it (SANTA tx-ce-valdef-out0-valuse-out1-accept#0)
  // JVM verdict: accepted, 2 outputs
  // Input 0's context extension holds a BoxConstant whose ErgoTree is
  // BlockValue(ValDef(1, SigmaProp(true)), ValUse(1)). Output 0 is an empty-box
  // output; output 1 is the bare ValUse(1). The JVM parses the CE box's registers
  // during input parsing, so ValDef(1) is in the shared store when output 1's tree
  // parses.
  const CE_VALDEF_ACCEPT_TX_HEX =
    '012c1aa0797b522674684d134cb958756e1b494e34f450ec123e7fd6c672b3bfd000010163c0843d0008d3010001630100d801d60108d372010100003eaee7dab2a3358b75247f2a861759117a9889125a4114a705be1ca6dd75033a00a6996d6353cdf15d26372d46e687bdf79a123188976ed4d44657cf32323d4fd100000002a0c21e0008d3010000a0c21e007201010000';

  it('parseTransactionFromReader threads CE ValDef to output trees (accept tx)', () => {
    const tx = parseTransactionFromReader(new ByteReader(hexToBytes(CE_VALDEF_ACCEPT_TX_HEX)), V);
    expect(tx.inputs.length).toBe(1);
    expect(tx.outputCandidates.length).toBe(2);
    // Both output trees must be fully parsed — the shared store let output 1's
    // ValUse(1) find the type registered by the CE box's ValDef(1).
    expect(tx.outputCandidates[0]!.ergoTreeBytes.length).toBeGreaterThan(0);
    expect(tx.outputCandidates[1]!.ergoTreeBytes.length).toBeGreaterThan(0);
  });

  // Accept: CE with nested SBox ValDef, output references it
  // (SANTA tx-ce-nested-sbox-valdef-out0-valuse-out1-accept#2)
  // JVM verdict: accepted, 2 outputs
  // Input 0's CE holds an SBox whose R4 register is a BoxConstant wrapping a nested
  // SBox; that nested SBox's ErgoTree is BlockValue(ValDef(1, SigmaProp(true)),
  // ValUse(1)). Output 1 is the bare ValUse(1). The JVM parses the CE box's registers
  // during input parsing, so the ValDef(1) from the nested SBox's tree is in the
  // shared store when output 1's tree parses.
  const CE_NESTED_SBOX_ACCEPT_TX_HEX =
    '010f3ca1b950cfa39fcb99951f7c4e83eefea9785a70370bea086d9a9b0242313a00010163c0843d0008d3010001630100d801d60108d37201010000ff6fea81d5d968b99f11f48ea588f4b41d0581663074553b9637a9302a0b81c3002e00b6c6966a3b4a65d7a981fc0d0088c341491f6887847c2d9b1af58acfed0f00000002a0c21e0008d3010000a0c21e007201010000';

  it('parseTransactionFromReader threads nested SBox CE ValDef to output trees (accept tx)', () => {
    const tx = parseTransactionFromReader(new ByteReader(hexToBytes(CE_NESTED_SBOX_ACCEPT_TX_HEX)), V);
    expect(tx.inputs.length).toBe(1);
    expect(tx.outputCandidates.length).toBe(2);
    // Both output trees fully parsed — ValDef(1) from the nested SBox in CE
    // is visible to output 1's ValUse(1).
    expect(tx.outputCandidates[0]!.ergoTreeBytes.length).toBeGreaterThan(0);
    expect(tx.outputCandidates[1]!.ergoTreeBytes.length).toBeGreaterThan(0);
  });

  // Reject: CE with ValUse but no ValDef
  // (SANTA tx-ce-valuse-no-def-reject#1)
  // JVM verdict: rejected (NoSuchElementException: key not found: 1)
  // Input 0's CE holds an SBox whose ErgoTree is the bare ValUse(1) (no prior ValDef).
  // The store is empty when this ValUse is parsed, so the JVM rejects.
  const CE_VALUSE_NO_DEF_REJECT_TX_HEX =
    '01f21137eaabf56cf63fddd5fa55c036c52276af9dd32a5de47095615b1e221f0400010163c0843d00720101000056bb148cd98b351f924c5ca4d26ff9c619237c4ca5dbe39a139a134bcb0e8a8500000001c0843d0008d3010000';

  it('parseTransactionFromReader rejects CE ValUse with no ValDef', () => {
    let caught: unknown;
    try {
      parseTransactionFromReader(new ByteReader(hexToBytes(CE_VALUSE_NO_DEF_REJECT_TX_HEX)), V);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExprParseError);
    expect((caught as ExprParseError).code).toBe('val-use-unknown-id');
  });
});
