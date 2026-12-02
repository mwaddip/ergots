/**
 * v6 P5a Task 5 — SGlobal.serialize (106:3) cost walk for COMPLEX types:
 * SAvlTree, SHeader, SBox.
 *
 * These three types have NO standalone JVM verifyCase cost oracle. Their costs
 * rest entirely on faithful transcription of the JVM serializers, mapped to the
 * SigmaByteWriter primitive costs. Each expected total below is DERIVED from the
 * JVM source read during TDD (file:line cited per arm in serialize-cost.ts) —
 * NOT from the design spec's complex-type breakdown, which contained slips:
 * the spec costed several `putUInt(...)` calls at 3, but the JVM serializers for
 * AvlTree/Box/Header use the *no-DataInfo* `putUInt(x: Long)` overload, which
 * SigmaByteWriter does NOT charge (cost 0) — the same SString-class slip the
 * P5a process already caught once. A later F2 conformance run (root cause #5)
 * caught that the *no-DataInfo* `putUByte` overload is NOT free: both overloads
 * delegate via CoreByteWriter → the scorex Writer trait → virtual dispatch back
 * into SigmaByteWriter.put(Byte):45-48 = PutByteCost 1. The no-DataInfo
 * `putUInt(x: Long)` (105-107) writes via the VLQ writer with NO put() delegation
 * and is genuinely 0. Only putUInt-only stays uncosted; every putUByte = 1.
 *
 * Cost decomposition (established framework): total = 4 (dispatcher) + 5 (Global
 * obj) + 5 (Const arg) + handler, where handler = 10 (StartWriter) + walk(T, v).
 *
 * JVM source verified for each arm:
 *   SAvlTree → core/.../data/AvlTreeData.scala:73-79 (serializer.serialize)
 *   SBox     → data/.../org/ergoplatform/ErgoBox.scala:204-212 (sigmaSerializer)
 *              + ErgoBoxCandidate.scala:138-181 (serializeBodyWithIndexedDigests)
 *   SHeader  → data/.../org/ergoplatform/ErgoHeader.scala:157-165
 *              + HeaderWithoutPow.scala:47-65 + ErgoHeader.scala V2:82-94
 *   Register putValue → ConstantSerializer.scala:13-16 (putType + DataSerializer)
 *                        with NO constant store (methods.scala:1979 startWriter(None,…))
 *   Primitive costs → SigmaByteWriter.scala:45-185 / 235-262.
 */

import { describe, expect, it } from 'vitest'
import { evalMethodCall } from '../../src/eval/method-call'
import { Env } from '../../src/eval/env'
import { makeContext, EvalError } from '../../src/eval/eval-context'
import { serializeSValue } from '../../src/wire/serialize-svalue'
import { parseSValue } from '../../src/wire/parse-svalue'
import { parseTree } from '../../src/wire/ergo-tree'
import { seedBoxTree } from '../../src/wire/box-tree'
import { ByteWriter, ByteReader, deriveHeaderId } from '@ergots/scorex'
import type { MethodCall, SType, SValue, ErgoBox } from '../../src/mir/types'
import type { Header } from '@ergots/scorex'
import { tupleColl } from '../../src/coll'

/** Construct a Global.serialize MethodCall expr over a Const arg. */
function serExpr(tpe: SType, value: SValue): MethodCall {
  return {
    tag: 'MethodCall',
    obj: { tag: 'Global' },
    typeId: 106,
    methodId: 3,
    args: [{ tag: 'Const', tpe, value }],
    explicitTypeArgs: {},
  }
}

/** Framework overhead added on top of the handler. */
const FRAMEWORK = 4 + 5 + 5 // dispatcher + Global obj + Const arg
const START_WRITER = 10

/** Evaluate serialize and return [resultBytes, jitCost]. */
function evalSer(tpe: SType, value: SValue): { bytes: Uint8Array; cost: number } {
  const ctx = makeContext({ treeVersion: 3 })
  const r = evalMethodCall(serExpr(tpe, value), Env.empty(), ctx)
  if (r.kind !== 'Coll' || r.elem.tag !== 'SByte') {
    throw new Error(`expected Coll[Byte] result, got ${r.kind}`)
  }
  const bytes = new Uint8Array(r.items.map((it) => (it as { value: number }).value & 0xff))
  return { bytes, cost: ctx.jitCost }
}

/** Independently serialize (T, v) via the wire serializer, for a byte cross-check. */
function wireBytes(tpe: SType, value: SValue): Uint8Array {
  const w = new ByteWriter()
  serializeSValue(tpe, value, 3, w)
  return w.toBytes()
}

describe('Global.serialize — complex types (v6 P5a Task 5)', () => {
  // ── SAvlTree ───────────────────────────────────────────────────────────────
  //
  // AvlTreeData.serializer (AvlTreeData.scala:73-79):
  //   putBytes(digest 33)      = 3 + 33 = 36
  //   putUByte(flags)          = 1   (F2 #5: both no-DataInfo putUByte overloads
  //                                   delegate CoreByteWriter:37-49 → Writer trait
  //                                   put(x.toByte) → virtual SigmaByteWriter.put(Byte)
  //                                   :45-48 = PutByteCost; AvlTreeData.scala:76)
  //   putUInt(keyLength)       = 0   (no-DataInfo putUInt(x:Long) :105-107 → VLQ
  //                                   writer, NO put() delegation — genuinely 0)
  //   putOption(valueLengthOpt) tag = 1
  //     if Some: putUInt(valueLength) = 0 (same no-DataInfo overload)
  //   walk(None) = 36 + 1 + 0 + 1 + 0 = 38
  //   walk(Some) = 36 + 1 + 0 + 1 + 0 = 38   (the value byte itself is uncosted)
  //   handler = 10 + 38 = 48 ; total = 14 + 48 = 62.
  it('serialize[AvlTree] (valueLengthOpt None) → cost 62', () => {
    const tree: SValue = {
      kind: 'AvlTree',
      value: { digest: new Uint8Array(33), treeFlags: 0, keyLength: 32, valueLengthOpt: null },
    }
    const { bytes, cost } = evalSer({ tag: 'SAvlTree' }, tree)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 38)
    expect(cost).toBe(62)
    expect(bytes).toEqual(wireBytes({ tag: 'SAvlTree' }, tree))
  })

  it('serialize[AvlTree] (valueLengthOpt Some) → cost 62 (same; keyLength/valueLength uncosted)', () => {
    const tree: SValue = {
      kind: 'AvlTree',
      value: { digest: new Uint8Array(33), treeFlags: 5, keyLength: 32, valueLengthOpt: 8 },
    }
    const { bytes, cost } = evalSer({ tag: 'SAvlTree' }, tree)
    expect(cost).toBe(62)
    expect(bytes).toEqual(wireBytes({ tag: 'SAvlTree' }, tree))
  })

  // ── SBox ─────────────────────────────────────────────────────────────────────
  //
  // ErgoBox.sigmaSerializer.serialize (ErgoBox.scala:204-212):
  //   ErgoBoxCandidate.serializeBodyWithIndexedDigests (ErgoBoxCandidate.scala:138-181):
  //     putULong(value)        = 3
  //     putBytes(ergoTree)     = 3 + treeLen
  //     putUInt(creationHeight)= 0   (no-DataInfo putUInt(x:Long) — genuinely 0)
  //     putUByte(nTokens)      = 1   (F2 #5: same virtual-dispatch chain;
  //                                   ErgoBoxCandidate.scala:144)
  //     per token: putBytes(id 32) = 35 ; putULong(amount) = 3   → 38 each
  //     putUByte(nRegs)        = 1   (F2 #5; ErgoBoxCandidate.scala:166)
  //     per register: putValue(v) = ConstantSerializer (no store):
  //       putType(regTpe)   = #type-code bytes × 1
  //       DataSerializer.serialize(regData) = serializeCost(regTpe, regData)
  //   then (ErgoBox.scala:210-211):
  //     putBytes(txId 32)      = 35
  //     putUShort(index)       = 3
  //
  // Minimal box: ergoTreeBytes = [0x00,0xa3] (len 2, header v0 no-size, Height body), no tokens, no regs.
  //   walk = 3 + (3+2) + 0 + 1 + 0 + 1 + 35 + 3 = 48 ; total = 14 + 10 + 48 = 72.
  // The serializer writes the box's tree re-encoded, serializeErgoTree(box.ergoTree)
  // (ErgoBoxCandidate.scala:142), and a JVM box carries its ErgoTree object. [0x00,0xa3] is no
  // box tree (rule 1001 rejects an unsized Int root), so makeBox seeds its lenient parse, as an
  // embedder holding a tree does (seedBoxTree; SANTA builds SELF that way): it re-encodes to the
  // same 2 bytes.
  function makeBox(overrides: Partial<ErgoBox> = {}): ErgoBox {
    const box: ErgoBox = {
      value: 1000000n,
      ergoTreeBytes: new Uint8Array([0x00, 0xa3]),
      registers: {},
      tokens: [],
      creationHeight: 0,
      txId: new Uint8Array(32),
      index: 0,
      ...overrides,
    }
    seedBoxTree(box.ergoTreeBytes, parseTree(box.ergoTreeBytes))
    return box
  }

  // A box that is PARSED back needs a tree the box rules accept: box ingest applies rule
  // 1001 (ErgoBoxCandidate.scala:194, checkType = true), which rejects an unsized tree whose
  // root types as Int, like [0x00,0xa3] above. The parsing tests use sigmaProp(true) instead:
  // len 3, so putBytes(ergoTree) costs 3 + 3, one more than the len-2 tree.
  const SIGMA_PROP_TREE = new Uint8Array([0x00, 0x08, 0xd3])

  it('serialize[Box] (no tokens, no registers) → cost 72', () => {
    const box: SValue = { kind: 'Box', value: makeBox() }
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 48)
    expect(cost).toBe(72)
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box))
  })

  it('serialize[Box] whose tree cannot be re-encoded → EvalError global-serialize-failed', () => {
    // A parsed box whose tree is Apply(FuncValue([(2^31, SInt)], SigmaProp(true)), [Int 1]): the id
    // reads as toInt -2^31 and the tree parses, but putUInt rejects it when the box is serialized
    // (FuncValueSerializer.scala:23; facts/ergoscript-wire.md Round-trip Carve-out 5). The JVM's
    // serialize fails there (methods.scala:1982); the cost walk meets it first here.
    const tree = [0x00, 0xda, 0xd9, 0x01, 0x80, 0x80, 0x80, 0x80, 0x08, 0x04, 0x08, 0xd3, 0x01, 0x04, 0x02]
    const wire = new Uint8Array([0xc0, 0x84, 0x3d, ...tree, 0x00, 0x00, 0x00, ...new Uint8Array(32), 0x00])
    const box = parseSValue({ tag: 'SBox' }, 3, new ByteReader(wire), new Map())
    let err: unknown
    try { evalSer({ tag: 'SBox' }, box) } catch (e) { err = e }
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('global-serialize-failed')
  })

  it('serialize[Box]: a cost-limit EvalError inside the walk passes through unwrapped', () => {
    // At most 14 + 10 = 24 is charged before the walk; its first writes (putULong 3, putBytes of
    // the tree 3 + 2) cross the limit of 25 inside serializeCost.
    const ctx = makeContext({ treeVersion: 3, jitCostLimit: 25 })
    let err: unknown
    try {
      evalMethodCall(serExpr({ tag: 'SBox' }, { kind: 'Box', value: makeBox() }), Env.empty(), ctx)
    } catch (e) { err = e }
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('cost-limit-exceeded')
  })

  it('serialize[Box] with one Int register (R4) → cost 72 + putType(SInt=1) + walk(SInt=3)', () => {
    // SInt type-byte = single code byte (0x04) → putType cost 1.
    // SInt data walk = putInt = 3.
    // register adds 1 + 3 = 4 to the no-register walk (48) → 52 ; total = 14 + 10 + 52 = 76.
    const box: SValue = {
      kind: 'Box',
      value: makeBox({
        registers: { 4: { tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 7 } } },
      }),
    }
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 52)
    expect(cost).toBe(76)
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box))
  })

  it('serialize[Box] with a Coll[Byte] register (R4) → putType(Coll[Byte]=1) + walk', () => {
    // Coll[SByte] type-byte = compact single code byte (12+2=14) → putType cost 1.
    // Coll[SByte] data walk = putUShort(len)=3 + putBytes(n)=(3+n). n=3 → 3 + 6 = 9.
    // register adds 1 + 9 = 10 → walk 48 + 10 = 58 ; total = 14 + 10 + 58 = 82.
    const reg: SValue = {
      kind: 'Coll',
      elem: { tag: 'SByte' },
      items: [
        { kind: 'Byte', value: 1 },
        { kind: 'Byte', value: 2 },
        { kind: 'Byte', value: 3 },
      ],
    }
    const box: SValue = {
      kind: 'Box',
      value: makeBox({
        registers: { 4: { tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: reg } },
      }),
    }
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 58)
    expect(cost).toBe(82)
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box))
  })

  it('serialize[Box] with one token → cost 72 + 38 (id putBytes 35 + amount putULong 3)', () => {
    const box: SValue = {
      kind: 'Box',
      value: makeBox({ tokens: [{ id: new Uint8Array(32), amount: 100n }] }),
    }
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box)
    // walk 48 + 38 = 86 ; total = 14 + 10 + 86 = 110.
    expect(cost).toBe(FRAMEWORK + START_WRITER + 86)
    expect(cost).toBe(110)
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box))
  })

  // ── Tuple-register arity boundary: 4-tuple (Quadruple) vs 5-tuple (TupleTypeCode+len) ──
  //
  // TypeSerializer.serialize writes Quadruple code (1 byte) for 4-item tuples with NO
  // length byte; for 5+ items it writes TupleTypeCode (1 byte) + putUByte(len) = 1.
  // Both overloads of putUByte delegate CoreByteWriter → Writer trait put(x.toByte) →
  // virtual SigmaByteWriter.put(Byte):45-48 = PutByteCost 1 (F2 #5).
  //
  // 4-tuple (R4 = (SByte,SByte,SByte,SByte)):
  //   putType: Quadruple code (1) + 4 × SByte code (4×1) = 5
  //   data: STuple walk = 4 × putByte = 4
  //   register: 5 + 4 = 9
  //   box walk: 48 + 9 = 57 ; total = 14 + 10 + 57 = 81.
  //
  // 5-tuple (R4 = (SByte,SByte,SByte,SByte,SByte)):
  //   putType: TupleTypeCode (1) + putUByte(len=5) (1) + 5 × SByte code (5×1) = 7
  //   data: STuple walk = 5 × putByte = 5
  //   register: 7 + 5 = 12
  //   box walk: 48 + 12 = 60 ; total = 14 + 10 + 60 = 84.

  it('serialize[Box] with 4-tuple SByte register (R4) → cost 81 (Quadruple code, no length byte)', () => {
    const reg4: SValue = tupleColl([
      { kind: 'Byte', value: 1 },
      { kind: 'Byte', value: 2 },
      { kind: 'Byte', value: 3 },
      { kind: 'Byte', value: 4 },
    ])
    const tpe4: SType = {
      tag: 'STuple',
      items: [{ tag: 'SByte' }, { tag: 'SByte' }, { tag: 'SByte' }, { tag: 'SByte' }],
    }
    const box4: SValue = {
      kind: 'Box',
      value: makeBox({ registers: { 4: { tpe: tpe4, value: reg4 } } }),
    }
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box4)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 57)
    expect(cost).toBe(81)
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box4))
  })

  it('serialize[Box] with 5-tuple SByte register (R4) → cost 84 (TupleTypeCode + putUByte(len) live)', () => {
    // The >4-arity length byte (putUByte(len)) is the live consensus surface this test
    // pins. TypeSerializer.scala:247-248 writes TupleTypeCode + putUByte(len); F2 #5
    // confirmed putUByte = 1.
    const reg5: SValue = tupleColl([
      { kind: 'Byte', value: 1 },
      { kind: 'Byte', value: 2 },
      { kind: 'Byte', value: 3 },
      { kind: 'Byte', value: 4 },
      { kind: 'Byte', value: 5 },
    ])
    const tpe5: SType = {
      tag: 'STuple',
      items: [
        { tag: 'SByte' },
        { tag: 'SByte' },
        { tag: 'SByte' },
        { tag: 'SByte' },
        { tag: 'SByte' },
      ],
    }
    const box5: SValue = {
      kind: 'Box',
      value: makeBox({ registers: { 4: { tpe: tpe5, value: reg5 } } }),
    }
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box5)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 60)
    expect(cost).toBe(84)
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box5))
  })

  // ── SBox with a Tuple-Expr register (opaqueBytes) — h=855,650 R8 shape ────────
  //
  // Mainnet context boxes (INPUTS(i)/SELF/…) can carry a register that is a Tuple
  // Expr on the wire (lead byte OP_TUPLE = 0x86 = 134), not a plain Constant. The
  // parser preserves the raw register Expr bytes in `entry.opaqueBytes` (and the
  // byte serializer writes them verbatim). A V3+ `Global.serialize(box)` of such a
  // box MUST cost the JVM `w.putValue(reg)` of that Tuple Expr — NOT throw.
  //
  // JVM cost of a register Tuple Expr `(SByte 102, SByte 99)` — ValueSerializer
  // .serialize hits the `case _` non-Constant path (ValueSerializer.scala:369-389):
  //   w.put(TupleCode)               = PutByteCost = 1   (SigmaByteWriter.scala:45-48,241;
  //                                                       TupleCode=134, OpCodes.scala:59)
  //   TupleSerializer.serialize (TupleSerializer.scala:18-25):
  //     w.putUByte(count=2, numItemsInfo) = 1  (F2 #5: DataInfo overload
  //                                             SigmaByteWriter.scala:56-59 → super →
  //                                             CoreByteWriter.scala:37-39 → trait
  //                                             put(x.toByte) → virtual put(Byte):45-48
  //                                             = PutByteCost 1; same chain as plain overload)
  //     per item w.putValue(item) → Constant/None path (ValueSerializer.scala:366-367
  //       → ConstantSerializer.scala:13-16 = putType + DataSerializer, NO opcode):
  //         putType(SByte) = 1  +  DataSerializer.serialize(byte) put = 1   → 2
  //   register cost = 1 + 1 + 2 + 2 = 6.
  //
  // Box walk = minimal-box 48 + register 6 = 54 ; total = 14 + 10 + 54 = 78.
  const SBYTE_TYPE_CODE = 2 // parse-stype.ts:57-58 / serialize-stype.ts:51-52
  const OP_TUPLE = 134 // parse-svalue.ts:77 — LAST_CONSTANT_CODE(112) + 22
  // Raw wire bytes of the register Tuple Expr `(SByte 102, SByte 99)`:
  //   [OP_TUPLE, count=2, SByte, 102, SByte, 99]
  const tupleRegOpaque = new Uint8Array([
    OP_TUPLE,
    2,
    SBYTE_TYPE_CODE,
    102,
    SBYTE_TYPE_CODE,
    99,
  ])
  // Matching parsed view (STuple of two SByte; what parseRegisterExpr yields).
  const tupleRegTpe: SType = { tag: 'STuple', items: [{ tag: 'SByte' }, { tag: 'SByte' }] }
  const tupleRegValue: SValue = {
    kind: 'Tuple',
    items: [
      { kind: 'Byte', value: 102 },
      { kind: 'Byte', value: 99 },
    ],
  }

  it('serialize[Box] with a Tuple-Expr register (R4 = (SByte 102, SByte 99)) → cost 78 (no throw)', () => {
    const box: SValue = {
      kind: 'Box',
      value: makeBox({
        registers: {
          4: { tpe: tupleRegTpe, value: tupleRegValue, opaqueBytes: tupleRegOpaque },
        },
      }),
    }
    // The defect was a THROW here; assert it no longer throws and costs faithfully.
    const { bytes, cost } = evalSer({ tag: 'SBox' }, box)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 54)
    expect(cost).toBe(78)
    // Cost path and byte path must agree on the register: the bytes are exactly the
    // verbatim opaqueBytes the serializer writes (cross-check vs serializeSValue).
    expect(bytes).toEqual(wireBytes({ tag: 'SBox' }, box))
  })

  it('serialize[Box] Tuple-Expr register — mainnet capture path (parseSValue) costs identically', () => {
    // Strongest cross-check: build the box the way mainnet does — serialize a box
    // carrying the Tuple-Expr register, then parseSValue(SBox) it back so the parser
    // CAPTURES opaqueBytes from the wire itself. The re-serialized cost must match.
    const seed: SValue = {
      kind: 'Box',
      value: makeBox({
        ergoTreeBytes: SIGMA_PROP_TREE,
        registers: {
          4: { tpe: tupleRegTpe, value: tupleRegValue, opaqueBytes: tupleRegOpaque },
        },
      }),
    }
    const w = new ByteWriter()
    serializeSValue({ tag: 'SBox' }, seed, 3, w)
    const parsed = parseSValue({ tag: 'SBox' }, 3, new ByteReader(w.toBytes()), new Map())
    if (parsed.kind !== 'Box') throw new Error('expected Box')
    // The parser must have captured the Tuple-Expr register as opaqueBytes.
    expect(parsed.value.registers[4]?.opaqueBytes).toEqual(tupleRegOpaque)
    const reparsedBox: SValue = { kind: 'Box', value: parsed.value }
    const { cost } = evalSer({ tag: 'SBox' }, reparsedBox)
    // The seed's own cost, and the 78 above plus one for the len-3 tree.
    expect(cost).toBe(evalSer({ tag: 'SBox' }, seed).cost)
    expect(cost).toBe(79)
  })

  // ── SHeader ──────────────────────────────────────────────────────────────────
  //
  // ErgoHeader.sigmaSerializer.serialize (ErgoHeader.scala:157-165):
  //   HeaderWithoutPowSerializer.serialize (HeaderWithoutPow.scala:47-65):
  //     put(version)             = 1
  //     putBytes(parentId 32)    = 35
  //     putBytes(ADProofsRoot 32)= 35
  //     putBytes(transactionsRoot 32) = 35
  //     putBytes(stateRoot 33)   = 36
  //     putULong(timestamp)      = 3
  //     putBytes(extensionRoot 32) = 35
  //     DifficultySerializer: putBytes(nBits 4) = 7
  //     putUInt(height)          = 0   (no-DataInfo putUInt(x:Long) — genuinely 0)
  //     putBytes(votes 3)        = 6
  //     if version > 1: putUByte(unparsedLen)=1 (F2 #5; HeaderWithoutPow.scala:62)
  //                     + putBytes(unparsed u)=(3+u)
  //   then V2 solution (version != 1, ErgoHeader.scala sigmaSerializerV2:82-94):
  //     GroupElementSerializer.serialize(pk 33) = 36
  //     putBytes(nonce 8)        = 11
  //
  //   walk(v>=2, u=0) = 1+35+35+35+36+3+35+7+0+6 + (1 + 3) + 36 + 11 = 244
  //   handler = 10 + 244 = 254 ; total = 14 + 254 = 268.
  function makeHeader(version: number, unparsed: Uint8Array = new Uint8Array(0)): Header {
    return {
      version,
      id: new Uint8Array(32),
      parentId: new Uint8Array(32),
      adProofsRoot: new Uint8Array(32),
      stateRoot: new Uint8Array(33),
      transactionRoot: new Uint8Array(32),
      timestamp: 0n,
      nBits: 0,
      height: 0,
      extensionRoot: new Uint8Array(32),
      autolykosSolution: {
        minerPk: new Uint8Array(33),
        powOnetimePk: null,
        nonce: new Uint8Array(8),
        powDistance: null,
      },
      votes: new Uint8Array(3),
      unparsedBytes: unparsed,
    }
  }

  it('serialize[Header] (version 2, no unparsed, V2 solution) → cost 268', () => {
    const hv: SValue = { kind: 'Header', value: makeHeader(2) }
    const { bytes, cost } = evalSer({ tag: 'SHeader' }, hv)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 244)
    expect(cost).toBe(268)
    expect(bytes).toEqual(wireBytes({ tag: 'SHeader' }, hv))
  })

  it('serialize[Header] (version 3) → cost 268 (same shape; V2 solution)', () => {
    const hv: SValue = { kind: 'Header', value: makeHeader(3) }
    const { cost } = evalSer({ tag: 'SHeader' }, hv)
    expect(cost).toBe(268)
  })

  it('serialize[Header] (version 2, 4 unparsed bytes) → cost 268 + 4 (putBytes adds n)', () => {
    const hv: SValue = { kind: 'Header', value: makeHeader(2, new Uint8Array([1, 2, 3, 4])) }
    const { bytes, cost } = evalSer({ tag: 'SHeader' }, hv)
    // walk 244 + 4 = 248 ; total = 14 + 10 + 248 = 272.
    expect(cost).toBe(FRAMEWORK + START_WRITER + 248)
    expect(cost).toBe(272)
    expect(bytes).toEqual(wireBytes({ tag: 'SHeader' }, hv))
  })

  // HeaderWithoutPowSerializer.serialize (HeaderWithoutPow.scala:61) gates the unparsed-length byte on the
  // SIGNED Byte: version 0x80 as a Byte is -128, which is NOT > 1, so the block is skipped. common = 1 + 35
  // + 35 + 35 + 36 + 3 + 35 + 7 + 0 + 6 = 193. V2 solution (version != 1): 36 + 11 = 47. walk = 240 ; total
  // = 14 + 10 + 240 = 264 (JVM's figure, 4 JitCost below what reading the version byte as unsigned gives).
  it('serialize[Header] (version byte 0x80, signed -128) → cost 264: the unparsed block is skipped', () => {
    const hv: SValue = { kind: 'Header', value: makeHeader(0x80) }
    const { cost } = evalSer({ tag: 'SHeader' }, hv)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 240)
    expect(cost).toBe(264)
  })

  // ── V1 header: dLen +1 branch reachability pin ────────────────────────────────
  //
  // A V1 header uses the V1 solution path (ErgoHeader.scala:61-80):
  //   putBytes(pk 33) = 36
  //   putBytes(w=powOnetimePk 33) = 36
  //   putBytes(nonce 8) = 11
  //   putUByte(dLen) = 1  (F2 #5; ErgoHeader.scala:68 — dLen branch IS live here)
  //   putBytes(d, dLen) = 3 + dLen
  //
  // No unparsed branch for v1 (the `if version > 1` guard in HeaderWithoutPow.scala:62
  // is false). common = 1+35+35+35+36+3+35+7+0+6 = 193.
  // powDistance = 255n → dLen = 1 (one unsigned magnitude byte, sidesteps d=0 residual).
  // V1 solution = 36 + 36 + 11 + 1 + (3+1) = 88.
  // walk = 193 + 88 = 281 ; total = 14 + 10 + 281 = 305.

  it('serialize[Header] (version 1, powDistance=255n) → cost 305 (V1 solution + dLen branch live)', () => {
    const v1Header: Header = {
      version: 1,
      id: new Uint8Array(32),
      parentId: new Uint8Array(32),
      adProofsRoot: new Uint8Array(32),
      stateRoot: new Uint8Array(33),
      transactionRoot: new Uint8Array(32),
      timestamp: 0n,
      nBits: 0,
      height: 0,
      extensionRoot: new Uint8Array(32),
      autolykosSolution: {
        minerPk: new Uint8Array(33),
        powOnetimePk: new Uint8Array(33),
        nonce: new Uint8Array(8),
        powDistance: 255n,
      },
      votes: new Uint8Array(3),
      unparsedBytes: new Uint8Array(0),
    }
    const hv: SValue = { kind: 'Header', value: v1Header }
    const { bytes, cost } = evalSer({ tag: 'SHeader' }, hv)
    expect(cost).toBe(FRAMEWORK + START_WRITER + 281)
    expect(cost).toBe(305)
    expect(bytes).toEqual(wireBytes({ tag: 'SHeader' }, hv))
  })

  // ── Eval-level round-trip (deserializeTo[T](serialize[T](x)) == x) ────────────
  // Strongest cross-check: both codec halves + cost paths agree, and the bytes
  // are a valid wire form parseSValue accepts back. (The full per-type round-trip
  // matrix lives in Task 6; these three pin the complex types here.)
  function roundTrip(T: SType, value: SValue): SValue {
    const bytes = evalSer(T, value).bytes
    const ctx = makeContext({ treeVersion: 3 })
    return evalMethodCall(
      {
        tag: 'MethodCall',
        obj: { tag: 'Global' },
        typeId: 106,
        methodId: 4,
        args: [
          {
            tag: 'Const',
            tpe: { tag: 'SColl', elem: { tag: 'SByte' } },
            value: {
              kind: 'Coll',
              elem: { tag: 'SByte' },
              items: Array.from(bytes, (b) => ({ kind: 'Byte', value: b }) as SValue),
            },
          },
        ],
        explicitTypeArgs: { T },
      },
      Env.empty(),
      ctx,
    )
  }

  it('round-trip[AvlTree] (None)', () => {
    const tree: SValue = {
      kind: 'AvlTree',
      value: { digest: new Uint8Array(33), treeFlags: 5, keyLength: 32, valueLengthOpt: null },
    }
    expect(roundTrip({ tag: 'SAvlTree' }, tree)).toEqual(tree)
  })

  it('round-trip[Box] (one Int register)', () => {
    const inner = makeBox({
      ergoTreeBytes: SIGMA_PROP_TREE,
      registers: { 4: { tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 7 } } },
    })
    const box: SValue = { kind: 'Box', value: inner }
    // The box parse RETAINS the consumed bytes (ErgoBox.retainedBytes — the
    // JVM ErgoBox._bytes analog, F5 batch 4 E); evalSer is deterministic so
    // re-serializing yields the exact bytes deserializeTo consumed.
    expect(roundTrip({ tag: 'SBox' }, box)).toEqual({
      kind: 'Box',
      value: { ...inner, retainedBytes: evalSer({ tag: 'SBox' }, box).bytes },
    })
  })

  it('round-trip[Header] (version 2)', () => {
    // Header.id is a DERIVED field (blake2b256 of the serialized bytes), not on
    // the wire — parseSValue re-derives it. Construct the input with the correct
    // derived id so the round-trip equality holds on the full value.
    const header = makeHeader(2)
    header.id = deriveHeaderId(header)
    const hv: SValue = { kind: 'Header', value: header }
    expect(roundTrip({ tag: 'SHeader' }, hv)).toEqual(hv)
  })
})
