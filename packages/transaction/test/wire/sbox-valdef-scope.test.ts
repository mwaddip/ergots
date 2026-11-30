import { describe, it, expect } from 'vitest';
import { parseTransaction } from '../../src/wire/transaction';
import { ExprParseError } from '@ergots/ergoscript';
import { hexToBytes } from '../_helpers';

describe('SBox-register ValDef scope (Transaction.valdef_scope entries #2, #3)', () => {
  // SANTA: Transaction.valdef_scope.json entry #2
  // (tx-sbox-register-valdef-out0-valuse-out1-accept), commit a204cff
  // JVM verdict: accepted, 2 outputs, round-trip identity.
  // Output 0's R4 holds a BoxConstant whose ErgoTree is
  //   BlockValue(ValDef(1, SigmaProp(true)), ValUse(1));
  // Output 1's ErgoTree is the bare ValUse(1).
  // The JVM parses the SBox data during output 0's register parsing
  // (shared reader), so ValDef(1) is in the store when output 1's tree parses.
  const ACCEPT_TX_HEX =
    '019e4ec400bac42a182b75b2ce6bcd0545bdd2b89eeeff0c71a3dda5dec601fe120000000002c0843d0008d3010001630100d801d60108d37201010000baf9b6c74b9ce6ce701a0d7a74e020820c2bd889d5886e2be97afcf9b99f21470080897a007201010000';

  // SANTA: Transaction.valdef_scope.json entry #3
  // (tx-sbox-register-valuse-out0-valdef-out1-reject), commit a204cff
  // JVM verdict: rejected with NoSuchElementException: key not found: 1.
  // Same two outputs in reverse order: output 0's tree is the bare ValUse(1),
  // output 1's R4 holds the SBox with ValDef(1). Output 0's ValUse(1) parses
  // before any ValDef(1) is registered, so the store is empty and the JVM
  // rejects. The control for #2: even the JVM rejects when the ValUse comes first.
  const REJECT_TX_HEX =
    '01354cb9f9a7d791c356c0c1cf95bf8f238cccdf65150e8eff864d595d50b944e90000000002c0843d00720101000080897a0008d3010001630100d801d60108d37201010000baf9b6c74b9ce6ce701a0d7a74e020820c2bd889d5886e2be97afcf9b99f214700';

  const V = { activated: 3, ergoTree: 3 } as const;

  it('SBox register: ValDef in nested box visible to sibling output (accept)', () => {
    const tx = parseTransaction(hexToBytes(ACCEPT_TX_HEX), V);
    expect(tx.outputCandidates.length).toBe(2);
    // Both output trees must be fully parsed — the shared store
    // let output 1's ValUse(1) find the type registered by the SBox's ValDef(1).
    expect(tx.outputCandidates[0]!.ergoTreeBytes.length).toBeGreaterThan(0);
    expect(tx.outputCandidates[1]!.ergoTreeBytes.length).toBeGreaterThan(0);
  });

  it('SBox register: bare ValUse without prior ValDef rejects (reject)', () => {
    let caught: unknown;
    try {
      parseTransaction(hexToBytes(REJECT_TX_HEX), V);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExprParseError);
    expect((caught as ExprParseError).code).toBe('val-use-unknown-id');
  });
});
