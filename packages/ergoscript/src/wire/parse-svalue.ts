/**
 * SValue wire-format parser. Byte-for-byte compatible with sigma-rust's
 * `ergotree-ir/src/serialization/data.rs::DataSerializer::sigma_parse`.
 *
 * SValue serialization is **type-driven**: the wire bytes contain no type tag
 * (the type is established by the surrounding context — typically a
 * `Const(tpe, value)` MIR node, whose `tpe` is parsed first and then passed
 * to `parseSValue` to drive value parsing). This file is the value half;
 * SType parsing lives in `parse-stype.ts`.
 *
 * Encoding rules (verified against sigma-rust):
 *   - SBoolean: 1 raw byte (0 → false, anything else → true; sigma-rust:
 *     `Literal::Boolean(r.get_u8()? != 0)`).
 *   - SByte: 1 raw byte interpreted as i8 (two's complement).
 *   - SShort, SInt: ZigZag VLQ (sigma-rust `get_i16` / `get_i32` both call
 *     `get_u64` then decode via `zig_zag_encode::decode_u32`; truncation to
 *     i16 is checked in the i16 path but on the wire it's identical bytes).
 *   - SLong: ZigZag VLQ i64.
 *   - SBigInt: VLQ length (sigma-rust uses `get_u16`, max 32 bytes) + raw
 *     big-endian signed two's-complement bytes (minimal encoding). The
 *     value's bit-width is determined by `bytes[0] & 0x80`: MSB set ⇒
 *     negative ⇒ sign-extend.
 *   - SGroupElement: 33 bytes, validated + normalized to canonical SEC1
 *     (F5 batch 4): 0x00-lead → canonical 33-zero identity (tail discarded);
 *     non-0x00-lead must curve-decode or throws
 *     `'group-element-invalid-point'`. See the GE canonical-bytes invariant
 *     in facts/ergoscript-eval.md.
 *   - SUnit: 0 bytes.
 *   - SColl[T]: VLQ-u16 length + each item parsed by T, EXCEPT:
 *       · SColl[SByte] → VLQ-u16 length + raw bytes (NativeColl optimization
 *         in sigma-rust: `CollKind::NativeColl(NativeColl::CollByte(_))`).
 *       · SColl[SBoolean] → VLQ-u16 length + LSB-first bit-packed bytes
 *         (`ceil(len/8)` bytes; trailing bits zero-padded). Mirrors
 *         sigma-rust's `WriteSigmaVlqExt::put_bits` / `get_bits` via
 *         `bitvec::BitVec<u8, Lsb0>`.
 *   - SOption[T]: 1-byte tag (0 = None, any nonzero = Some) + (if Some)
 *     inner value parsed by T. scorex-util VLQReader.getOption: ANY nonzero
 *     tag → Some (bytecode-verified F4-epilogue + SANTA-blessed F5 batch 1).
 *     sigma-rust `get_option` diverges (only exact 1 = Some; tag ≥ 2 → None,
 *     causing stream desync) — JVM canonical. Serializer emits canonical
 *     0x01/0x00; nonzero-noncanonical tags do not byte-round-trip (same on JVM).
 *     V3-gated: tree-version < 3 throws `SValueParseError('soption-tree-version-too-low')`.
 *     Version-gated DATA kinds (SOption, SHeader) enforce their gates from the
 *     threaded `treeVersion`; remaining kinds are version-free.
 *   - STuple[T1, T2, ...]: items in order, NO length prefix on the wire.
 *     The arity is recoverable from the SType.
 *
 * The kinds with no data form (SPreHeader, SContext, SGlobal, SAny, STypeVar)
 * throw `SValueParseError` with code `not-implemented-phase-2a`, a hard reject,
 * as the JVM's `SerializerException` is; SFunc data throws the soft
 * `'data-type-not-serializable'`, the JVM's rule 1009 (see the SFunc arm).
 * SBox shipped in phase 2f Stop α; SAvlTree shipped in phase 2h-b.
 * A `Coll`'s element type is checked as the JVM's `stypeToRType` checks it,
 * before any item (see the SColl arm).
 *
 * Cross-reference:
 *   - `~/projects/sigma-rust/sigma-rust/ergotree-ir/src/serialization/data.rs`
 *     (canonical wire encoding)
 *   - `~/projects/sigma-rust/sigma-rust/ergotree-ir/src/bigint256.rs::sigma_serialize`
 *     (SBigInt length-prefixed BE two's-complement)
 *   - `~/projects/sigmastate-interpreter/core/.../GroupElementSerializer.scala`
 *     (SGroupElement canonical parse: 0x00-lead ⇒ identity, else decodePoint)
 *   - `~/projects/sigma-rust/sigma-rust/sigma-ser/src/vlq_encode.rs::put_bits`
 *     (SColl[SBoolean] bit packing)
 */

import type { EvaluatedValueEntry, SType, SValue } from '../mir/types'
import { exprTpe } from '../mir/expr-tpe'
import { ByteReader, parseHeader, readVlqU32 } from '@ergots/scorex'
import { parseSigmaBoolean } from './sigma-boolean'
import { parseErgoTreeBytes } from './ergo-tree'
import { parseEvaluatedValue } from './evaluated-value'
import { ExprParseError } from './errors'
import { canonicalGePayload } from './_ge-canonical'
import { decodeUtf8Lossy } from './_utf8'
// The wire layer imports `fromData` and `tupleColl` from `../coll/build`
// directly. Its own module only reads `../mir/types`, `./class` and
// `./build`, as the module boundary says ("A collection's class" in
// `facts/ergoscript-eval.md`).
import { fromData, tupleColl } from '../coll/build'
import { arrayClassOf, CollTypeRefused } from '../coll/class'

// JVM `ErgoBox.MaxBoxSize` = `SigmaConstants.MaxBoxSize` = 4 * 1024
// (SigmaConstants.scala:24, surfaced at ErgoBox.scala:127). The SBox data
// parse reads the candidate span (value → registers) under a lazy
// `positionLimit` window of this many bytes, armed at candidate start
// (ErgoBoxCandidate.scala:191-192) and restored after the registers loop
// (:235); txId/index sit OUTSIDE the window (ErgoBox.scala:214-225).
// Crossing the window is JVM validation rule 1014 `CheckPositionLimit`
// (ValidationRules.scala:169-189), surfaced here as scorex
// `ReaderError('position-limit-exceeded')`.
const ERGO_BOX_MAX_SIZE = 4096

/** Decoded box additional registers, keyed by register id (R4 through R9). */
export type AdditionalRegisters = Record<number, EvaluatedValueEntry | undefined>

/** Read and validate register nodes in order (ErgoBoxCandidate.scala:226-234). */
export function parseAdditionalRegisters(r: ByteReader, treeVersion: number, valDefTypes: Map<number, SType>): AdditionalRegisters {
  const regCount = r.readU8()
  const registers: AdditionalRegisters = {}
  for (let i = 0; i < regCount; i++) {
    if (i >= 6) {
      throw new SValueParseError(`register index ${i} is beyond R9 (R4..R9 only)`, 'sbox-registers-out-of-range')
    }
    let entry: EvaluatedValueEntry | undefined
    try {
      entry = parseEvaluatedValue(r, treeVersion, valDefTypes)
    } catch (err) {
      if (err instanceof ExprParseError && err.code === 'tuple-arity-out-of-range') {
        throw new SValueParseError(err.message, 'sbox-register-tuple-arity')
      }
      throw err
    }
    if (entry === undefined) {
      throw new SValueParseError('SBox register node must be an EvaluatedValue', 'sbox-register-unsupported-expr')
    }
    if (violatesEvaluatedValueCheckV6Type(entry, treeVersion)) {
      throw new SValueParseError('SBox register type fails rule 1019 CheckV6Type', 'register-v6-type')
    }
    registers[4 + i] = entry
  }
  return registers
}

export class SValueParseError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message)
    this.name = 'SValueParseError'
  }
}

/**
 * Zero-width types occupy no bytes in data serialization: `SUnit` itself,
 * collections of zero-width elements, and tuples whose items are all zero-width.
 * Mirrors JVM `CoreDataSerializer.isZeroWidth` (`CoreDataSerializer.scala:159-164`).
 */
export function isZeroWidth(tpe: SType): boolean {
  switch (tpe.tag) {
    case 'SUnit':
      return true
    case 'SColl':
      return isZeroWidth(tpe.elem)
    case 'STuple':
      return tpe.items.every(isZeroWidth)
    default:
      return false
  }
}

/**
 * Rule-1019 `CheckV6Type` predicate: true iff `tpe`, recursing through `STuple`
 * items and `SColl`/`SCollection` elemType, contains a leaf that is an
 * `SOption` (any element type), `SHeader`, or `SUnsignedBigInt`.
 *
 * Mirrors JVM `ValidationRules.scala:165-205` (`CheckV6Type`):
 *   - `v6TypeCheck(tpe)` rejects iff `tpe.isOption` OR `tpe.typeCode == SHeader`
 *     (104) OR `tpe.typeCode == SUnsignedBigInt` (9).
 *   - `step(STuple)` → `items.foreach(step)`; `step(SCollection)` →
 *     `step(elemType)` — and STuple is matched BEFORE SCollection in the JVM
 *     (STuple <: SCollection). Our `SType` union tags STuple / SColl / SOption
 *     disjointly, so the explicit STuple-before-SColl ordering is moot here,
 *     but the per-arm shape is kept identical to the JVM `step`.
 *
 * It is not a version gate: the rule refuses these types in a register at every
 * version, and the type read has its own version rules (`parseSType`).
 *
 * The JVM enforces `CheckV6Type` at two ingress points, both served by this one
 * predicate: box registers (`ErgoBoxCandidate.scala:232`, here in
 * `parseAdditionalRegisters`, once each value is read) and context-extension values
 * (`ContextExtension.scala:62`, sigma-state v6.0.6 — `@ergots/transaction`'s
 * `parseContextExtension`, which is why it is exported). The JVM-blessed
 * witness W7 is a register case.
 */
export function violatesCheckV6Type(tpe: SType): boolean {
  switch (tpe.tag) {
    // STuple first, matching the JVM `step` (STuple <: SCollection).
    case 'STuple':
      return tpe.items.some(violatesCheckV6Type)
    case 'SColl':
      return violatesCheckV6Type(tpe.elem)
    // Leaf v6TypeCheck: any Option, SHeader (104), SUnsignedBigInt (9).
    case 'SOption':
    case 'SHeader':
    case 'SUnsignedBigInt':
      return true
    default:
      return false
  }
}

/** Rule 1019 reads a Tuple's item types in order (ValidationRules.scala:188-194). */
export function violatesEvaluatedValueCheckV6Type(entry: EvaluatedValueEntry, treeVersion: number): boolean {
  const expr = entry.expr
  if (expr?.tag === 'Tuple') {
    return expr.items.some(item => violatesCheckV6Type(exprTpe(item, treeVersion)))
  }
  return violatesCheckV6Type(entry.tpe)
}

/**
 * Parse an SValue from the reader `r`, driven by the type `t`. Throws
 * {@link SValueParseError} on malformed bytes or on deferred kinds, and
 * `ReaderError('max-tree-depth-exceeded')` (from the shared reader-level
 * depth counter) when data nesting exceeds the reader's `maxTreeDepth`.
 *
 * The reader cursor advances exactly the number of bytes the encoding
 * consumes; the caller can chain further reads. Trailing-byte checks
 * (e.g. `r.isExhausted` after a top-level call) are the caller's
 * responsibility.
 *
 * `treeVersion` is the ErgoTree header version (0–7) of the enclosing tree.
 * It gates SHeader: tree-version < 3 throws `sheader-tree-version-too-low`.
 * Mirrors sigma-rust `ergotree-ir/src/serialization/data.rs:196` where the
 * same version check is `r.tree_version() >= ErgoTreeVersion::V3`.
 */
export function parseSValue(t: SType, treeVersion: number, r: ByteReader, valDefTypes: Map<number, SType>): SValue {
  // MaxTreeDepth bound (consensus) — mirrors the JVM `CoreByteReader.level`:
  // `CoreDataSerializer.deserialize` does `r.level = depth + 1` at the top of
  // EVERY data-value call and `r.level = r.level - 1` at the bottom
  // (`CoreDataSerializer.scala:95-96,148`); `CoreByteReader.level_=` throws when
  // the new level > maxTreeDepth (default 110). The counter lives on the reader
  // and is SHARED with the expr-node parser (`parseExpr`) and the SigmaBoolean
  // parser (`parseSigmaBoolean`), exactly as the JVM shares one `r.level` across
  // ValueSerializer / CoreDataSerializer / SigmaBoolean.serializer. So this guard
  // participates in the whole-tree depth budget automatically — there is no
  // separate threaded `depth` to keep in sync.
  //
  // The limit fires DATA-DRIVEN: enterDepth runs once per parseSValue call, and
  // empty/shallow data never recurses, so a deeply-nested TYPE with empty data is
  // accepted (the JVM only descends into elements present). The level is lowered only
  // on a normal return, as the JVM's `r.level = r.level - 1` is (no finally,
  // CoreDataSerializer.scala:148): a throw that a soft-fork degrade catches leaves it
  // raised (facts/ergoscript-wire.md, "Reader depth after a degrade").
  r.enterDepth()
  const value = parseSValueBody(t, treeVersion, r, valDefTypes)
  r.exitDepth()
  return value
}

/**
 * Body of {@link parseSValue}, run inside the reader-level depth guard. Kept
 * as a separate function so the single enter/exit pair in `parseSValue` wraps
 * every `switch` arm (including the early-returning ones) without repeating
 * the exit per arm.
 */
function parseSValueBody(t: SType, treeVersion: number, r: ByteReader, valDefTypes: Map<number, SType>): SValue {
  switch (t.tag) {
    case 'SBoolean':
      // sigma-rust: `Literal::Boolean(r.get_u8()? != 0)`. Any nonzero byte
      // is `true`; we mirror the permissive read rather than rejecting
      // non-{0,1} values.
      return { kind: 'Boolean', value: r.readU8() !== 0 }

    case 'SByte': {
      // i8 two's-complement: sign-extend by left-shift / arithmetic-right-shift.
      const b = r.readU8()
      return { kind: 'Byte', value: (b << 24) >> 24 }
    }

    case 'SShort': {
      // sigma-rust serializes SShort via `put_i16` →
      // `put_u32(encode_i32(v as i32) as u32)` (sigma-ser/src/vlq_encode.rs:52).
      // The `as u32` truncation discards sign-extension above i32, so wire
      // bytes never exceed the u32 range. We mirror sigma-rust's decode path:
      // read the raw VLQ u64, truncate to u32, ZigZag-decode in i32 space,
      // then narrow to i16 via shift sign-extension.
      const raw = r.readVlqBigInt()
      const u32 = Number(raw & 0xffffffffn)
      const i32 = (u32 >>> 1) ^ -(u32 & 1)
      // i16 narrow: `(x << 16) >> 16` — left-shift to put bit 15 in the JS
      // sign bit, then arithmetic right-shift to sign-extend.
      const i16 = (i32 << 16) >> 16
      return { kind: 'Short', value: i16 }
    }

    case 'SInt': {
      // sigma-rust serializes SInt via `put_i32` → `put_u64(encode_i32(v))`
      // (sigma-ser/src/vlq_encode.rs:74). `encode_i32` returns u64 with the
      // upper 32 bits sign-extended from the i32 ZigZag result (because the
      // intermediate i32 expression is cast to u64). Decoding via the i64
      // ZigZag path would lose precision near i32::MAX/MIN — sigma-rust's
      // `decode_u32` truncates to u32 *first*, then ZigZag-decodes in i32
      // space (sigma-ser/src/zig_zag_encode.rs:20).
      const raw = r.readVlqBigInt()
      const u32 = Number(raw & 0xffffffffn)
      // ZigZag i32 decode: `(u32 >>> 1) ^ -(u32 & 1)`. `>>>` and `|0`/binary
      // ops in JS operate on 32-bit integers, so the result is naturally i32.
      const decoded = (u32 >>> 1) ^ -(u32 & 1)
      return { kind: 'Int', value: decoded | 0 }
    }

    case 'SLong':
      // i64-range signed VLQ — number is too narrow.
      return { kind: 'Long', value: r.readVlqBigIntSigned() }

    case 'SBigInt': {
      // JVM CoreDataSerializer.scala:112-117 (sigma-state v6.0.6): `getUShort().toShort`
      // — above 0xFFFF a hard IAE (getUShort's own bound); 33..0x7FFF throw at once
      // (a Short > 32 bytes); 0 and 0x8000..0xFFFF (negative as a Short) reach
      // `getBytes`, which checks the window first (rule 1014) before the
      // empty/negative message. sigma-rust's BigInt256::from_be_slice returning
      // None on empty input (bigint256.rs:38) matches the Scala `new BigInteger`
      // throw on empty bytes — both reachable only once the window passes.
      const len = r.readUShortVLQ(
        'SBigInt length',
        (n) => new SValueParseError(`SBigInt length ${n} exceeds u16`, 'bigint-too-large'),
      )
      const size = (len << 16) >> 16
      if (size > 32) {
        throw new SValueParseError(`SBigInt length ${len} exceeds 32 bytes`, 'bigint-too-large')
      }
      if (size <= 0) {
        r.readBytes(0) // the window check getBytes makes first
        if (size === 0) {
          throw new SValueParseError('SBigInt requires at least 1 byte of content', 'bigint-empty')
        }
        throw new SValueParseError(`SBigInt length ${len} is negative as a Short`, 'bigint-too-large')
      }
      const bytes = r.readBytes(size)
      return { kind: 'BigInt', value: decodeBigIntBE(bytes) }
    }

    case 'SGroupElement': {
      // F5 batch 4: validate + normalize per the GE canonical-bytes invariant
      // (facts/ergoscript-eval.md). JVM GroupElementSerializer.parse:35-42 —
      // 0x00-lead ⇒ identity (tail discarded); else decodePoint curve-validates.
      // Defensive copy: `readBytes` returns a subarray view; `new Uint8Array` detaches even for Node Buffers.
      const raw = new Uint8Array(r.readBytes(33))
      return {
        kind: 'GroupElement',
        value: canonicalGePayload(
          raw,
          (cause) =>
            new SValueParseError(
              `SGroupElement payload is not a valid curve point: ${cause}`,
              'group-element-invalid-point'
            )
        ),
      }
    }

    case 'SUnit':
      return { kind: 'Unit' }

    case 'SColl': {
      // Length is VLQ-u16 (sigma-rust: `r.get_u16()? as usize`).
      const len = r.readUShortVLQ(
        'SColl length',
        (n) => new SValueParseError(`SColl length ${n} exceeds u16 bound`, 'coll-length-out-of-range'),
      )
      // Rule 1020 CheckZeroWidthCollection (CoreDataSerializer.scala:169):
      // zero-width elements consume no input bytes, so the declared length is not
      // bounded by positionLimit checks and must be rejected (soft-forkable).
      if (isZeroWidth(t.elem)) {
        throw new SValueParseError(
          `Collection with zero-width element type ${t.elem.tag} cannot be deserialized (rule 1020)`,
          'zero-width-collection'
        )
      }
      // SColl[SByte] is the NativeColl optimization: bytes are NOT
      // individually VLQ-encoded.
      if (t.elem.tag === 'SByte') {
        const raw = r.readBytes(len)
        const items: SValue[] = new Array(len)
        for (let i = 0; i < len; i++) {
          items[i] = { kind: 'Byte', value: (raw[i]! << 24) >> 24 }
        }
        return fromData(t.elem, items)
      }
      // SColl[SBoolean]: LSB-first bit-packed bytes.
      if (t.elem.tag === 'SBoolean') {
        const byteLen = Math.ceil(len / 8)
        const raw = r.readBytes(byteLen)
        const items: SValue[] = new Array(len)
        for (let i = 0; i < len; i++) {
          const byte = raw[i >> 3]!
          const bit = (byte >> (i & 7)) & 1
          items[i] = { kind: 'Boolean', value: bit === 1 }
        }
        return fromData(t.elem, items)
      }
      // General case: the item RType first, then each item by `t.elem`. The JVM's deserializeColl
      // (CoreDataSerializer.scala:166-193) builds the item RType before it reads any item, an empty
      // collection included: a tuple element of other than two items takes collRType(AnyType) unchecked
      // (:179-180); any other element goes through Evaluation.stypeToRType (:177-178, :181-182).
      if (t.elem.tag !== 'STuple' || t.elem.items.length === 2) {
        try {
          arrayClassOf(t.elem)
        } catch (error) {
          if (!(error instanceof CollTypeRefused)) throw error
          throw new SValueParseError(error.message, 'coll-elem-type-no-rtype')
        }
      }
      const items: SValue[] = []
      for (let i = 0; i < len; i++) {
        items.push(parseSValue(t.elem, treeVersion, r, valDefTypes))
      }
      return fromData(t.elem, items)
    }

    case 'SOption': {
      // V3-gated DATA: the JVM deserializes Option DATA only at tree-version
      // ≥ 3 (CoreDataSerializer.scala:140-143 — the SOption arm is guarded by
      // isV3OrLaterErgoTreeVersion; pre-v3 falls through to
      // CheckSerializableTypeCode/ValidationRule 1009 + SerializerException).
      // Recursive by construction: Option nested anywhere inside a constant's
      // type tree (Coll[Option[T]], pairs, …) reaches this arm via recursion —
      // the same shape as the JVM's recursive deserialize. Same gate family as
      // the SHeader gate below.
      if (treeVersion < 3) {
        throw new SValueParseError(
          `SOption SValue requires tree-version >= 3; got treeVersion=${treeVersion}`,
          'soption-tree-version-too-low'
        )
      }
      // Option DATA tag (scorex-util VLQReader.getOption — bytecode-verified
      // F4-epilogue + SANTA-blessed SOption.nonzero_data_tag): `0` → None;
      // ANY nonzero → Some, payload follows. NB sigma-rust `get_option`
      // (`1 => Some, _ => None`) is a FORK on tags ≥ 2 — a 0x02-tag Some
      // mis-reads as None and desyncs the byte stream; no longer mirrored
      // (F5 batch 1, 2026-06-08). Serialize emits canonical 0x01/0x00, so a
      // nonzero-noncanonical tag does not byte-round-trip — same on the JVM.
      const tag = r.readU8()
      if (tag !== 0) {
        const inner = parseSValue(t.elem, treeVersion, r, valDefTypes)
        return { kind: 'Option', elem: t.elem, value: inner }
      }
      return { kind: 'Option', elem: t.elem, value: null }
    }

    case 'STuple': {
      // No length prefix; arity comes from the SType. The JVM data reader's
      // tuple arm (`CoreDataSerializer.scala:139-144`) builds a `Tuple2` for
      // a pair and `Colls.fromArray(arr)(sigma.AnyType)` through
      // `Evaluation.toDslTuple` (`Evaluation.scala:99-102`) for a tuple of
      // any other arity. A pair is `kind: 'Tuple'`; the `Coll[Any]` is
      // `tupleColl(items)`, which the `coll/` module builds with
      // `elem: SANY_JVM` and the plain class over `Object[]`.
      const items: SValue[] = new Array(t.items.length)
      for (let i = 0; i < t.items.length; i++) {
        items[i] = parseSValue(t.items[i]!, treeVersion, r, valDefTypes)
      }
      if (t.items.length === 2) return { kind: 'Tuple', items }
      return tupleColl(items)
    }

    case 'SSigmaProp':
      // Inline `Const(SSigmaProp, _)` is the canonical wire form for P2PK
      // ErgoTrees (the address `9f…` form deserializes to a tree whose
      // body is `Const(SSigmaProp, ProveDlog(EcPoint))`). The value
      // parser delegates to `parseSigmaBoolean`, which returns the
      // structural 6-variant SigmaBoolean discriminated union
      // (TrivialProp / ProveDlog / ProveDhTuple / Cand / Cor / Cthreshold)
      // — see phase 2g-medium.
      return { kind: 'SigmaProp', value: parseSigmaBoolean(r) }

    case 'SBox': {
      // SBox wire encoding (sigma-rust `chain/ergo_box.rs:201-223`).
      //
      // Read sequence (sigma-rust reads into ErgoBoxCandidate then appends
      // tx_id + index for full ErgoBox):
      //
      //   value           — VLQ u64 (BoxValue wraps u64; plain VLQ, NOT ZigZag)
      //   ergo_tree_bytes — one ErgoTree, parsed on this reader by
      //                     `parseErgoTreeBytes` under the box rules (see below);
      //                     its span as received is stored verbatim on the SBox.
      //   creation_height — VLQ u32 (`put_u32`)
      //   tokens_count    — raw u8 (`put_u8`, NOT VLQ); no count gate — the
      //                     u8 ceiling 255 is the natural bound (JVM getUByte,
      //                     ErgoBoxCandidate.scala:200); the real bound is the
      //                     4096-byte candidate window below
      //   per-token       — 32-byte TokenId (raw) + VLQ u64 amount (`put_u64`)
      //   additional_regs — raw u8 count (`put_u8`) + per-register:
      //                     SType byte + SValue bytes (same as inline Const wire)
      //   transaction_id  — 32 raw bytes
      //   index           — VLQ u16 (`put_u16` in sigma-ser = VLQ, NOT raw BE)

      // Retained-bytes capture (F5 batch 4 E): the JVM parse snapshots the
      // position before reading any field and hands the consumed slice to
      // the ErgoBox constructor as `_bytes` (ErgoBox.scala:214-225). Box
      // equality/id derive from these bytes, so non-canonical-but-accepted
      // encodings (e.g. garbage-tail identity GE registers, normalized at
      // the SValue layer) still yield JVM-faithful distinct ids.
      const boxStart = r.position

      // 4096-byte candidate window (F5 batch 5): arm at candidate start —
      // mirrors ErgoBoxCandidate.scala:191-192. The window is LAZY (one
      // entry check per logical read, strict `>`, straddles tolerated, an
      // overrun by the candidate's FINAL read escapes — see the positionLimit
      // block in facts/scorex.md). The save/restore is INLINE, NOT
      // try/finally: a window-overrun throw abandons the parse exactly like
      // the JVM (the reader is not reused after a parse error). A nested box
      // (in a register) legitimately arms a window EXCEEDING this one for its
      // inner span — the setter has no clamp (CoreByteReader.scala:133-137).
      const previousPositionLimit = r.positionLimit
      r.positionLimit = r.position + ERGO_BOX_MAX_SIZE

      // --- value (VLQ u64, unsigned) ---
      const value = r.readVlqBigInt()

      // --- ergoTreeBytes ---
      // `parseErgoTreeBytes` (ergo-tree.ts) parses one tree on this reader under the box
      // rules, as the JVM box parser's `deserializeErgoTree` call does
      // (ErgoBoxCandidate.scala:194, whose 2-argument form passes `checkType = true`,
      // ErgoTreeSerializer.scala:137-139): rule 1001 applies here, unlike in the lenient
      // bare `parseTree`. It returns the tree's span as received. The same helper is
      // consumed by `@ergots/transaction`'s ErgoBoxCandidate codec, so the box's tree
      // grammar lives in one place.
      const ergoTreeBytes = parseErgoTreeBytes(r, valDefTypes)

      // --- creation_height (VLQ; rejects > Int.MaxValue (2^31-1) to match the
      //     JVM consensus reader `r.getUIntExact` (ErgoBoxCandidate.scala:195) =
      //     `getUInt().toIntExact` (CoreByteReader.scala:73), which throws an
      //     ArithmeticException for any value > 0x7fffffff. The ceiling is i32,
      //     NOT u32 (the prior `> 0xffffffff` mirrored the non-canonical
      //     sigma-rust `get_u32` at chain/ergo_box.rs:351 — looser than the JVM,
      //     a latent fork on a hand-crafted height in (2^31, 2^32)). NO-FORK per
      //     ErgoBoxCandidate.scala:195-199: v4.x used `.toInt` (wrap-to-negative,
      //     then rejected by tx-validation rule #122); v5.x throws at parse —
      //     same accept/reject outcome. ergots is a v5+/v6 validator → parse-
      //     reject here. (The scorex header-height u32 sibling is deferred to its
      //     own branch.) ---
      const creationHeight = r.readVlqU()
      if (creationHeight > 0x7fffffff) {
        throw new SValueParseError(
          `SBox creation_height ${creationHeight} exceeds 2^31-1 (Int.MaxValue; JVM getUIntExact)`,
          'sbox-creation-height-out-of-range'
        )
      }

      // --- tokens (raw u8 count + per-token 32-byte id + VLQ u64 amount) ---
      // NO count gate: the JVM reads `nTokens = r.getUByte()` bare
      // (ErgoBoxCandidate.scala:200) — the u8 read's natural ceiling 255 is
      // the only count bound; the real gate is the 4096-byte candidate window
      // armed above. (The pre-F5-batch-5 >122 gate mirrored sigma-rust's
      // BoundedVec<Token, 1, 122> — their own comment, ergo_box.rs:100-104,
      // marks it a count-shaped approximation of the size rule. SANTA-measured
      // boundary: 123 tokens fits the window; the JVM accepts.)
      const tokenCount = r.readU8() // raw u8, NOT VLQ
      const tokens: { id: Uint8Array; amount: bigint }[] = []
      for (let i = 0; i < tokenCount; i++) {
        const id = new Uint8Array(r.readBytes(32))
        const amount = r.readVlqBigInt() // VLQ u64 unsigned
        tokens.push({ id, amount })
      }

      // --- additional_registers (raw u8 count + per-register Const/Tuple wire) ---
      // Factored into `parseAdditionalRegisters` (shared with @ergots/transaction's
      // ErgoBoxCandidate codec), in the JVM's order (ErgoBoxCandidate.scala:226-234):
      // raw u8 count, then per register the id (a seventh rejects when reached), the
      // Const/Tuple value (opaqueBytes for the Tuple-Expr form), then the rule-1019
      // CheckV6Type check, all under the threaded treeVersion.
      const registers = parseAdditionalRegisters(r, treeVersion, valDefTypes)

      // Restore the enclosing window: the candidate span ends with the
      // registers; txId/index sit OUTSIDE it — mirrors the
      // ErgoBoxCandidate.scala:235 restore running BEFORE ErgoBox's
      // txId/index reads (ErgoBox.scala:214-225).
      r.positionLimit = previousPositionLimit

      // --- transaction_id (32 raw bytes) ---
      const txId = new Uint8Array(r.readBytes(32))

      // --- index (a VLQ, NOT raw 2-byte BE: the JVM's getUShort, ErgoBox.scala:218, so the parse
      //     bound is 0xFFFF. The JVM holds the index as a Short (:224) and writes it with putUShort
      //     (:211), which rejects the negative Short that 0x8000-0xFFFF parse to, so the SBox write
      //     bound is 0x7FFF: Round-trip Carve-out 9 in facts/ergoscript-wire.md) ---
      const index = r.readUShortVLQ(
        'SBox index',
        (n) => new SValueParseError(`SBox index ${n} exceeds 0xFFFF (JVM getUShort)`, 'sbox-index-out-of-range'),
      )

      return {
        kind: 'Box',
        value: {
          value,
          ergoTreeBytes,
          registers,
          tokens,
          creationHeight,
          txId,
          index,
          // Detached copy: scorex `slice` returns a view over the reader's backing buffer.
          retainedBytes: new Uint8Array(r.slice(boxStart, r.position)),
        },
      }
    }

    case 'SAvlTree': {
      // SAvlTree wire encoding (sigma-rust `mir/avl_tree_data.rs:79-90`).
      //
      // Read sequence:
      //   digest          — ADDigest scorex_parse: 33 RAW bytes (Digest<N>
      //                     is `read_exact(&mut [0u8; N])` —
      //                     ergo-chain-types/src/digest32.rs:154-158).
      //                     The 33rd byte is the tree-height byte; the
      //                     first 32 bytes are the root hash. Stored
      //                     verbatim (no parse/validation here — the
      //                     evaluator decides what to do with the contents).
      //   treeFlags       — raw u8 (`r.get_u8()?`). Bits 3-7 are reserved
      //                     and round-trip identically; we do NOT mask
      //                     them off because that would silently drop
      //                     bytes the wire fixed.
      //   keyLength       — VLQ u32 (`r.get_u32()?` → readVlqU32, which
      //                     rejects values above `2^32 - 1`). Stored as JS
      //                     number. The serializer takes less, [0, 2^31): the
      //                     JVM holds the value as an Int and its putUInt
      //                     rejects a negative one (Round-trip Carve-out 6).
      //   valueLengthOpt  — Option<Box<u32>> SigmaSerializable
      //                     (`serialization/serializable.rs:223-230`; JVM
      //                     `AvlTreeData.scala:85` reads via `r.getOption(...)`
      //                     — scorex-util getOption: any nonzero tag → Some).
      //                     Read 1-byte tag: any non-zero tag means Some,
      //                     `0` means None. Parser is permissive (`tag != 0`)
      //                     where serializer writes only `0` or `1`; the
      //                     serializer round-trip will canonicalize to `0x01`.
      const digest = new Uint8Array(r.readBytes(33))
      const treeFlags = r.readU8()
      const keyLength = readVlqU32(r, 'SAvlTree.keyLength')
      const optTag = r.readU8()
      const valueLengthOpt = optTag !== 0 ? readVlqU32(r, 'SAvlTree.valueLengthOpt') : null
      return {
        kind: 'AvlTree',
        value: { digest, treeFlags, keyLength, valueLengthOpt },
      }
    }

    // ---------------------------------------------------------------------
    case 'SHeader': {
      // V3-gated: SHeader SValue literals in segregated-constants sections
      // require ErgoTree version >= 3. Mirrors sigma-rust
      // `ergotree-ir/src/serialization/data.rs:196`:
      //   `SHeader if r.tree_version() >= ErgoTreeVersion::V3 =>
      //     Literal::Header(Box::new(Header::scorex_parse(r)?))`
      // Falls through at V<3 to the NotSupported error.
      if (treeVersion < 3) {
        throw new SValueParseError(
          `SHeader SValue requires tree-version >= 3; got treeVersion=${treeVersion}`,
          'sheader-tree-version-too-low'
        )
      }
      // id basis: scorex parseHeader derives id from the consumed input slice
      // (JVM ErgoHeader.scala:167-180), so no local override is needed; that
      // derivation still runs only after the whole solution is read, same as
      // before this task — only the GE normalization timing moved.
      // F5 batch 4 / Task 4D — GE canonical-bytes invariant on the hydration
      // leg. The `validatePoint` hook below runs INSIDE parseHeader, right
      // after each point is read, mirroring the JVM: it parses minerPk + (v1)
      // powOnetimePk through GroupElementSerializer AS EACH IS READ
      // (AutolykosSolution.sigmaSerializerV1.parse ErgoHeader.scala:73-74,
      // .sigmaSerializerV2.parse :90): 0x00-lead → identity POINT (tail
      // discarded); invalid non-0x00-lead → throw, before the next field's
      // read can trip the enclosing tree's read-window (rule 1014) first.
      // scorex readFixed returns subarray VIEWS into the reader buffer —
      // .slice() detaches the verbatim (valid-point) path; the normalize
      // path is already fresh.
      const header = parseHeader(r, {
        validatePoint: (bytes, field) => canonicalGePayload(new Uint8Array(bytes), (cause) =>
          new SValueParseError(`SHeader ${field} is not a valid curve point: ${cause}`, 'group-element-invalid-point')),
      })
      return { kind: 'Header', value: header }
    }

    // ---------------------------------------------------------------------
    // SString, and the kinds with no data form.
    // ---------------------------------------------------------------------
    case 'SString': {
      // JVM CoreDataSerializer.scala:104-110 (sigma-state v6.0.6): `getUIntExact` length, then
      // `new String(bytes, UTF_8)`. Decoded with the JVM-faithful `decodeUtf8Lossy`, NOT
      // `TextDecoder`: that strips a leading byte-order mark (Java keeps U+FEFF) and splits an
      // ill-formed surrogate `ed a0 80` into three U+FFFD (Java gives one), so two strings the
      // JVM tells apart would compare equal (facts/ergoscript-wire.md "SString data").
      // Harness needs SString parsing for output-roundtrip on boxes whose
      // registers carry SString values (mainnet first surfaces this at
      // h=766,915 tx 15 output 1; iter-17 closes the phase-2a deferral).
      const len = readVlqU32(r, 'SString.length')
      // getUIntExact (CoreDataSerializer.scala:105): ArithmeticException above
      // Int.MaxValue, thrown BEFORE getBytes — so, unlike SBigInt/SUnsignedBigInt's
      // toShort shape above, this check precedes the window check.
      if (len > 0x7fffffff) {
        throw new SValueParseError(`SString length ${len} exceeds Int.MaxValue`, 'string-too-long')
      }
      const bytes = r.readBytes(len)
      return { kind: 'String', value: decodeUtf8Lossy(bytes) }
    }

    case 'SFunc':
      // No data form: CoreDataSerializer.deserialize's fallback runs rule 1009 CheckSerializableTypeCode
      // (CoreDataSerializer.scala:144-146), and SFunc's code 112 is above LastDataType (111), so the rule
      // throws, a ValidationException: soft, and a sized tree degrades. The type is read only from v3
      // (below v3 its type read fails rule 1018 first).
      throw new SValueParseError(
        'SFunc data has no data form (rule 1009 CheckSerializableTypeCode)',
        'data-type-not-serializable'
      )

    case 'SPreHeader':
    case 'SContext':
    case 'SGlobal':
    case 'SAny':
    case 'STypeVar':
      // No data form either, and a code at or below LastDataType (111): rule 1009 passes, and the JVM
      // throws a SerializerException (CoreDataSerializer.scala:144-146), a hard reject.
      throw new SValueParseError(
        `parseSValue ${t.tag} is not implemented in phase 2a`,
        'not-implemented-phase-2a'
      )

    case 'SUnsignedBigInt': {
      // JVM CoreDataSerializer.scala:118-124 (sigma-state v6.0.6): the same
      // `getUShort().toShort` shape as SBigInt above — above 0xFFFF a hard IAE;
      // 33..0x7FFF throw at once; a negative-as-Short size reaches `getBytes`,
      // which checks the window first. Unlike SBigInt, size 0 is a normal,
      // accepted value: `BigIntegers.fromUnsignedByteArray` gives 0n for empty
      // input (must accept — rejecting would be stricter than the JVM = fork.
      // See P2a spec §3). The type is read only from tree v3 (below v3 its read
      // fails rule 1017 first, parse-stype.ts), so no version check is made here.
      const len = r.readUShortVLQ(
        'SUnsignedBigInt length',
        (n) => new SValueParseError(`SUnsignedBigInt length ${n} exceeds u16`, 'unsigned-bigint-too-large'),
      )
      const size = (len << 16) >> 16
      if (size > 32) {
        throw new SValueParseError(`SUnsignedBigInt length ${len} exceeds 32 bytes`, 'unsigned-bigint-too-large')
      }
      if (size < 0) {
        r.readBytes(0) // the window check getBytes makes first
        throw new SValueParseError(`SUnsignedBigInt length ${len} is negative as a Short`, 'unsigned-bigint-too-large')
      }
      const bytes = r.readBytes(size)
      return { kind: 'UnsignedBigInt', value: decodeUnsignedBigIntBE(bytes) }
    }

    default: {
      // Compile-time exhaustiveness: every variant must be matched above.
      const _exhaust: never = t
      throw new SValueParseError(
        `Unreachable SType variant: ${JSON.stringify(_exhaust)}`,
        'unreachable'
      )
    }
  }
}

/** Decode unsigned big-endian magnitude bytes to bigint ([] -> 0n). See spec §3. */
function decodeUnsignedBigIntBE(bytes: Uint8Array): bigint {
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  return n
}

/**
 * Decode a big-endian two's-complement signed integer from `bytes`.
 *
 * Empty bytes → 0n (sigma-rust rejects this on the BigInt256 path because
 * an empty serialization is invalid; the check happens in
 * `BigInt256::from_be_slice` returning `None`. We never receive empty
 * bytes from a valid stream — `len > 0` is implicit in the encoding —
 * but we tolerate the edge case rather than throw mid-parse.).
 *
 * For non-empty input, the algorithm is straightforward:
 *   1. Pack the unsigned magnitude as a big-endian BigInt.
 *   2. If the high bit of the first byte is set, the value is negative;
 *      subtract `2^(8*len)` to sign-extend.
 */
function decodeBigIntBE(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n
  let result = 0n
  for (let i = 0; i < bytes.length; i++) {
    result = (result << 8n) | BigInt(bytes[i]!)
  }
  // Sign-extend if the leading bit was set.
  if ((bytes[0]! & 0x80) !== 0) {
    result -= 1n << BigInt(bytes.length * 8)
  }
  return result
}
