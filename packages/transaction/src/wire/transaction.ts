/**
 * ErgoLikeTransaction envelope codec — the outermost wire layer that frames the
 * inputs, data-inputs, the transaction-wide distinct-token digest table, and the
 * output candidates. This is the fixture gate: real testnet transaction bytes
 * must round-trip byte-identically through parse → serialize.
 *
 * Source mapping (sigma-rust `Transaction`, read via
 * `git show ergo-node-integration:ergo-lib/src/chain/transaction.rs`):
 *   sigma_serialize (:~248-285) / sigma_parse (:~287-330)
 *   distinct_token_ids (:~227-237)
 *
 * Wire layout (`Transaction::sigma_serialize`, the whole body wrapped in
 * `w.with_tree_version(ErgoTreeVersion::V0, …)` — registers/extensions are a v0
 * wire form, which the Input/box-candidate codecs already honor by passing
 * treeVersion 0):
 *
 *   inputs_count        — VLQ  (`put_usize_as_u16_unwrapped` → `put_u16` → `put_u64`)
 *   inputs[]            — each Input::sigma_serialize (wire/input.ts)
 *   data_inputs_count   — VLQ  (`put_usize_as_u16_unwrapped`, or `put_u16(0)` when None)
 *   data_inputs[]       — each DataInput::sigma_serialize (wire/data-input.ts)
 *   tokens_count        — VLQ  (`put_u32` → `put_u64`)
 *   token_ids[]         — distinct token ids, 32 bytes each, FIRST-SEEN order
 *   outputs_count       — VLQ  (`put_usize_as_u16_unwrapped`)
 *   output_candidates[] — each ErgoBoxCandidate::serialize_body_with_indexed_digests
 *                         with `token_ids_in_tx = Some(table)` (wire/box-candidate.ts)
 *
 * VLQ-vs-fixed-width: the count `put_u16`/`put_u32` in sigma-rust are *named*
 * for their cast width but route straight through `put_u64`, i.e. they are VLQ,
 * NOT fixed 2-/4-byte big-endian (`vlq_encode.rs:56,78` → `:94`). The matching
 * `get_u16`/`get_u32` decode `get_u64` (VLQ) then narrow-cast with a range check
 * (`:255-272`). So every count here is `readVlqU`/`writeVlqU`; the narrowing
 * range checks are reproduced as the bounds below.
 *
 * Token table = `distinct_token_ids(&self.output_candidates)`: an `IndexSet`
 * built by `flat_map`-ing every output candidate's tokens in output order then
 * `from_iter` — i.e. distinct ids in FIRST-SEEN insertion order across all
 * outputs, de-duplicated. The box-candidate codec writes a VLQ *index* into this
 * table per token, so the envelope owns table construction (serialize) and table
 * resolution (parse).
 */

import { ByteReader, ByteWriter } from '@ergots/scorex';
import { reencodeTreeBytes } from '@ergots/ergoscript';
import type { ErgoLikeTransaction } from '../types';
import type { SType } from '@ergots/ergoscript';
import { parseInput } from './input';
import { parseDataInput } from './data-input';
import { parseBoxCandidate } from './box-candidate';
import { writeEnvelope, parsedTxTreeVersion, TX_IO_MAX, MAX_DISTINCT_TOKENS } from './_envelope';
import { TxParseError } from '../errors';
import { assertVersionContext, type VersionContext } from './version-context';

/**
 * `u32::MAX` — the cap `get_u32` (`vlq_encode.rs:267`) enforces on the tokens
 * count by narrowing the VLQ-decoded `u64` to `u32`. Parse-side only; the
 * serialize-side bounds (TX_IO_MAX, MAX_DISTINCT_TOKENS) live in `_envelope.ts`
 * alongside the shared writer.
 */
const U32_MAX = 0xffffffff;

/**
 * Parse one transaction from `bytes` under the JVM's version context
 * (sigma-state 6.0.7 sigma/VersionContext.scala): a pair of the activated
 * script version and the tree version in force outside any tree. Every output
 * tree, and every tree nested in a register, an extension value or a Box
 * constant, is checked against `versions.activated`; a transaction's registers
 * and context-extension values are read at `versions.ergoTree`.
 *
 * Bytes after the transaction are ignored, as the JVM's `parseBytes` ignores
 * them (avldb ErgoSerializer.scala:27-30). A pair the JVM cannot build
 * (ergoTree above activated once activated is 2 or more), a half that is
 * no signed byte, or a missing pair is a `RangeError`.
 */
export function parseTransaction(bytes: Uint8Array, versions: VersionContext): ErgoLikeTransaction {
  assertVersionContext(versions, 'parseTransaction');
  const r = new ByteReader(bytes);
  r.activatedVersion = versions.activated;
  return parseTransactionFromReader(r, versions);
}

/**
 * Parse one transaction on an existing reader under `versions`. The reader's
 * `activatedVersion` is set to `versions.activated`. Callers that drive a
 * block's section pass their own reader so each transaction runs on the shared
 * bytes; `parseTransaction` builds its own reader over `bytes` and delegates
 * here.
 */
export function parseTransactionFromReader(
  r: ByteReader,
  versions: VersionContext,
): ErgoLikeTransaction {
  assertVersionContext(versions, 'parseTransactionFromReader');
  r.activatedVersion = versions.activated;

  // The shared valDefTypes store is created before any input is parsed,
  // so ValDefs in input trees (including nested SBox registers in CE values)
  // are visible to output trees. This mirrors the JVM's single SigmaByteReader
  // with one valDefTypeStore per transaction.
  const store = new Map<number, SType>();

  // inputs -- VLQ count, then each Input.
  // JVM ErgoLikeTransaction parses with getUShort (0xFFFF max); the JVM rejects 0 and >32767
  // at stateless validation (ergo-core ErgoTransaction.scala:93-97). Parse accepts [1, 0xFFFF].
  const nIn = r.readUShortVLQ(
    'inputs count',
    (n) => new TxParseError(`inputs count ${n} exceeds 0xFFFF (JVM getUShort)`, 'count-out-of-range'),
  );
  if (nIn < 1) {
    throw new TxParseError(
      `inputs count ${nIn} below 1`,
      'count-out-of-range',
    );
  }
  const inputs: ReturnType<typeof parseInput>[] = [];
  for (let i = 0; i < nIn; i++) {
    inputs.push(parseInput(r, versions.ergoTree, store));
  }

  // data-inputs -- VLQ count, then each DataInput.
  // JVM parses with getUShort (0xFFFF max); 0 is allowed, >32767 rejected at stateless validation.
  // Parse accepts {0} U [1, 0xFFFF].
  const nData = r.readUShortVLQ(
    'data-inputs count',
    (n) => new TxParseError(`data-inputs count ${n} exceeds 0xFFFF (JVM getUShort)`, 'count-out-of-range'),
  );
  const dataInputs: ReturnType<typeof parseDataInput>[] = [];
  for (let i = 0; i < nData; i++) {
    dataInputs.push(parseDataInput(r));
  }

  // distinct token-id table — VLQ count (`get_u32`) bounded by MAX_DISTINCT_TOKENS,
  // then `nTokens` raw 32-byte ids in first-seen order.
  const nTokens = r.readVlqU();
  if (nTokens > U32_MAX) {
    throw new TxParseError(
      `token count ${nTokens} exceeds u32::MAX (get_u32)`,
      'count-out-of-range',
    );
  }
  if (nTokens > MAX_DISTINCT_TOKENS) {
    throw new TxParseError(
      `too many tokens in transaction: ${nTokens} > ${MAX_DISTINCT_TOKENS}`,
      'count-out-of-range',
    );
  }
  const tokenTable: Uint8Array[] = [];
  for (let i = 0; i < nTokens; i++) {
    tokenTable.push(new Uint8Array(r.readBytes(32)));
  }

  // outputs -- VLQ count, then each candidate body resolving token indices against `tokenTable`.
  // JVM ErgoLikeTransactionSerializer.parse reads the count with getUShort (0xFFFF max) and reads
  // all candidates, then new ErgoLikeTransaction(...) enforces require(outputCandidates.size <= Short.MaxValue)
  // (ErgoLikeTransaction.scala:41, :98, :172-178). Parse reads through the loop in JVM order and
  // rejects > 32767 immediately after the loop (before eager output-tree re-encoding).
  const nOut = r.readUShortVLQ(
    'outputs count',
    (n) => new TxParseError(`outputs count ${n} exceeds 0xFFFF (JVM getUShort)`, 'count-out-of-range'),
  );
  if (nOut < 1) {
    throw new TxParseError(
      `outputs count ${nOut} below 1`,
      'count-out-of-range',
    );
  }
  const outputCandidates: ReturnType<typeof parseBoxCandidate>[] = [];
  for (let i = 0; i < nOut; i++) {
    outputCandidates.push(parseBoxCandidate(r, tokenTable, versions.ergoTree, store));
  }
  if (outputCandidates.length > TX_IO_MAX) {
    throw new TxParseError(
      `outputs count ${outputCandidates.length} exceeds ${TX_IO_MAX} (JVM ErgoLikeTransaction constructor)`,
      'count-out-of-range',
    );
  }

  // ergo-core ErgoTransaction.serializedId is eager (ErgoTransaction.scala:68): constructing the parsed
  // transaction re-encodes every output tree (bytesToSign), so one that parses but cannot be written
  // fails the JVM's parse. The re-encoding is cached and reused by the id and serialization.
  // Output trees only: bytesToSign also writes register and context-extension values from their
  // structure, and one of those that cannot be written is caught later, at the id and write sites
  // (a parse-time check over them is a recorded follow-up).
  // Order: ErgoTransactionSerializer.parse constructs the transaction once its last output is read
  // (:538-544), and nothing is checked after that: ErgoSerializer.parseBytes ignores trailing bytes
  // (avldb ErgoSerializer.scala:27-30), so the re-encoding runs after every output is parsed and
  // reports the JVM's failure whatever follows the transaction.
  for (let i = 0; i < outputCandidates.length; i++) {
    try {
      reencodeTreeBytes(outputCandidates[i]!.ergoTreeBytes);
    } catch (err) {
      throw new TxParseError(`output ${i}'s tree cannot be re-encoded`, 'output-tree-not-reencodable', { cause: err });
    }
  }

  // Bytes after the transaction are ignored: ErgoSerializer.parseBytes reads
  // the transaction and looks at nothing after it (avldb ErgoSerializer.scala:27-30);
  // a node takes a peer's transaction on its id, computed from the parsed
  // content (ErgoNodeViewSynchronizer.scala:830-832).

  const tx = { inputs, dataInputs, outputCandidates };
  parsedTxTreeVersion.set(tx, versions.ergoTree);
  return tx;
}

/**
 * Full transaction serialization (`Transaction::sigma_serialize`). Delegates to
 * the shared `writeEnvelope` writer (the entire envelope is identical to the
 * signing form except the per-input proof block); `includeProofs = true` emits
 * the proof-length VLQ + proof bytes. The io-count and token-table bounds — and
 * the distinct-token first-seen table build — all live in `writeEnvelope`.
 */
export function serializeTransaction(tx: ErgoLikeTransaction): Uint8Array {
  const w = new ByteWriter();
  writeEnvelope(tx, w, true);
  return w.toBytes();
}
