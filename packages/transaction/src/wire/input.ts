/**
 * Input + SpendingProof + ContextExtension wire codec.
 *
 * Source mapping:
 *   sigma-rust ergotree-ir/src/chain/transaction/input.rs    — Input, ProverResult
 *   sigma-rust ergotree-ir/src/chain/context_extension.rs    — ContextExtension
 *   JVM sigma-state v6.0.6 data/shared/src/main/scala/sigma/interpreter/
 *     ContextExtension.scala:44-66                           — count and id bounds
 *
 * Wire layout (sigma-rust `sigma_serialize`):
 *   boxId:           32 bytes (no length prefix)
 *   proofBytes:      VLQ length, at most 0xFFFF (JVM getUShort / putUShort), then that many bytes
 *   contextExtension count: 1 byte, < 0x80 (not a VLQ), then each entry:
 *                      varId:  1 byte, < 0x80
 *                      tpe:    SType wire encoding
 *                      value:  SValue wire encoding
 *
 * Byte-identity strategy: re-serialize the decoded entries in their RECEIVED
 * wire order — `ContextExtension.values` is an insertion-ordered `Map`, matching
 * sigma-rust `ContextExtension.values: IndexMap` (`context_extension.rs`), which
 * `sigma_serialize` emits via `self.values.iter()` with NO re-sort. The order is
 * consensus-observable (the extension is part of `bytes_to_sign`), so a
 * varId-ascending re-sort would corrupt the signing message of any on-chain tx
 * whose extension is non-ascending. See
 * `docs/specs/2026-06-16-context-extension-order-preservation.md`.
 *
 * ContextExtension Constants are read at the tree version in force outside any
 * tree, types and data, as the ergo node reads them (sigma/interpreter/
 * ContextExtension.scala:61 through the thread-local version context): an empty
 * Coll[Int => Int] variable parses at 3 and fails its type read below 3 (rule
 * 1018). They are written at version 0, which gates only SOption and SHeader
 * data, neither of which rule 1019 lets into an extension.
 */

import { ByteReader, ByteWriter } from '@ergots/scorex';
import { parseSType, parseSValue, serializeSType, serializeSValue, violatesCheckV6Type, type SType } from '@ergots/ergoscript';
import type { ContextExtension, Input } from '../types';
import { TxParseError } from '../errors';

/** JVM `ContextExtension.serializer.parse` (`ContextExtension.scala:52-66`). The count
 *  and each variable id are read as signed bytes (`r.getByte()`); a byte >= 0x80 is a
 *  negative JVM `Byte` and errors. Each value is read as `r.getValue()` reads a
 *  Constant, then checked by rule-1019 `CheckV6Type`.
 *
 *  `treeVersion` is the version in force outside any tree (the second half of
 *  the JVM's `VersionContext`): a value's declared type and data are read at it.
 *  The activated version is the reader's own field. */
export function parseContextExtension(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): ContextExtension {
  const n = r.readU8();
  if (n >= 0x80) {
    // :53-55 (since sigma-state v4.0).
    throw new TxParseError(`context extension count byte 0x${n.toString(16)} is >= 0x80`, 'count-out-of-range');
  }
  const values: ContextExtension['values'] = new Map();
  for (let i = 0; i < n; i++) {
    const varId = r.readU8();
    if (varId >= 0x80) {
      // :58-60 (sigma-state >= 6.0.5, e4ef1b203, not version-gated) — before the value is read.
      throw new TxParseError(`context extension variable id 0x${varId.toString(16)} is >= 0x80`, 'extension-id-out-of-range');
    }
    // :61 `r.getValue()` — the value node takes one reader level (ValueSerializer.scala:396-398)
    // on top of its data's own levels, as a box register does. Lowered only on a normal return,
    // as the JVM's `r.level - 1` is: a Box value whose tree degrades leaves its levels behind.
    r.enterDepth();
    r.peekU8(); // ValueSerializer.scala:399: the depth, then the unchecked peek
    const tpe = parseSType(r, treeVersion);
    // :62 rule-1019 CheckV6Type, on the declared type before the data is read, where the JVM checks the
    // whole value after `r.getValue()`. Outside a tree no degrade can intervene, so both orders reject
    // the same extensions; the register leg, which a sized tree can degrade, follows the JVM's order.
    if (violatesCheckV6Type(tpe)) {
      throw new TxParseError(`context extension variable ${varId} has a type containing Option, Header or UnsignedBigInt`, 'extension-v6-type');
    }
    // :65 `toMap` — a repeated id keeps its first position and takes the last value.
    values.set(varId, { tpe, value: parseSValue(tpe, treeVersion, r, valDefTypes) });
    r.exitDepth();
  }
  return { values };
}

/** JVM `ContextExtension.serializer.serialize` (`ContextExtension.scala:44-50`): at most
 *  127 entries (`:46-47`), the count written as one byte. Ids are written unchecked, as
 *  the JVM writes them (`:49`). */
export function serializeContextExtension(ext: ContextExtension, w: ByteWriter): void {
  if (ext.values.size > 0x7f) {
    throw new TxParseError(`context extension has ${ext.values.size} entries, more than 127`, 'count-out-of-range');
  }
  w.writeU8(ext.values.size);
  // Iterate in insertion (= received wire) order; NO sort (see header).
  for (const [id, e] of ext.values) {
    w.writeU8(id);
    serializeSType(e.tpe, w);
    serializeSValue(e.tpe, e.value, 0, w);
  }
}

export function parseInput(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): Input {
  const boxId = r.readBytes(32);
  const proofLen = r.readVlqU();
  // ProverResult.serializer (sigma/interpreter/ProverResult.scala:40): the proof length is a getUShort.
  if (proofLen > 0xffff) {
    throw new TxParseError(`proof length ${proofLen} exceeds 0xFFFF (JVM getUShort)`, 'count-out-of-range');
  }
  const proofBytes = r.readBytes(proofLen);
  const contextExtension = parseContextExtension(r, treeVersion, valDefTypes);
  return { boxId, spendingProof: { proofBytes, contextExtension } };
}

export function serializeInput(input: Input, w: ByteWriter): void {
  w.writeBytes(input.boxId);
  // ProverResult.scala:34 writes the proof length with putUShort, which requires it to be at most 0xFFFF.
  if (input.spendingProof.proofBytes.length > 0xffff) {
    throw new TxParseError(`proof length ${input.spendingProof.proofBytes.length} exceeds 0xFFFF (JVM putUShort)`, 'count-out-of-range');
  }
  w.writeVlqU(input.spendingProof.proofBytes.length);
  w.writeBytes(input.spendingProof.proofBytes);
  serializeContextExtension(input.spendingProof.contextExtension, w);
}
