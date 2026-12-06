/**
 * serializeCost — analytical DynamicCost walk for Global.serialize (106:3).
 *
 * Charges ctx.addCost() for each JVM SigmaByteWriter primitive write that
 * DataSerializer would perform when serializing (t, v). Does NOT include the
 * once-only StartWriter(10) — evalGlobalSerialize charges that separately.
 *
 * Mirrors the structure of serializeSValue (wire/serialize-svalue.ts) arm-for-arm.
 * The two functions MUST stay in sync: every write in serializeSValue corresponds
 * to a charge here, using the matching primitive cost.
 *
 * JVM source: SigmaByteWriter.scala (primitive costs) + DataSerializer (structure).
 * Spec: docs/specs/2026-06-04-ergoscript-v6-p5a-serialize-deserializeto-design.md
 * §"Primitive cost table" + §"Per-SType cost rules".
 *
 * JVM verifyCase anchors (LanguageSpecificationV6.scala:76-201):
 *   serialize[Byte](-128)   → method-portion = 11 → walk(SByte) = 1   ✓
 *   serialize[Coll[Byte]](1,2,3) → method-portion = 19 → walk = 9:
 *     putUShort(3)=3 + putBytes(3)(3+3)=6 → 9 ✓
 *
 * Complex types (SBox, SHeader, SAvlTree) live in Task 5; the `default` arm here
 * throws 'global-serialize-failed' so that Task 5 fills them cleanly.
 *
 * Data-type arms covered:
 *   SBoolean, SByte, SShort, SInt, SLong, SUnit,
 *   SBigInt, SUnsignedBigInt, SGroupElement,
 *   SColl (SByte NativeColl, SBoolean bit-packed, general),
 *   SOption, STuple, SString, SSigmaProp.
 */

import { EvalError } from './eval-context'
import type { EvalContext } from './eval-context'
import type { ErgoBox, Expr, SigmaBoolean, SType, SValue } from '../mir/types'
import { explicitTypeArgNames } from '../mir/method-signatures'
import { childrenOf } from './_substitute-deserialize'
import {
  castSerializedCollArray,
  checkSerializedCollLength,
  encodeBigIntBE,
  encodeUnsignedBigIntBE,
  SValueSerializeError,
  tupleItems,
} from '../wire/serialize-svalue'
import { isZeroWidth, parseSValue } from '../wire/parse-svalue'
import { reencodeTreeBytes } from '../wire/box-tree'
import { utf8Encode } from '../wire/_utf8'
import { parseSTypeWithFirstByte } from '../wire/parse-stype'
import { ByteReader } from '@ergots/scorex'
import type { Header } from '@ergots/scorex'

// OpCode dispatch boundary — mirrors parse-svalue.ts. A register Expr lead byte
// ≤ LAST_CONSTANT_CODE (112) is a Constant; > 112 is an opcode-dispatched Expr.
// Registers admit only Constant or Tuple (OP_TUPLE = 134), per register.rs.
const LAST_CONSTANT_CODE = 112
const OP_TUPLE = 134

// ── Primitive cost constants (JVM SigmaByteWriter.scala, agent-verified) ──────
//
//  put / putByte / putBoolean            = 1
//  putShort / putInt / putLong (signed)  = 3
//  putUShort / put_u16                   = 3   (Coll/BigInt/UBI length, Box.index)
//  putULong / put_u64                    = 3   (Box.value, token.amount, Header.timestamp)
//  putUInt(DataInfo) / put_u32           = 3   (no reachable Global.serialize site
//                                               uses the DataInfo overload)
//  putUByte                              = 1   (BOTH overloads delegate put(x.toByte)
//                                               via the scorex Writer trait → virtual
//                                               dispatch into SigmaByteWriter.put(Byte)
//                                               :45-48 = PutByteCost. The bare putUInt
//                                               :105-107 writes via the VLQ writer with
//                                               NO put() delegation — genuinely 0. F2 #5;
//                                               eni mirrors: add_put_byte_cost at every
//                                               put_u8 site.)
//  putBytes(n)                           = 3 + n  (PerItemCost(3,1,1))
//  putBits(nbits)                        = 3 + nbits
//  putOption (tag byte)                  = 1

const PUT_BYTE = 1     // put / putByte / putBoolean / putOption-tag
const PUT_NUM3 = 3     // putShort/Int/Long/UShort/ULong/UInt(DataInfo) — all 3

/**
 * Charge the DynamicCost of serializing (t, v), NOT including StartWriter(10).
 *
 * Throws EvalError 'global-serialize-failed' for complex types not yet
 * implemented (Task 5 will fill SBox, SHeader, SAvlTree).
 */
export function serializeCost(t: SType, v: SValue, ctx: EvalContext): void {
  switch (t.tag) {
    // ── Scalars ──────────────────────────────────────────────────────────────

    case 'SBoolean':
      // putBoolean = put = 1
      ctx.addCost(PUT_BYTE)
      return

    case 'SByte':
      // writeU8 = put = 1
      ctx.addCost(PUT_BYTE)
      return

    case 'SShort':
    case 'SInt':
    case 'SLong':
      // putShort / putInt / putLong = 3 each (ZigZag-VLQ)
      ctx.addCost(PUT_NUM3)
      return

    case 'SUnit':
      // 0 bytes written — no cost
      return

    // ── BigInt / UnsignedBigInt ───────────────────────────────────────────────
    //
    // Wire format: VLQ u16 (magnitude byte-length) + raw bytes.
    // JVM: putUShort(len)(3) + putBytes(len)(3 + len).
    // The byte count depends on the RUNTIME VALUE (not a fixed bound).

    case 'SBigInt': {
      const bv = v as Extract<SValue, { kind: 'BigInt' }>
      const len = encodeBigIntBE(bv.value).length
      // putUShort(len) = 3; putBytes(len) = 3 + len
      ctx.addCost(PUT_NUM3 + (3 + len))
      return
    }

    case 'SUnsignedBigInt': {
      const ubv = v as Extract<SValue, { kind: 'UnsignedBigInt' }>
      const len = encodeUnsignedBigIntBE(ubv.value).length
      // putUShort(len) = 3; putBytes(len) = 3 + len
      ctx.addCost(PUT_NUM3 + (3 + len))
      return
    }

    // ── GroupElement ─────────────────────────────────────────────────────────
    //
    // Wire: exactly 33 raw bytes (SEC1-compressed point).
    // JVM: putBytes(33) = 3 + 33 = 36.

    case 'SGroupElement':
      ctx.addCost(3 + 33)
      return

    // ── SColl ─────────────────────────────────────────────────────────────────
    //
    // Wire: VLQ u16 (length) + element payload.
    // JVM: putUShort(n)(3) + ...
    //   SColl[SByte]: NativeColl → putBytes(n) = 3 + n
    //   SColl[SBoolean]: bit-packed → putBits(n) = 3 + n
    //   SColl[T]: general → putUShort(n)(3) + Σ walk(elem, item)

    case 'SColl': {
      // CoreDataSerializer.serialize (CoreDataSerializer.scala:53-55) rejects zero-width
      // element collections BEFORE calling w.putUShort(coll.length).
      if (isZeroWidth(t.elem)) {
        throw new EvalError(
          `serialize: collection with zero-width element type ${t.elem.tag} cannot be serialized`,
          'global-serialize-failed',
        )
      }
      if (v.kind !== 'Coll') {
        throw new SValueSerializeError(
          `serialize: SColl expects kind 'Coll', got '${v.kind}'`,
          'type-value-mismatch',
        )
      }
      const coll = v
      const n = coll.items.length
      // SigmaByteWriter.scala:83-86 charges putUShort before writing the count.
      ctx.addCost(PUT_NUM3)
      checkSerializedCollLength(n)

      if (t.elem.tag === 'SByte' || t.elem.tag === 'SBoolean') {
        // CoreDataSerializer.scala:57-62 casts the array before putBytes or putBits.
        castSerializedCollArray(coll, t.elem.tag === 'SByte' ? 'byte' : 'boolean')
        ctx.addCost(3 + n)
        return
      }

      // General: each item recurses
      for (const item of coll.items) {
        serializeCost(t.elem, item, ctx)
      }
      return
    }

    // ── SOption ───────────────────────────────────────────────────────────────
    //
    // Wire: 1-byte tag (0x00 = None, 0x01 = Some) + Some? inner.
    // JVM: putOption-tag(1) + Some? walk(elem, inner).

    case 'SOption': {
      const opt = v as Extract<SValue, { kind: 'Option' }>
      // putOption tag = 1
      ctx.addCost(PUT_BYTE)
      if (opt.value !== null) {
        serializeCost(t.elem, opt.value, ctx)
      }
      return
    }

    // ── STuple ────────────────────────────────────────────────────────────────
    //
    // Wire: no length prefix — items written in order.
    // JVM: Σ walk(item) per item. The walker takes the same items the writer
    // does (`tupleItems`), so a pair value and a collection-of-`SAny` value of
    // the same items cost identically under their tuple type.

    case 'STuple': {
      const items = tupleItems(v)
      if (items === null) {
        throw new EvalError(
          `serialize: STuple cost walk expects a Tuple value or a Coll of SANY_JVM, got kind=${v.kind}`,
          'global-serialize-failed',
        )
      }
      // Length assertion mirrors the writer's (`CoreDataSerializer.scala:74`):
      // a mismatch fails here before any per-item charge is made, matching the
      // JVM's `assert` ordering (`CoreDataSerializer.scala:71-81`).
      if (items.length !== t.items.length) {
        throw new EvalError(
          `serialize: STuple arity mismatch: type has ${t.items.length} items, value has ${items.length}`,
          'global-serialize-failed',
        )
      }
      for (let i = 0; i < t.items.length; i++) {
        serializeCost(t.items[i]!, items[i]!, ctx)
      }
      return
    }

    // ── SString ───────────────────────────────────────────────────────────────
    //
    // Wire: VLQ length (UTF-8 byte count) + raw UTF-8 bytes.
    // JVM (CoreDataSerializer.scala:29-32): putUInt(utf8Len) + putBytes(utf8Len).
    // The length uses the NO-DataInfo `putUInt(x: Long)` overload
    // (SigmaByteWriter.scala:105-107 → CoreByteWriter), which adds NO cost — unlike
    // putUShort / putUInt(DataInfo), which charge PutUnsignedNumericCost (3). So ONLY
    // the putBytes(3 + utf8Len) is charged. (Contrast SBigInt above, whose length IS
    // a costed putUShort.) Unreachable on the eval path today, pinned faithful.

    case 'SString': {
      const sv = v as Extract<SValue, { kind: 'String' }>
      const utf8Len = utf8Encode(sv.value).length
      // putUInt(utf8Len) = 0 (no-DataInfo overload); putBytes(utf8Len) = 3 + utf8Len
      ctx.addCost(3 + utf8Len)
      return
    }

    // ── Complex types (Task 5): SAvlTree, SHeader, SBox ───────────────────────
    //
    // No standalone JVM verifyCase cost oracle for these; the costs below are
    // transcribed from the JVM serializers, mapped to SigmaByteWriter primitive
    // costs (file:line cited per arm). NOTE: the JVM serializers for these three
    // types use the *no-DataInfo* putUInt(x: Long) overload, which SigmaByteWriter
    // does NOT charge (cost 0): putUInt(x:Long) (105-107) → super.putUInt via the
    // VLQ writer with NO put() delegation — genuinely 0. F2 #5 (conformance run)
    // revealed that putUByte is NOT its analogue: both overloads funnel
    // CoreByteWriter:37-49 → the scorex Writer trait put(x.toByte) → virtual
    // dispatch back into SigmaByteWriter.put(Byte):45-48 = PutByteCost 1. P5a
    // stopped the dispatch trace at CoreByteWriter; the F2 conformance vectors
    // (Box/AvlTree/Header red rows) caught it — every red row = its putUByte-site
    // count. putUByte = 1 at every site.

    case 'SAvlTree': {
      // AvlTreeData.serializer.serialize (core/.../data/AvlTreeData.scala:73-79):
      //   putBytes(digest n)             = 3 + n  (putBytes = PerItemCost(3,1,1);
      //                                            n = actual digest length — NOT
      //                                            fixed 33; JVM CAvlTree.scala:31-34
      //                                            accepts any length, F4 epilogue
      //                                            2026-06-07 bless)
      //   putUByte(flags)                = 1   (F2 #5; AvlTreeData.scala:76)
      //   putUInt(keyLength)     [no-arg] = 0   (putUInt(x:Long):105-107 — VLQ writer,
      //                                          NO put() delegation — genuinely 0)
      //   putOption(valueLengthOpt) tag   = 1
      //     if Some: putUInt(valueLength) [no-arg] = 0   (same overload)
      // walk = (3 + n) + 1 + 0 + 1 + 0 = 5 + n   (n = digest.length).
      const digestLen = (v as Extract<SValue, { kind: 'AvlTree' }>).value.digest.length
      ctx.addCost(3 + digestLen) // putBytes(digest, n)
      ctx.addCost(PUT_BYTE) // putUByte(flags) = 1 (AvlTreeData.scala:76; F2 #5)
      ctx.addCost(PUT_BYTE) // putOption tag
      return
    }

    case 'SHeader': {
      // ErgoHeader.sigmaSerializer.serialize (data/.../org/ergoplatform/
      // ErgoHeader.scala:157-165). V3-gated; header.version drives solution V1/V2.
      addHeaderCost((v as Extract<SValue, { kind: 'Header' }>).value, ctx)
      return
    }

    case 'SBox': {
      // ErgoBox.sigmaSerializer.serialize (data/.../org/ergoplatform/
      // ErgoBox.scala:204-212) → ErgoBoxCandidate.serializeBodyWithIndexedDigests
      // (ErgoBoxCandidate.scala:138-181).
      addBoxCost((v as Extract<SValue, { kind: 'Box' }>).value, ctx)
      return
    }

    // ── SSigmaProp ────────────────────────────────────────────────────────────
    //
    // Wire: CoreDataSerializer.scala:45-47 → SigmaBoolean.serializer.serialize.
    // Cost walk in addSigmaBooleanCost (SigmaBoolean.scala:40-68).
    // F3 root cause #6 — the missing arm made serialize(sigmaProp) throw
    // 'global-serialize-failed' despite a fine byte path in serializeSValue.

    case 'SSigmaProp': {
      addSigmaBooleanCost((v as Extract<SValue, { kind: 'SigmaProp' }>).value, ctx)
      return
    }

    // ── Non-data types ────────────────────────────────────────────────────────
    //
    // SAny, SFunc, SPreHeader, SContext, SGlobal, STypeVar,
    // STypeApply, STupleKind, etc. — serializeSValue throws for these, so
    // the cost walk should never be reached. Throw here defensively.
    default: {
      const _tag: string = (t as { tag: string }).tag
      throw new EvalError(
        `serialize: unsupported type ${_tag} in serializeCost`,
        'global-serialize-failed',
      )
    }
  }
}

// ── Complex-type helpers (Task 5) ─────────────────────────────────────────────

/**
 * Cost of serializing the SType bytes via TypeSerializer, as accrued by
 * SigmaByteWriter. Used for box-register serialization, where each register is a
 * Constant written as putType(tpe) + DataSerializer.serialize(value)
 * (ConstantSerializer.scala:13-16, with NO constant store — methods.scala:1979
 * starts the cost writer with constantExtractionStore=None, so the Constant path
 * in ValueSerializer.serialize hits `case None` and writes NO opcode byte).
 *
 * Structurally mirrors core/.../serialization/TypeSerializer.scala::serialize.
 * Every type-code byte is written via `w.put(code)` → SigmaByteWriter.put(x:Byte)
 * (SigmaByteWriter.scala:45-48) = PutByteCost (1). Note:
 *   - `putUByte(len)` for >4-arity tuples (TypeSerializer.scala:248) / STypeVar
 *     name length (:125) / SFunc lengths (:113,118) uses the no-DataInfo putUByte
 *     overload — which still costs 1 (F2 #5: both overloads delegate via
 *     CoreByteWriter → Writer trait put(x.toByte) → virtual put(Byte):45-48).
 *   - STypeVar name bytes via `putBytes(name)` = PutChunkCost (3 + n).
 * Note: eni skips FOUR put_u8 length sites (>4-tuple len types.rs:456; SFunc tDom
 * len :467; SFunc tpeParams len :475; STypeVar name len types/stype_param.rs:81) AND the
 * STypeVar name-bytes chunk cost (types/stype_param.rs:81-82, no add_put_chunk_cost) — a
 * known eni divergence (JVM canonical; flagged for SANTA routing). These costs are
 * JVM-faithful.
 *
 * Embeddable primitives (Boolean/Byte/Short/Int/Long/BigInt/GroupElement/
 * SigmaProp/UnsignedBigInt) compact Coll[prim], Option[prim], and pairs into a
 * single type-code byte — this walk reproduces that compaction so the byte count
 * (and therefore the cost) matches TypeSerializer exactly.
 *
 * Reachability: >4-tuple is reachable via registers (5-item tuples exist on-chain).
 * STypeVar/SFunc are UNREACHABLE through putTypeCost — the DataSerializer has no
 * STypeVar/SFunc form, so the register's value parse fails before the type walk
 * runs; kept for structural parity with TypeSerializer. The SFunc arm models only
 * the JVM V3 serialize path (pre-V3 SFunc serialize is a MatchError; Global.serialize
 * implies V3+).
 */
function putTypeCost(t: SType): number {
  // Embeddable primitives + all simple non-composite type codes: 1 byte each.
  if (isEmbeddablePrimitive(t)) return PUT_BYTE
  switch (t.tag) {
    case 'SAny':
    case 'SUnit':
    case 'SBox':
    case 'SAvlTree':
    case 'SContext':
    case 'SString':
    case 'SHeader':
    case 'SPreHeader':
    case 'SGlobal':
      return PUT_BYTE

    case 'SColl': {
      // Coll[prim] → 1 byte; Coll[Coll[prim]] → 1 byte; else CollTypeCode + elem.
      if (isEmbeddablePrimitive(t.elem)) return PUT_BYTE
      if (t.elem.tag === 'SColl' && isEmbeddablePrimitive(t.elem.elem)) return PUT_BYTE
      return PUT_BYTE + putTypeCost(t.elem) // CollTypeCode byte + serialize(elem)
    }

    case 'SOption': {
      if (isEmbeddablePrimitive(t.elem)) return PUT_BYTE
      if (t.elem.tag === 'SColl' && isEmbeddablePrimitive(t.elem.elem)) return PUT_BYTE
      return PUT_BYTE + putTypeCost(t.elem) // OptionTypeCode byte + serialize(elem)
    }

    case 'STuple': {
      const items = t.items
      if (items.length === 2) {
        const [t1, t2] = [items[0]!, items[1]!]
        const p1 = isEmbeddablePrimitive(t1)
        const p2 = isEmbeddablePrimitive(t2)
        if (p1) {
          // symmetric pair of identical primitives → 1 byte;
          // else Pair1+code byte + serialize(t2).
          if (p2 && sameEmbeddable(t1, t2)) return PUT_BYTE
          return PUT_BYTE + putTypeCost(t2)
        }
        if (p2) return PUT_BYTE + putTypeCost(t1) // Pair2 code byte + serialize(t1)
        // both non-primitive: Pair1 byte + serialize(t1) + serialize(t2)
        return PUT_BYTE + putTypeCost(t1) + putTypeCost(t2)
      }
      if (items.length === 3 || items.length === 4) {
        // Triple/Quadruple type code byte + serialize each item.
        let c = PUT_BYTE
        for (const it of items) c += putTypeCost(it)
        return c
      }
      // 5..255: TupleTypeCode byte (1) + putUByte(len) = 1 each
      // (TypeSerializer.scala:247-248; F2 #5) + serialize each.
      let c = PUT_BYTE + PUT_BYTE // TupleTypeCode + putUByte(len)
      for (const it of items) c += putTypeCost(it)
      return c
    }

    case 'STypeVar': {
      // put(code)=1 + putUByte(len)=1 (TypeSerializer.scala:125; F2 #5) + putBytes(name)=3+n.
      const n = utf8Encode(t.name).length
      return PUT_BYTE + PUT_BYTE + (3 + n)
    }

    case 'SFunc': {
      // put(FuncTypeCode)=1 + putUByte(tDom.len)=1 (TypeSerializer.scala:113; F2 #5)
      //   + Σ serialize(tDom) + serialize(tRange)
      //   + putUByte(tpeParams.len)=1 (TypeSerializer.scala:118; F2 #5)
      //   + Σ serialize(tpeParam.ident).
      // Each tpeParam.ident is an STypeVar: put(code)=1 + putUByte(len)=1 (F2 #5)
      //   + putBytes(name)=3+n (TypeSerializer.scala:123-126).
      let c = PUT_BYTE + PUT_BYTE // FuncTypeCode + putUByte(tDom.len)
      for (const arg of t.args) c += putTypeCost(arg)
      c += putTypeCost(t.result)
      c += PUT_BYTE // putUByte(tpeParams.len)
      for (const tp of t.tpeParams) {
        const n = utf8Encode(tp.name).length
        c += PUT_BYTE + PUT_BYTE + (3 + n) // code + putUByte(len) + putBytes(name)
      }
      return c
    }

    default: {
      const _tag: string = (t as { tag: string }).tag
      throw new EvalError(
        `serialize: putTypeCost unsupported type ${_tag}`,
        'global-serialize-failed',
      )
    }
  }
}

/** True for the embeddable primitive types (single-byte type code, compactable). */
function isEmbeddablePrimitive(t: SType): boolean {
  switch (t.tag) {
    case 'SBoolean':
    case 'SByte':
    case 'SShort':
    case 'SInt':
    case 'SLong':
    case 'SBigInt':
    case 'SUnsignedBigInt':
    case 'SGroupElement':
    case 'SSigmaProp':
      return true
    default:
      return false
  }
}

/** True if two embeddable-primitive types are the same code (for symmetric pairs). */
function sameEmbeddable(a: SType, b: SType): boolean {
  return a.tag === b.tag
}

/**
 * Cost of serializing an ErgoBox via ErgoBox.sigmaSerializer, as accrued by
 * SigmaByteWriter. Source: ErgoBox.scala:204-212 + ErgoBoxCandidate.scala:138-181.
 *
 *   putULong(value)              = 3
 *   putBytes(ergoTree)           = 3 + treeLen   (the JVM writes putBytes(
 *                                                 serializeErgoTree(box.ergoTree)),
 *                                                 ErgoBoxCandidate.scala:142: treeLen is
 *                                                 the re-encoded tree's length,
 *                                                 reencodeTreeBytes, which differs from
 *                                                 ergoTreeBytes' when the tree declares a
 *                                                 wrong size or carries a non-canonical
 *                                                 encoding)
 *   putUInt(creationHeight) [no-arg] = 0   (putUInt(x:Long):105-107 — genuinely 0)
 *   putUByte(nTokens)            = 1   (F2 #5; ErgoBoxCandidate.scala:144)
 *   per token: putBytes(id 32)=35 + putULong(amount)=3   → 38
 *   putUByte(nRegs)              = 1   (F2 #5; ErgoBoxCandidate.scala:166)
 *   per register: w.putValue(reg) — ValueSerializer.serialize:
 *     · plain Constant (no opaqueBytes): putType(tpe) + serializeCost(tpe, value)
 *       — ConstantSerializer with no store, NO opcode (ConstantSerializer.scala:13-16).
 *     · Tuple Expr (opaqueBytes set, lead byte OP_TUPLE): the non-Constant `case _`
 *       path = put(opcode) + Tuple serializer; cost-walked from the raw register
 *       bytes by addRegisterExprCost (faithful per-item-form costing).
 *   putBytes(txId 32)            = 35
 *   putUShort(index)             = 3
 */
function addBoxCost(box: ErgoBox, ctx: EvalContext): void {
  ctx.addCost(PUT_NUM3) // putULong(value)
  ctx.addCost(3 + reencodeTreeBytes(box.ergoTreeBytes).length) // putBytes(serializeErgoTree(tree))
  // putUInt(creationHeight) = 0 (no-DataInfo putUInt(x:Long) overload — genuinely 0)
  ctx.addCost(PUT_BYTE) // putUByte(nTokens) = 1 (ErgoBoxCandidate.scala:144; F2 #5)
  for (const _token of box.tokens) {
    ctx.addCost(3 + 32) // putBytes(id, 32)
    ctx.addCost(PUT_NUM3) // putULong(amount)
  }
  ctx.addCost(PUT_BYTE) // putUByte(nRegs) = 1 (ErgoBoxCandidate.scala:166; F2 #5)
  // Registers are densely packed R4.. (serializeSValue enforces this); the JVM
  // iterates the dense range in order. Cost is order-independent, so summing
  // over present registers R4..R9 in index order matches.
  for (let regId = 4; regId <= 9; regId++) {
    const entry = box.registers[regId]
    if (entry === undefined) continue
    if (entry.expr !== undefined) {
      addExprCost(entry.expr, ctx, ctx.treeVersion ?? 0)
      continue
    }
    if (entry.opaqueBytes !== undefined) {
      addRegisterExprCost(new ByteReader(entry.opaqueBytes), ctx)
      continue
    }
    ctx.addCost(putTypeCost(entry.tpe)) // putType(regTpe)
    serializeCost(entry.tpe, entry.value, ctx) // DataSerializer.serialize(regData)
  }
  ctx.addCost(3 + 32) // putBytes(txId, 32)
  ctx.addCost(PUT_NUM3) // putUShort(index)
}

/**
 * Cost of serializing ONE box-register Expr blob (its raw `opaqueBytes` wire),
 * as accrued by SigmaByteWriter when the JVM does `w.putValue(reg)`. Faithful
 * cost-counterpart of `parseRegisterExpr` (parse-svalue.ts): it reads
 * the same wire form (lead byte, then Const data OR Tuple items) but charges the
 * matching SigmaByteWriter primitive costs instead of building values.
 *
 * JVM mapping (ValueSerializer.serialize, ValueSerializer.scala:359-391):
 *   - lead ≤ LAST_CONSTANT_CODE → Constant: hits `case c: Constant` with NO
 *     constant store (methods.scala starts the serialize writer with
 *     constantExtractionStore=None), so `case None` → constantSerializer.serialize
 *     = putType(tpe) + DataSerializer.serialize(value) — NO opcode byte
 *     (ConstantSerializer.scala:13-16). Cost = putTypeCost(tpe) + serializeCost(tpe,value).
 *   - lead == OP_TUPLE (134) → Tuple Expr: hits `case _` → w.put(opCode) then
 *     TupleSerializer.serialize (TupleSerializer.scala:18-25):
 *       w.put(TupleCode)                = PutByteCost = 1  (SigmaByteWriter.scala:45-48,241)
 *       w.putUByte(count, numItemsInfo) = 1  (F2 #5: DataInfo overload,
 *                                             SigmaByteWriter.scala:56-59 → super →
 *                                             CoreByteWriter.scala:37-39 → trait put(x.toByte)
 *                                             → virtual SigmaByteWriter.put(Byte):45-48
 *                                             = PutByteCost 1; same chain as plain overload)
 *       per item w.putValue(item)       = recurse (a Const item = putType + DataSerializer;
 *                                          a nested Tuple item = put(opcode) + …).
 *
 * This re-parse is COST-ONLY: the box's depth budget was already enforced when
 * the box was first parsed, so the fresh ByteReader here is a plain reader (we do
 * NOT re-enter the depth counter, avoiding any double-count).
 */
function addRegisterExprCost(r: ByteReader, ctx: EvalContext): void {
  const lead = r.readU8()
  if (lead <= LAST_CONSTANT_CODE) {
    // Constant Expr: lead byte IS the SType lead byte. Recover (tpe, value) from
    // the wire to charge the data-form cost (putType + DataSerializer).
    // The re-read is at tree version 3, whose type table holds every type the
    // register's own read took, at whatever version that read ran (the table of
    // versions 0-2 is a subset of 3's). The version-gated DATA kinds (SHeader,
    // SOption) cannot ENTER a register: rule 1019 CheckV6Type rejects an
    // Option/Header/UBI-typed register value once it is read
    // (ErgoBoxCandidate.scala:231-232), which ergots mirrors in
    // parseAdditionalRegisters ('register-v6-type'). Only a hand-built box could
    // carry one; its SValueParseError is then wrapped by global-serialize.ts as
    // EvalError('global-serialize-failed').
    const tpe = parseSTypeWithFirstByte(lead, r, 3)
    const value = parseSValue(tpe, 3, r, new Map())
    ctx.addCost(putTypeCost(tpe)) // putType(tpe)
    serializeCost(tpe, value, ctx) // DataSerializer.serialize(value)
    return
  }
  if (lead === OP_TUPLE) {
    // Tuple Expr: w.put(opCode) = 1; putUByte(count, numItemsInfo) = 1 (F2 #5);
    // Σ items (recurse).
    ctx.addCost(PUT_BYTE) // w.put(TupleCode)
    ctx.addCost(PUT_BYTE) // putUByte(count, numItemsInfo) = 1 — DataInfo overload,
    // same Writer-trait delegation chain (SigmaByteWriter.scala:56-59 →
    // CoreByteWriter:37-39 → trait put → virtual put(Byte)):45-48 = PutByteCost. F2 #5.
    const itemsCount = r.readU8() // consumes the count byte (already costed above)
    for (let i = 0; i < itemsCount; i++) {
      addRegisterExprCost(r, ctx)
    }
    return
  }
  // parse-svalue only ever captures opaqueBytes for OP_TUPLE-lead registers (and
  // Constants never get opaqueBytes), so this is unreachable in practice; guard
  // defensively to keep the cost walk total.
  throw new EvalError(
    `serialize: box register Expr lead 0x${lead.toString(16).padStart(2, '0')} ` +
      `is neither Constant nor Tuple; cost not derivable`,
    'global-serialize-failed',
  )
}

/** Charge each write under SigmaByteWriter, including stripped Upcast nodes. */
function addExprCost(expr: Expr, ctx: EvalContext, treeVersion: number): void {
  if (expr.tag === 'Const') {
    ctx.addCost(putTypeCost(expr.tpe))
    serializeCost(expr.tpe, expr.value, ctx)
    return
  }
  if (expr.tag === 'Upcast' && treeVersion < 3 && expr.input.tag === 'Const') {
    addExprCost(expr.input, ctx, treeVersion)
    return
  }
  ctx.addCost(PUT_BYTE)
  switch (expr.tag) {
    case 'Tuple':
    case 'SelectField':
    case 'ByIndex':
      ctx.addCost(PUT_BYTE)
      break
    // These serializers pass DataInfo to putUInt, which charges 3.
    case 'ConstPlaceholder':
    case 'Apply':
    case 'BlockValue':
    case 'SigmaAnd':
    case 'SigmaOr':
      ctx.addCost(PUT_NUM3)
      break
    case 'FuncValue':
      ctx.addCost(PUT_NUM3)
      for (const arg of expr.args) ctx.addCost(PUT_NUM3 + putTypeCost(arg.tpe))
      break
    case 'ValDef':
      if (expr.tpeArgs !== undefined && expr.tpeArgs.length > 0) {
        ctx.addCost(PUT_BYTE)
        for (const arg of expr.tpeArgs) ctx.addCost(putTypeCost({ tag: 'STypeVar', name: arg.name }))
      }
      break
    case 'MethodCall':
    case 'PropertyCall':
      ctx.addCost(2 * PUT_BYTE)
      if (expr.tag === 'MethodCall' && expr.args.length !== 0) ctx.addCost(PUT_NUM3)
      for (const name of explicitTypeArgNames(expr.typeId, expr.methodId)) {
        const type = expr.explicitTypeArgs[name]
        if (type !== undefined) ctx.addCost(putTypeCost(type))
      }
      break
    case 'BinOp':
      // Relation2Serializer.scala:21-37 writes a byte marker and two bits.
      if ((expr.op.kind === 'Relation' || expr.op.kind === 'Logical') &&
          expr.left.tag === 'Const' && expr.left.value.kind === 'Boolean' &&
          expr.right.tag === 'Const' && expr.right.value.kind === 'Boolean') {
        ctx.addCost(PUT_BYTE + 3 + 2)
        return
      }
      break
    case 'Collection':
      ctx.addCost(PUT_NUM3)
      if (expr.kind === 'BoolConstants' ||
          (expr.elemTpe.tag === 'SBoolean' && expr.items.every(item => item.tag === 'Const'))) {
        ctx.addCost(3 + expr.items.length)
        return
      }
      ctx.addCost(putTypeCost(expr.elemTpe))
      break
    case 'Upcast':
    case 'Downcast':
      ctx.addCost(putTypeCost(expr.tpe))
      break
    case 'DeserializeContext':
    case 'TaggedVariable':
      ctx.addCost(PUT_BYTE + putTypeCost(expr.tpe))
      break
    case 'DeserializeRegister':
      ctx.addCost(2 * PUT_BYTE + putTypeCost(expr.tpe))
      break
    case 'GetVar':
      ctx.addCost(PUT_BYTE + putTypeCost(expr.varTpe))
      break
    case 'ExtractRegisterAs':
      ctx.addCost(PUT_BYTE + putTypeCost(expr.elemTpe))
      break
  }
  for (const child of childrenOf(expr)) addExprCost(child, ctx, treeVersion)
}

/**
 * Cost of serializing a Header via ErgoHeader.sigmaSerializer, as accrued by
 * SigmaByteWriter. Source: ErgoHeader.scala:157-165 + HeaderWithoutPow.scala:47-65
 * + ErgoHeader.scala (V1 sigmaSerializerV1:61-80 / V2 sigmaSerializerV2:82-94).
 *
 * HeaderWithoutPowSerializer.serialize:
 *   put(version)                 = 1
 *   putBytes(parentId 32)        = 35
 *   putBytes(ADProofsRoot 32)    = 35
 *   putBytes(transactionsRoot 32)= 35
 *   putBytes(stateRoot 33)       = 36
 *   putULong(timestamp)          = 3
 *   putBytes(extensionRoot 32)   = 35
 *   DifficultySerializer.serialize(nBits): putBytes(4) = 7
 *   putUInt(height) [no-arg]     = 0   (putUInt(x:Long):105-107 — genuinely 0)
 *   putBytes(votes 3)            = 6
 *   if version > 1 (InitialVersion): putUByte(unparsedLen)=1 (F2 #5;
 *     HeaderWithoutPow.scala:62) + putBytes(unparsed)=3+u
 * Then ErgoHeader.sigmaSerializer branches on version:
 *   version == 1 → V1 solution: GE(pk)=36 + GE(w)=36 + putBytes(nonce 8)=11
 *                  + putUByte(dLen)=1 (F2 #5; ErgoHeader.scala:68) + putBytes(d)=3+dLen
 *   version != 1 → V2 solution: GE(pk)=36 + putBytes(nonce 8)=11
 */
function addHeaderCost(h: Header, ctx: EvalContext): void {
  ctx.addCost(PUT_BYTE) // put(version)
  ctx.addCost(3 + 32) // parentId
  ctx.addCost(3 + 32) // ADProofsRoot
  ctx.addCost(3 + 32) // transactionsRoot
  ctx.addCost(3 + 33) // stateRoot (33 bytes)
  ctx.addCost(PUT_NUM3) // putULong(timestamp)
  ctx.addCost(3 + 32) // extensionRoot
  ctx.addCost(3 + 4) // DifficultySerializer putBytes(nBits, 4)
  // putUInt(height) = 0 (no-DataInfo overload)
  ctx.addCost(3 + 3) // putBytes(votes, 3)
  // HeaderWithoutPow.scala:61 gates the unparsed-length byte on the signed byte: a version byte above the JVM's
  // `InitialVersion` (1) as a `Byte` (-128..127). `(h.version << 24) >> 24` is `h.version.toByte`.
  const headerVersionSigned = (h.version << 24) >> 24
  if (headerVersionSigned > 1) {
    ctx.addCost(PUT_BYTE) // putUByte(unparsedLen) = 1 (HeaderWithoutPow.scala:62; F2 #5)
    ctx.addCost(3 + h.unparsedBytes.length) // putBytes(unparsed)
  }
  // Solution. GroupElementSerializer.serialize is always putBytes(33) = 36.
  if (headerVersionSigned === 1) {
    // V1: pk + w (both GE 33) + nonce(8) + putUByte(dLen)=1 (F2 #5; ErgoHeader.scala:68) + putBytes(d).
    // NOTE (adversarial-only, but REACHABLE): a V1 block-version Header does not
    // arrive via Context.headers on a V3+ chain, BUT a V1 Header value IS
    // constructible as a hand-crafted SHeader constant in a V3+ tree (parse-svalue
    // accepts an SHeader literal with no version>=2 constraint), so this branch is
    // reachable via serialize / deserializeTo[Header] (and SHeader byte-roundtrip).
    // The dBytes length here uses the JVM's BigIntegers.asUnsignedByteArray
    // (0n -> [], cost 3+0=3), so the COST computed here is JVM-faithful. HOWEVER
    // @ergots/scorex's byte serializer for a V1 d=0 emits a [0x00] byte (sigma-rust
    // to_bytes_be convention), which DIVERGES from the JVM's [] — a pre-existing
    // sigma-rust-vs-JVM BYTE-shape fork in scorex, independent of this cost. Tracked
    // as a P5a residual (validation-model decision: which reference wins for the
    // shared scorex autolykos-V1 d-encoding); the cost here is correct regardless.
    ctx.addCost(3 + 33) // pk
    ctx.addCost(3 + 33) // w (powOnetimePk)
    ctx.addCost(3 + 8) // nonce
    ctx.addCost(PUT_BYTE) // putUByte(dBytes.length) = 1 (ErgoHeader.scala:68; F2 #5)
    const dLen = unsignedMagnitudeLen(h.autolykosSolution.powDistance)
    ctx.addCost(3 + dLen) // putBytes(dBytes)
  } else {
    // V2: pk(GE 33) + nonce(8).
    ctx.addCost(3 + 33) // pk
    ctx.addCost(3 + 8) // nonce
  }
}

/**
 * Byte length of `BigIntegers.asUnsignedByteArray(d)` for the V1 solution's
 * distance `d`. JVM emits the minimal unsigned big-endian magnitude (0 → []).
 * Reuses the same minimal-magnitude convention as encodeUnsignedBigIntBE.
 */
function unsignedMagnitudeLen(d: bigint | null): number {
  if (d === null || d <= 0n) return 0
  let n = d
  let len = 0
  while (n > 0n) {
    len++
    n >>= 8n
  }
  return len
}

/**
 * Cost of serializing a SigmaBoolean tree, as accrued by SigmaByteWriter
 * through SigmaBoolean.serializer.serialize (SigmaBoolean.scala:40-68):
 *
 *   w.put(opCode)                       = 1 per node      (:41, PutByteCost)
 *   ProveDlog    → GroupElementSerializer putBytes(33) = 36   (:43)
 *   ProveDHTuple → 4 × 36 = 144                               (:44)
 *   TrivialProp  → opcode only                                (:45)
 *   CAND/COR     → putUShort(nChildren) = 3 + recurse         (:46-59)
 *   CTHRESHOLD   → putUShort(k) + putUShort(nChildren) = 6
 *                  + recurse                                  (:60-67)
 *
 * putUShort charges PutUnsignedNumericCost(3) (SigmaByteWriter.scala:83-86,
 * :248) — source-verified at F3 plan time; NOT the putUByte(1) class (the
 * F2 root-cause table's putUShort claim stands).
 *
 * Anchor: blessed Global.serialize_SigmaProp (dlog) = 126 vs the green
 * serialize_GroupElement twin 125 — Δ = +1 = exactly the opcode byte.
 */
function addSigmaBooleanCost(sb: SigmaBoolean, ctx: EvalContext): void {
  ctx.addCost(PUT_BYTE) // opcode byte (SigmaBoolean.scala:41)
  switch (sb.tag) {
    case 'TrivialProp':
      return // opcode only (:45)
    case 'ProveDlog':
      ctx.addCost(3 + 33) // GroupElementSerializer putBytes(33) (:43)
      return
    case 'ProveDhTuple':
      ctx.addCost(4 * (3 + 33)) // g, h, u, v (:44)
      return
    case 'Cand':
    case 'Cor':
      ctx.addCost(PUT_NUM3) // putUShort(nChildren) (:48/:55)
      for (const c of sb.items) addSigmaBooleanCost(c, ctx)
      return
    case 'Cthreshold':
      ctx.addCost(PUT_NUM3 + PUT_NUM3) // putUShort(k) + putUShort(nChildren) (:61-63)
      for (const c of sb.items) addSigmaBooleanCost(c, ctx)
      return
    default: {
      const _exhaust: never = sb
      throw new Error(`addSigmaBooleanCost: unreachable ${JSON.stringify(_exhaust)}`)
    }
  }
}
