/** Input, spending proof and context-extension codecs (ContextExtension.scala:44-66). */

import { ByteReader, ByteWriter } from '@ergots/scorex';
import { parseEvaluatedValue, serializeEvaluatedValue, violatesEvaluatedValueCheckV6Type, type SType } from '@ergots/ergoscript';
import type { ContextExtension, Input } from '../types';
import { TxParseError } from '../errors';

/** JVM `ContextExtension.serializer.parse` (`ContextExtension.scala:52-66`). The count
 *  and each variable id are read as signed bytes (`r.getByte()`); a byte >= 0x80 is a
 *  negative JVM `Byte` and errors. Each value is read as an expression, cast
 *  to EvaluatedValue, and checked by rule 1019.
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
    const entry = parseEvaluatedValue(r, treeVersion, valDefTypes);
    if (entry === undefined) {
      throw new TxParseError(`context extension variable ${varId} must be an EvaluatedValue`, 'extension-unsupported-expr');
    }
    if (violatesEvaluatedValueCheckV6Type(entry, treeVersion)) {
      throw new TxParseError(`context extension variable ${varId} fails rule 1019 CheckV6Type`, 'extension-v6-type');
    }
    // ContextExtension.scala:65. A duplicate id retains its position and takes the last value.
    values.set(varId, entry);
  }
  return { values };
}

/** JVM `ContextExtension.serializer.serialize` (`ContextExtension.scala:44-50`): at most
 *  127 entries (`:46-47`), the count written as one byte. Ids are written unchecked, as
 *  the JVM writes them (`:49`). */
export function serializeContextExtension(ext: ContextExtension, w: ByteWriter, treeVersion: number): void {
  if (ext.values.size > 0x7f) {
    throw new TxParseError(`context extension has ${ext.values.size} entries, more than 127`, 'count-out-of-range');
  }
  w.writeU8(ext.values.size);
  // Iteration order contributes to the signing message.
  for (const [id, e] of ext.values) {
    w.writeU8(id);
    serializeEvaluatedValue(e, w, treeVersion);
  }
}

export function parseInput(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): Input {
  const boxId = new Uint8Array(r.readBytes(32));
  const proofLen = r.readUShortVLQ(
    'proof length',
    (n) => new TxParseError(`proof length ${n} exceeds 0xFFFF (JVM getUShort)`, 'count-out-of-range'),
  );
  const proofBytes = new Uint8Array(r.readBytes(proofLen));
  const contextExtension = parseContextExtension(r, treeVersion, valDefTypes);
  return { boxId, spendingProof: { proofBytes, contextExtension } };
}

export function serializeInput(input: Input, w: ByteWriter, treeVersion: number): void {
  if (input.boxId.length !== 32) {
    throw new RangeError(`serializeInput: boxId must be 32 bytes, got ${input.boxId.length}`);
  }
  w.writeBytes(input.boxId);
  // ProverResult.scala:34 writes the proof length with putUShort, which requires it to be at most 0xFFFF.
  if (input.spendingProof.proofBytes.length > 0xffff) {
    throw new TxParseError(`proof length ${input.spendingProof.proofBytes.length} exceeds 0xFFFF (JVM putUShort)`, 'count-out-of-range');
  }
  w.writeVlqU(input.spendingProof.proofBytes.length);
  w.writeBytes(input.spendingProof.proofBytes);
  serializeContextExtension(input.spendingProof.contextExtension, w, treeVersion);
}
