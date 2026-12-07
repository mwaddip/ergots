/**
 * SValue wire-format serializer. Byte-for-byte compatible with sigma-rust's
 * `ergotree-ir/src/serialization/data.rs::DataSerializer::sigma_serialize`.
 *
 * Mirror of {@link parseSValue}. See `parse-svalue.ts` for the encoding
 * model and the cross-references to sigma-rust source. This module only
 * ever writes — it never reads back its own output; round-trip correctness
 * is enforced by `test/svalue.test.ts`.
 *
 * Error model: a `SValueSerializeError` is thrown for any mismatch between
 * `t` and `v` (e.g. `t.tag === 'SBoolean'` but `v.kind === 'Int'`), except
 * at `SUnit` (which emits no bytes and does not inspect `v`, matching
 * `CoreDataSerializer.scala:23`), and for argument-bounds violations
 * (GroupElement length ≠ 33, STuple arity mismatch, SColl length > 65535). The asymmetry with reader errors is
 * intentional and matches the rest of the package — serialize-time inputs
 * are programmer-controlled, so a mismatch is a contract violation, not
 * untrusted-data handling.
 */

import type { ErgoBox, EvaluatedValueEntry, SType, SValue } from '../mir/types'
import { serializeExpr } from './serialize'
import { SANY_JVM } from '../mir/types'
import { ByteWriter, serializeHeader } from '@ergots/scorex'
import { castArray, CollClassCast, type CollValue } from '../coll'
import { serializeSType } from './serialize-stype'
import { serializeSigmaBoolean } from './sigma-boolean'
import { reencodeTreeBytes } from './box-tree'
import { isZeroWidth } from './parse-svalue'

export class SValueSerializeError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message)
    this.name = 'SValueSerializeError'
  }
}

/** The collection count at CoreDataSerializer.scala:57 (sigma-state 6.0.7). */
export function checkSerializedCollLength(length: number): void {
  if (length > 0xffff) {
    throw new SValueSerializeError(
      `SColl length ${length} exceeds u16 bound`,
      'coll-length-out-of-range'
    )
  }
}

/** The primitive toArray casts at CoreDataSerializer.scala:59-62 (sigma-state 6.0.7). */
export function castSerializedCollArray(v: CollValue, array: 'byte' | 'boolean'): SValue[] {
  try {
    return castArray(v, array, 'serialize')
  } catch (e) {
    if (e instanceof CollClassCast) {
      throw new SValueSerializeError(e.message, 'type-value-mismatch')
    }
    throw e
  }
}

/**
 * Write the first 5 canonical box body fields shared by both the full
 * `ErgoBox` wire format and the `ErgoBoxCandidate` (no-ref) variant.
 *
 * Fields written (sigma-rust `serialize_box_with_indexed_digests`,
 * `chain/ergo_box.rs:302-344`):
 *   value           — VLQ u64 (BoxValue, unsigned — NOT ZigZag)
 *   ergo_tree       — the tree re-encoded, `reencodeTreeBytes(box.ergoTreeBytes)`: the JVM
 *                     writes `serializeErgoTree(box.ergoTree)` (ErgoBoxCandidate.scala:142);
 *                     `ergoTreeBytes` itself (R1, `propositionBytes`) stays as received
 *   creation_height — VLQ; JVM reads via `getUIntExact` (i32 ceiling, 2^31-1)
 *   tokens_count    — raw u8 (NOT VLQ), max 255 (the u8 wire ceiling; JVM
 *                     putUByte 0..255 assert, ErgoBoxCandidate.scala:144)
 *   per-token       — 32-byte id (raw) + VLQ u64 amount
 *   additional_regs — raw u8 count + per-register: SType bytes + SValue bytes
 *
 * Exported so that `ergo-box-bytes.ts` (`serializeBoxBytes` /
 * `serializeBoxBytesWithoutRef`) can delegate here instead of duplicating
 * the body. The SBox arm below also calls this helper — a single
 * implementation, two consumers.
 */
export function writeBoxBodyWithoutRef(box: ErgoBox, w: ByteWriter, treeVersion: number): void {
  // value (unsigned VLQ u64 — NOT ZigZag)
  w.writeVlqBigInt(box.value)

  // The JVM writes serializeErgoTree(box.ergoTree): a parsed tree re-encoded from structure
  // (ErgoBoxCandidate.scala:142). ergoTreeBytes (R1, propositionBytes) stay as received.
  w.writeBytes(reencodeTreeBytes(box.ergoTreeBytes))

  // creation_height (VLQ). Reject > Int.MaxValue (2^31-1), mirroring the parse
  // bound. The JVM SERIALIZER writes via `putUInt` (accepts full u32; only the
  // READER `getUIntExact` throws on > 0x7fffffff), but a box can never arrive
  // from a JVM-faithful parse with a height > 2^31-1, and we keep the
  // parse/serialize bounds identical so round-trips stay stable
  // (`getUIntExact`, ErgoBoxCandidate.scala:195).
  if (
    !Number.isInteger(box.creationHeight) ||
    box.creationHeight < 0 ||
    box.creationHeight > 0x7fffffff
  ) {
    throw new SValueSerializeError(
      `SBox creation_height ${box.creationHeight} exceeds 2^31-1 (Int.MaxValue; JVM getUIntExact mirror)`,
      'sbox-creation-height-out-of-range'
    )
  }
  w.writeVlqU(box.creationHeight)

  // tokens (raw u8 count + per-token id + amount). The only egress bound is
  // the u8 wire ceiling: the JVM writes `putUByte(size)` which asserts
  // 0..255 (ErgoBoxCandidate.scala:144; scorex-util putUByte). The JVM
  // applies NO size window on egress — the 4096-byte candidate window is a
  // parse-only rule (see the parse-svalue.ts SBox arm).
  if (box.tokens.length > 255) {
    throw new SValueSerializeError(
      `SBox tokens length ${box.tokens.length} exceeds the u8 wire ceiling (255)`,
      'sbox-tokens-out-of-range'
    )
  }
  w.writeU8(box.tokens.length) // raw u8, NOT VLQ
  for (const token of box.tokens) {
    if (token.id.length !== 32) {
      throw new SValueSerializeError(
        `SBox token id length ${token.id.length} must be 32`,
        'token-id-length'
      )
    }
    w.writeBytes(token.id)
    w.writeVlqBigInt(token.amount) // VLQ u64 unsigned
  }

  // additional_registers (raw u8 count + per-register Const wire)
  //
  // Sigma-rust enforces that NonMandatoryRegisters are densely packed
  // (R4, R5, …, Rk with no gaps) — see register.rs:223 NonDenselyPacked.
  // A gapped register set would silently mis-assign registers on parse
  // (the parser re-indexes from R4 regardless of what the caller put in).
  const regKeys = Object.keys(box.registers)
    .map((k) => Number(k))
    .filter((k) => k >= 4 && k <= 9 && box.registers[k] !== undefined)
    .sort((a, b) => a - b)
  for (let i = 0; i < regKeys.length; i++) {
    if (regKeys[i] !== 4 + i) {
      throw new SValueSerializeError(
        `SBox registers must be densely packed from R4; found gap before R${4 + i}`,
        'sbox-registers-not-dense'
      )
    }
  }
  w.writeU8(regKeys.length) // raw u8, NOT VLQ
  for (const k of regKeys) serializeEvaluatedValue(box.registers[k]!, w, treeVersion)
}

/** Write the node held by a register or extension (ErgoBoxCandidate.scala:175). */
export function serializeEvaluatedValue(entry: EvaluatedValueEntry, w: ByteWriter, treeVersion: number): void {
  if (entry.expr !== undefined) {
    serializeExpr(entry.expr, w, treeVersion)
  } else if (entry.opaqueBytes !== undefined) {
    w.writeBytes(entry.opaqueBytes)
  } else {
    serializeSType(entry.tpe, w)
    serializeSValue(entry.tpe, entry.value, treeVersion, w)
  }
}

/**
 * Write the box reference that follows the body in the full `ErgoBox` format: the transaction id
 * (32 raw bytes), then the index (`ErgoBox.sigmaSerializer.serialize`, ErgoBox.scala:204-212).
 *
 * The index is a JVM Short: the parser reads `getUShort()` and stores `index.toShort`
 * (ErgoBox.scala:218, 224; `index: Short`, :56), so 0x8000-0xFFFF parse to a negative Short, and
 * the write, `putUShort(obj.index)` (:211), rejects a negative value (scorex-util 0.2.1
 * VLQWriter.scala:36-39). The write therefore takes [0, 0x7FFF], where the parse takes [0, 0xFFFF]:
 * a box whose index parsed from 0x8000-0xFFFF keeps its bytes as received (`boxBytesOf`) but
 * cannot be re-encoded. Shared by the SBox arm below and `serializeBoxBytes`.
 */
export function writeBoxRef(box: ErgoBox, w: ByteWriter): void {
  if (box.txId.length !== 32) {
    throw new SValueSerializeError(
      `SBox txId length ${box.txId.length} must be 32`,
      'txid-length'
    )
  }
  w.writeBytes(box.txId)
  if (!Number.isInteger(box.index) || box.index < 0 || box.index > 0x7fff) {
    throw new SValueSerializeError(
      `SBox index ${box.index} is outside [0, 0x7FFF], the JVM Short that putUShort writes`,
      'sbox-index-out-of-range'
    )
  }
  w.writeVlqU(box.index)
}

/**
 * Serialize `v` into `w` using `t` to drive the encoding. Throws
 * {@link SValueSerializeError} on any value/type mismatch or bounds
 * violation. Byte output is byte-identical to sigma-rust's
 * `DataSerializer::sigma_serialize` for every well-formed (t, v) pair.
 *
 * Implemented as a single exhaustive switch on `t.tag`. Each arm except
 * `SUnit` additionally narrows on `v.kind` and throws if the value variant
 * doesn't match the type. The JVM's zero-width `SUnit` arm returns without
 * reading the value (`CoreDataSerializer.scala:23` at sigma-state v6.0.7),
 * so a static Unit slot emits no bytes regardless of the runtime value.
 */
export function serializeSValue(t: SType, v: SValue, treeVersion: number, w: ByteWriter): void {
  switch (t.tag) {
    case 'SBoolean':
      assertKind(t, v, 'Boolean')
      w.writeBool(v.value)
      return

    case 'SByte': {
      assertKind(t, v, 'Byte')
      // Audit ERG-06: pre-fix this silently masked `v.value & 0xff` which
      // wrapped 256 → 0 and -129 → 127. Enforce signed i8 range.
      if (!Number.isInteger(v.value) || v.value < -128 || v.value > 127) {
        throw new SValueSerializeError(
          `SByte value ${v.value} out of signed i8 range [-128, 127]`,
          'numeric-out-of-range',
        )
      }
      w.writeU8(v.value & 0xff)
      return
    }

    case 'SShort': {
      assertKind(t, v, 'Short')
      // Audit ERG-06: pre-fix the i32 cast silently wrapped 65535 → -1.
      // Enforce signed i16 range.
      if (!Number.isInteger(v.value) || v.value < -32768 || v.value > 32767) {
        throw new SValueSerializeError(
          `SShort value ${v.value} out of signed i16 range [-32768, 32767]`,
          'numeric-out-of-range',
        )
      }
      // sigma-rust: `put_u32(encode_i32(v as i32) as u32)` —
      // sign-extend i16 → i32, ZigZag-encode in i32 space, truncate to u32,
      // then VLQ-encode as a u64 with the upper 32 bits zeroed.
      // JS bitwise ops are 32-bit signed; mask to u32 before writing.
      const i32 = v.value | 0 // already in i16 range; JS cast for explicitness
      const zz = ((i32 << 1) ^ (i32 >> 31)) >>> 0 // u32
      w.writeVlqBigInt(BigInt(zz))
      return
    }

    case 'SInt': {
      assertKind(t, v, 'Int')
      // Audit ERG-06: pre-fix `v.value | 0` silently wrapped 4294967296 → 0.
      // Enforce signed i32 range.
      if (
        !Number.isInteger(v.value) ||
        v.value < -0x80000000 ||
        v.value > 0x7fffffff
      ) {
        throw new SValueSerializeError(
          `SInt value ${v.value} out of signed i32 range`,
          'numeric-out-of-range',
        )
      }
      // sigma-rust: `put_u64(encode_i32(v))` — ZigZag-encode in i32 space and
      // emit the result as a u64. The `as u64` cast in Rust sign-extends the
      // i32-bit-pattern result above bit 31, so values like i32::MAX/MIN
      // produce 10-byte VLQ encodings. We replicate by zigzagging in i32
      // space and then sign-extending to a 64-bit BigInt before writing.
      const i32 = v.value | 0
      const zz32 = ((i32 << 1) ^ (i32 >> 31)) | 0 // i32 bit pattern (signed)
      // Sign-extend the i32 result to u64: if the top bit of the i32 is set
      // (i.e. zz32 < 0 as i32), prepend 0xFFFFFFFF to the upper 32 bits.
      const u64: bigint =
        zz32 < 0
          ? 0xffffffff00000000n | BigInt(zz32 >>> 0)
          : BigInt(zz32 >>> 0)
      w.writeVlqBigInt(u64)
      return
    }

    case 'SLong': {
      assertKind(t, v, 'Long')
      // Audit ERG-06: pre-fix writeVlqBigIntSigned silently wrapped values
      // outside signed i64 range. Enforce.
      const I64_MIN = -(1n << 63n)
      const I64_MAX = (1n << 63n) - 1n
      if (v.value < I64_MIN || v.value > I64_MAX) {
        throw new SValueSerializeError(
          `SLong value ${v.value} out of signed i64 range`,
          'numeric-out-of-range',
        )
      }
      w.writeVlqBigIntSigned(v.value)
      return
    }

    case 'SBigInt': {
      assertKind(t, v, 'BigInt')
      // VLQ length + raw big-endian two's-complement bytes (minimal).
      // sigma-rust caps at 32 bytes (BigInt256); we enforce the same.
      const bytes = encodeBigIntBE(v.value)
      if (bytes.length > 32) {
        throw new SValueSerializeError(
          `SBigInt requires ${bytes.length} bytes; exceeds 32-byte limit`,
          'bigint-too-large'
        )
      }
      w.writeVlqU(bytes.length)
      w.writeBytes(bytes)
      return
    }

    case 'SGroupElement': {
      assertKind(t, v, 'GroupElement')
      // 33 bytes, emitted verbatim. No per-site curve validation here: the
      // GE canonical-bytes invariant (facts/ergoscript-eval.md, F5 batch 4)
      // guarantees every SValue.GroupElement.value is already canonical SEC1
      // — validated + normalized at every ingress (see the invariant bullet
      // in facts/ergoscript-eval.md for the enforcement-site list: GE data
      // arm, SigmaBoolean leaves, deserializeTo[Header] hydration, and the
      // canonical-emitting eval arms). The 33-byte length check is
      // load-bearing because anything else would silently desynchronize the
      // wire cursor on read-back.
      if (v.value.length !== 33) {
        throw new SValueSerializeError(
          `SGroupElement requires exactly 33 bytes, got ${v.value.length}`,
          'group-element-length'
        )
      }
      w.writeBytes(v.value)
      return
    }

    case 'SUnit':
      // CoreDataSerializer.scala:23 at sigma-state v6.0.7: the SUnit arm
      // does not cast or otherwise inspect `v`; it emits no bytes.
      return

    case 'SColl': {
      // CoreDataSerializer.serialize (CoreDataSerializer.scala:53-55): zero-width
      // elements occupy no bytes in serialized form and cannot be deserialized.
      if (isZeroWidth(t.elem)) {
        throw new SValueSerializeError(
          `Collection with zero-width element type ${t.elem.tag} cannot be serialized`,
          'zero-width-collection'
        )
      }
      assertKind(t, v, 'Coll')
      checkSerializedCollLength(v.items.length)
      w.writeVlqU(v.items.length)

      // CoreDataSerializer.scala:61-62 writes the primitive byte array as raw bytes.
      if (t.elem.tag === 'SByte') {
        const items = castSerializedCollArray(v, 'byte')
        const raw = new Uint8Array(items.length)
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!
          if (item.kind !== 'Byte') {
            throw new SValueSerializeError(
              `SColl[SByte] expects Byte items, got ${item.kind} at index ${i}`,
              'coll-item-kind-mismatch'
            )
          }
          if (!Number.isInteger(item.value) || item.value < -128 || item.value > 127) {
            throw new SValueSerializeError(
              `SColl[SByte] item value ${item.value} at index ${i} out of signed i8 range [-128, 127]`,
              'numeric-out-of-range',
            )
          }
          raw[i] = item.value & 0xff
        }
        w.writeBytes(raw)
        return
      }

      // CoreDataSerializer.scala:59-60 writes the primitive Boolean array as packed bits.
      if (t.elem.tag === 'SBoolean') {
        const items = castSerializedCollArray(v, 'boolean')
        const byteLen = Math.ceil(items.length / 8)
        const raw = new Uint8Array(byteLen)
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!
          if (item.kind !== 'Boolean') {
            throw new SValueSerializeError(
              `SColl[SBoolean] expects Boolean items, got ${item.kind} at index ${i}`,
              'coll-item-kind-mismatch'
            )
          }
          if (item.value) {
            raw[i >> 3]! |= 1 << (i & 7)
          }
        }
        w.writeBytes(raw)
        return
      }

      // General case: each item is serialized by `t.elem`.
      for (const item of v.items) {
        serializeSValue(t.elem, item, treeVersion, w)
      }
      return
    }

    case 'SOption': {
      // Serialize-side mirror of the V3 DATA gate (CoreDataSerializer.scala:78-82).
      if (treeVersion < 3) {
        throw new SValueSerializeError(
          `SOption SValue requires tree-version >= 3; got treeVersion=${treeVersion}`,
          'soption-tree-version-too-low'
        )
      }
      assertKind(t, v, 'Option')
      w.writeOption(v.value, (w, inner) => serializeSValue(t.elem, inner, treeVersion, w))
      return
    }

    case 'STuple': {
      // `fromDslTuple` gives the items the writer emits
      // (`core/shared/src/main/scala/sigma/Evaluation.scala:91-96`): a pair
      // value's two items, a collection whose item type is the JVM's `SAny`
      // at every arity. Any other value is `sys.error` on that arm.
      const items = tupleItems(v)
      if (items === null) {
        throw new SValueSerializeError(
          `SType STuple expects a kind: 'Tuple' value or a kind: 'Coll' of SANY_JVM, got kind=${v.kind}`,
          'type-value-mismatch'
        )
      }
      // Length assertion at `CoreDataSerializer.scala:74`: a wrong length is
      // the AssertionError the JVM raises before any item is written.
      if (items.length !== t.items.length) {
        throw new SValueSerializeError(
          `STuple arity mismatch: type has ${t.items.length} items, value has ${items.length}`,
          'tuple-arity-mismatch'
        )
      }
      // Each item is emitted under the type's item type at that index
      // (`CoreDataSerializer.scala:75-80`).
      for (let i = 0; i < t.items.length; i++) {
        serializeSValue(t.items[i]!, items[i]!, treeVersion, w)
      }
      return
    }

    case 'SSigmaProp': {
      assertKind(t, v, 'SigmaProp')
      // Phase 2g-medium: structural SigmaBoolean walked by serializeSigmaBoolean.
      serializeSigmaBoolean(v.value, w)
      return
    }

    case 'SBox': {
      // SBox wire encoding (sigma-rust `chain/ergo_box.rs:201-223`).
      //
      // Write sequence:
      //   value           — VLQ u64 (BoxValue, unsigned)
      //   ergo_tree       — the tree re-encoded (ErgoBoxCandidate.scala:142; see
      //                     `writeBoxBodyWithoutRef`)
      //   creation_height — VLQ u32
      //   tokens_count    — raw u8 (NOT VLQ)
      //   per-token       — 32-byte id (raw) + VLQ u64 amount
      //   additional_regs — raw u8 count + per-register: SType bytes + SValue bytes
      //   transaction_id  — 32 raw bytes
      //   index           — VLQ, the JVM's putUShort of a Short: [0, 0x7FFF] (see `writeBoxRef`)
      //
      // The first 5 fields are shared with `serializeBoxBytesWithoutRef`
      // (used by ExtractBytesWithNoRef) via `writeBoxBodyWithoutRef`, and the last two with
      // `serializeBoxBytes` via `writeBoxRef`.
      assertKind(t, v, 'Box')
      const box = v.value
      writeBoxBodyWithoutRef(box, w, treeVersion)
      writeBoxRef(box, w)
      return
    }

    case 'SAvlTree': {
      // SAvlTree wire encoding (sigma-rust `mir/avl_tree_data.rs:72-78`).
      //
      // Write sequence:
      //   digest          — RAW bytes VERBATIM (no length prefix). The JVM
      //                     `DataSerializer` writes `AvlTreeData.digest` raw
      //                     via `putBytes` with no length requirement. Any
      //                     digest length is written as-is.
      //                     NOTE: the JVM parse side reads a FIXED 33 bytes
      //                     (ADDigest scorex_parse `read_exact(33)`), so an
      //                     AvlTree SValue with a non-33-byte digest serializes
      //                     fine here but DOES NOT round-trip through parse —
      //                     an intentional JVM asymmetry. Pin this asymmetry
      //                     via tests rather than guarding against it here.
      //                     (`'savltree-digest-length'` retired in F4 epilogue,
      //                     2026-06-07 — JVM CAvlTree.scala:31-34 no-require.)
      //   treeFlags       — single u8 (`put_u8`). Caller-supplied byte
      //                     written verbatim, including any high reserved
      //                     bits that the parser tolerated.
      //   keyLength       — VLQ u32 on the wire (`put_u32` → `put_u64(v as u64)`),
      //                     but bounds-checked to `[0, 2^31 - 1]` here (2026-09-28
      //                     controller ruling; was `[0, 2^32 - 1]`). The JVM holds
      //                     `keyLength` as an `Int` and writes it with `putUInt`
      //                     (`AvlTreeData.scala:77`), which rejects a negative
      //                     `Int` (`"… is out of unsigned int range"`, pinned by
      //                     `DeserializationResilience.scala:386-395`). A value
      //                     parsed from `[2^31, 2^32)` — the JVM's `getUInt().toInt`
      //                     wraps it negative (`AvlTreeData.scala:84`) — can
      //                     therefore be PARSED but not RE-ENCODED by the JVM, so
      //                     ergots rejects it here too. See `facts/ergoscript-wire.md`
      //                     Round-trip Carve-out 6.
      //   valueLengthOpt  — Option<Box<u32>> SigmaSerializable
      //                     (`serialization/serializable.rs:213-221`):
      //                       Some(v) → 0x01 + sigma_serialize(v as u32)
      //                       None    → 0x00
      //                     The serializer always writes the canonical
      //                     `0x01` tag for Some (the parser is permissive
      //                     and accepts any non-zero tag, but we emit the
      //                     canonical form so round-trips are stable). The
      //                     inner `u32` gets the SAME `[0, 2^31 - 1]` bound as
      //                     `keyLength`, for the same reason (`AvlTreeData.scala:78, 85`).
      assertKind(t, v, 'AvlTree')
      const a = v.value
      // digest.toArray (AvlTreeData.scala:75) runs before the keyLength write (:77); serializeFlags (:74) cannot fail.
      const digest = a.digest
      if (!Number.isInteger(a.treeFlags) || a.treeFlags < 0 || a.treeFlags > 0xff) {
        throw new SValueSerializeError(
          `SAvlTree treeFlags ${a.treeFlags} out of u8 range`,
          'savltree-tree-flags-out-of-range'
        )
      }
      if (!Number.isInteger(a.keyLength) || a.keyLength < 0 || a.keyLength > 0x7fffffff) {
        throw new SValueSerializeError(
          `SAvlTree keyLength ${a.keyLength} out of [0, 2^31) range`,
          'savltree-key-length-out-of-range'
        )
      }
      w.writeBytes(digest)
      w.writeU8(a.treeFlags)
      w.writeVlqU(a.keyLength)
      if (a.valueLengthOpt === null) {
        w.writeU8(0)
      } else {
        if (
          !Number.isInteger(a.valueLengthOpt) ||
          a.valueLengthOpt < 0 ||
          a.valueLengthOpt > 0x7fffffff
        ) {
          throw new SValueSerializeError(
            `SAvlTree valueLengthOpt ${a.valueLengthOpt} out of [0, 2^31) range`,
            'savltree-value-length-out-of-range'
          )
        }
        w.writeU8(1)
        w.writeVlqU(a.valueLengthOpt)
      }
      return
    }

    case 'SHeader': {
      // V3-gated: SHeader SValue literals require ErgoTree version >= 3.
      // Mirrors sigma-rust `ergotree-ir/src/serialization/data.rs:98`:
      //   `Literal::Header(h) if w.tree_version() >= ErgoTreeVersion::V3 =>
      //     h.scorex_serialize(w)?`
      // Falls through at V<3 to the NotSupported error.
      if (treeVersion < 3) {
        throw new SValueSerializeError(
          `SHeader SValue requires tree-version >= 3; got treeVersion=${treeVersion}`,
          'sheader-tree-version-too-low'
        )
      }
      assertKind(t, v, 'Header')
      const bytes = serializeHeader(v.value)
      w.writeBytes(bytes)
      return
    }

    // ---------------------------------------------------------------------
    // Deferred kinds: same set as parseSValue's deferred arms. No inline
    // `Const(_)` of these types appears in phase 2a corpora.
    // ---------------------------------------------------------------------
    case 'SString': {
      // Inverse of parseSValue SString. Mirrors sigma-rust data.rs + sigma-ser
      // vlq_encode.rs:78 — `put_u32` is VLQ-encoded, not fixed-width.
      if (v.kind !== 'String') {
        throw new SValueSerializeError(
          `serializeSValue SString: expected kind 'String', got '${v.kind}'`,
          'kind-mismatch'
        )
      }
      const bytes = new TextEncoder().encode(v.value)
      if (bytes.length > 0x7fffffff) {
        throw new SValueSerializeError(
          `serializeSValue SString: UTF-8 byte length ${bytes.length} exceeds signed i32 max`,
          'numeric-out-of-range',
        )
      }
      w.writeVlqU(bytes.length)
      w.writeBytes(bytes)
      return
    }

    case 'SPreHeader':
    case 'SContext':
    case 'SGlobal':
    case 'SAny':
    case 'SFunc':
    case 'STypeVar':
      throw new SValueSerializeError(
        `serializeSValue ${t.tag} is not implemented in phase 2a`,
        'not-implemented-phase-2a'
      )

    case 'SUnsignedBigInt': {
      // JVM CoreDataSerializer.scala:39: SUnsignedBigInt data serialization is gated on treeVersion >= 3.
      if (treeVersion < 3) {
        throw new SValueSerializeError(
          `SUnsignedBigInt requires treeVersion >= 3, got ${treeVersion}`,
          'unsigned-bigint-tree-version-too-low',
        )
      }
      assertKind(t, v, 'UnsignedBigInt')
      const bytes = encodeUnsignedBigIntBE(v.value)
      if (bytes.length > 32) {
        // Defensive: an out-of-range UBI is an internal invariant violation,
        // unreachable from a valid parse or a v6 method (the JVM serialize has
        // no cap, but a >32B UBI cannot arise legitimately). See spec §3.
        throw new SValueSerializeError(
          `SUnsignedBigInt requires ${bytes.length} bytes; exceeds 32-byte limit`,
          'unsigned-bigint-too-large',
        )
      }
      w.writeVlqU(bytes.length)
      w.writeBytes(bytes)
      return
    }

    default: {
      // Compile-time exhaustiveness: every variant must be matched above.
      const _exhaust: never = t
      throw new SValueSerializeError(
        `Unreachable SType variant: ${JSON.stringify(_exhaust)}`,
        'unreachable'
      )
    }
  }
}

/**
 * `Evaluation.fromDslTuple` (`core/shared/src/main/scala/sigma/Evaluation.scala:91-96`
 * at 6.0.7): the items a value at a tuple type gives the writer. A pair, a
 * runtime `Tuple2`, gives its two items; a collection whose `tItem` is the
 * JVM's `SAny` gives its items at every length. Anything else is refused by
 * `fromDslTuple`'s `case _` (`sys.error`), and the writer calls this helper
 * refusing with `'type-value-mismatch'`.
 *
 * ergots' `kind: 'Tuple'` holds exactly two items by the contract
 * `facts/ergoscript-eval.md`, section "Tuples and non-pair tuple values"; a
 * `kind: 'Tuple'` of any other arity is a value the writer refuses, as the
 * JVM's pair case refuses a non-pair.
 *
 * Returns `null` for a value the writer refuses.
 */
export function tupleItems(v: SValue): SValue[] | null {
  if (v.kind === 'Tuple' && v.items.length === 2) return v.items
  if (v.kind === 'Coll' && v.elem === SANY_JVM) return v.items
  return null
}

/**
 * Throw if `v.kind` doesn't match the expected variant for `t`. Centralizes
 * the type/value-mismatch error so each switch arm doesn't repeat the
 * narrowing dance.
 *
 * The runtime check is necessary because TS can't narrow `SValue` from
 * `SType.tag` alone — the two unions are correlated by convention, not by
 * the type system. A wrong producer would otherwise emit bytes that match
 * the wrong kind, which is a worse failure mode than throwing.
 */
function assertKind<K extends SValue['kind']>(
  t: SType,
  v: SValue,
  expected: K
): asserts v is Extract<SValue, { kind: K }> {
  if (v.kind !== expected) {
    throw new SValueSerializeError(
      `SType ${t.tag} expects SValue.kind=${expected}, got ${v.kind}`,
      'type-value-mismatch'
    )
  }
}

/**
 * Encode a non-negative bigint as minimal unsigned big-endian magnitude bytes.
 * Mirrors sigma.crypto.BigIntegers.asUnsignedByteArray (0 -> []; no sign pad).
 * Distinct from encodeBigIntBE (signed two's-complement). See P2a spec §3.
 */
export function encodeUnsignedBigIntBE(v: bigint): Uint8Array {
  if (v < 0n) {
    throw new SValueSerializeError(
      'SUnsignedBigInt value must be non-negative',
      'unsigned-bigint-negative',
    )
  }
  const bytes: number[] = []
  let n = v
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn))
    n >>= 8n
  }
  return new Uint8Array(bytes) // 0n -> [] (loop never runs)
}

/**
 * Encode a bigint as minimal big-endian two's-complement bytes. Matches
 * sigma-rust's `BigInt256::to_be_vec` output for the i32 / i64-representable
 * subset; phase 2a doesn't exercise larger values but the algorithm
 * supports the full BigInt256 range.
 *
 * Algorithm:
 *   - `v === 0n` → `[0x00]` (one byte; mirrors bnum's `to_radix_be(256)`).
 *   - `v > 0n` → emit minimal unsigned big-endian bytes; if the first
 *     byte has its high bit set (would be interpreted as negative on
 *     read-back), prepend `0x00`.
 *   - `v < 0n` → find the smallest k such that v fits in k bytes of
 *     two's complement (i.e. `v >= -(2^(8k-1))`). Compute
 *     `unsigned = v + 2^(8k)`, which is guaranteed to have its high bit
 *     set in k bytes. Emit unsigned in k bytes big-endian.
 */
export function encodeBigIntBE(v: bigint): Uint8Array {
  if (v === 0n) return new Uint8Array([0x00])

  if (v > 0n) {
    const bytes: number[] = []
    let n = v
    while (n > 0n) {
      bytes.unshift(Number(n & 0xffn))
      n >>= 8n
    }
    if ((bytes[0]! & 0x80) !== 0) {
      bytes.unshift(0x00)
    }
    return new Uint8Array(bytes)
  }

  // v < 0n. Find smallest k where v fits in k bytes of two's-complement.
  // The condition `v >= -(2^(8k-1))` is equivalent to `-v <= 2^(8k-1)`.
  let k = 1n
  let half = 1n << 7n // 2^(8k - 1) for k=1
  while (-v > half) {
    k++
    half <<= 8n
  }
  const modulus = 1n << (8n * k)
  let unsigned = v + modulus
  const kNum = Number(k)
  const bytes = new Uint8Array(kNum)
  for (let i = kNum - 1; i >= 0; i--) {
    bytes[i] = Number(unsigned & 0xffn)
    unsigned >>= 8n
  }
  return bytes
}
