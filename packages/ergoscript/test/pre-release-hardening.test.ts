import { describe, it, expect } from 'vitest'
import { ByteReader, ByteWriter } from '@ergots/scorex'
import {
  VERSION,
  MAX_TREE_SIZE,
  parseTree,
  serializeTree,
  parseSValue,
  serializeSValue,
  parseSigmaBoolean,
  addressFromErgoTree,
  base58Encode,
  base58Decode,
  AddressDecodeError,
  ErgoTreeSerializeError,
  SValueSerializeError,
  makeContext,
  evaluateWith,
  estimateCryptoCost,
  VerifyError,
  EvalError,
  type SigmaBoolean,
  type Expr,
  type ErgoTree,
} from '../src/index'
import { proveDlogPublicKey } from '../src/wire/sigma-boolean'
import { evalMethodCall, evalPropertyCall } from '../src/eval/method-call'
import { Env } from '../src/eval/env'
import { readProofBytes } from '../src/sigma/sig-serializer'
import pkg from '../package.json'

describe('pre-release boundary and safety hardening (@ergots/ergoscript)', () => {
  it('keeps VERSION synchronized with package.json', () => {
    expect(VERSION).toBe(pkg.version)
  })

  it('SGlobal.groupGenerator returns a fresh copy that cannot mutate the shared generator', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const propCall = {
      tag: 'PropertyCall' as const,
      obj: { tag: 'Global' as const },
      typeId: 106,
      methodId: 1,
      explicitTypeArgs: {},
    }
    const g1 = evalPropertyCall(propCall, Env.empty(), ctx)
    expect(g1.kind).toBe('GroupElement')
    if (g1.kind !== 'GroupElement') throw new Error('unreachable')
    const saved = new Uint8Array(g1.value)
    g1.value.fill(0)

    const g2 = evalPropertyCall(propCall, Env.empty(), ctx)
    expect(g2.kind).toBe('GroupElement')
    if (g2.kind !== 'GroupElement') throw new Error('unreachable')
    expect(g2.value).toEqual(saved)
  })

  it('guards missing explicit type arg T on Global.some, Global.none, deserializeTo, fromBigEndianBytes', () => {
    const ctx = makeContext({ treeVersion: 3 })
    const emptyBytes: Expr = {
      tag: 'Const',
      tpe: { tag: 'SColl', elem: { tag: 'SByte' } },
      value: { kind: 'Coll', elem: { tag: 'SByte' }, items: [] },
    }
    const oneInt: Expr = { tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 1 } }
    expect(() =>
      evalMethodCall({ tag: 'MethodCall', obj: { tag: 'Global' }, typeId: 106, methodId: 9, args: [oneInt], explicitTypeArgs: {} }, Env.empty(), ctx),
    ).toThrow(EvalError)
    expect(() =>
      evalPropertyCall({ tag: 'PropertyCall', obj: { tag: 'Global' }, typeId: 106, methodId: 10, explicitTypeArgs: {} }, Env.empty(), ctx),
    ).toThrow(EvalError)
    expect(() =>
      evalMethodCall({ tag: 'MethodCall', obj: { tag: 'Global' }, typeId: 106, methodId: 4, args: [emptyBytes], explicitTypeArgs: {} }, Env.empty(), ctx),
    ).toThrow(EvalError)
    expect(() =>
      evalMethodCall({ tag: 'MethodCall', obj: { tag: 'Global' }, typeId: 106, methodId: 5, args: [emptyBytes], explicitTypeArgs: {} }, Env.empty(), ctx),
    ).toThrow(EvalError)
  })

  it('makeContext rejects NaN/negative jitCostLimit and out-of-range treeVersion', () => {
    expect(() => makeContext({ jitCostLimit: Number.NaN })).toThrow(TypeError)
    expect(() => makeContext({ jitCostLimit: -1 })).toThrow(TypeError)
    expect(() => makeContext({ treeVersion: -1 })).toThrow(TypeError)
    expect(() => makeContext({ treeVersion: 8 })).toThrow(TypeError)
    expect(() => makeContext({ treeVersion: 1.5 })).toThrow(TypeError)
    expect(makeContext({ jitCostLimit: 0, treeVersion: 3 }).jitCostLimit).toBe(0)
  })

  it('detaches parsed bytes from Node Buffer inputs (no Buffer#slice aliasing)', () => {
    const unparsedBuf = Buffer.from('0b05b160010402', 'hex')
    const tree = parseTree(unparsedBuf, { checkType: true })
    unparsedBuf.fill(0xaa)
    expect(tree).toHaveProperty('unparsedBytes')
    if ('unparsedBytes' in tree) {
      expect(tree.unparsedBytes[0]).toBe(0x0b)
    }

    const pkHex = 'cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
    const sbBuf = Buffer.from(pkHex, 'hex')
    const sb = parseSigmaBoolean(new ByteReader(sbBuf))
    sbBuf.fill(0)
    const pk = proveDlogPublicKey(sb)
    expect(pk?.[0]).toBe(0x02)

    const sigBuf = Buffer.from([1, 2, 3, 4, 5, 6])
    const pr = readProofBytes(sigBuf)
    const head = pr.readBytesUpTo(4)
    sigBuf.fill(0)
    expect(Array.from(head)).toEqual([1, 2, 3, 4])

    const geBuf = Buffer.from(pkHex.slice(2), 'hex')
    const ge = parseSValue({ tag: 'SGroupElement' }, 3, new ByteReader(geBuf), new Map())
    geBuf.fill(0)
    expect(ge.kind === 'GroupElement' && ge.value[0]).toBe(0x02)
  })

  it('rejects oversized UnparsedErgoTree and returns a detached copy from serializeTree', () => {
    const oversized: ErgoTree = {
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      unparsedBytes: new Uint8Array(MAX_TREE_SIZE + 1),
      error: new Error('oversized'),
    }
    expect(() => serializeTree(oversized)).toThrow(ErgoTreeSerializeError)

    const valid: ErgoTree = {
      header: { version: 3, hasSize: true, constantSegregation: false, rawHeader: 0x0b },
      unparsedBytes: new Uint8Array([0x0b, 0x02, 0x08, 0xd3]),
      error: new Error('synthetic'),
    }
    const out = serializeTree(valid)
    out[0] = 0xff
    expect(valid.unparsedBytes[0]).toBe(0x0b)
  })

  it('validates signed i8 elements in serializeSValue SColl[SByte]', () => {
    const t = { tag: 'SColl', elem: { tag: 'SByte' } } as const
    const w = new ByteWriter()
    expect(() =>
      serializeSValue(t, { kind: 'Coll', elem: { tag: 'SByte' }, items: [{ kind: 'Byte', value: 128 }] }, 3, w),
    ).toThrow(SValueSerializeError)
    expect(() =>
      serializeSValue(t, { kind: 'Coll', elem: { tag: 'SByte' }, items: [{ kind: 'Byte', value: -129 }] }, 3, w),
    ).toThrow(SValueSerializeError)
  })

  it('validates P2PK key length in addressFromErgoTree and caps base58Encode/base58Decode', () => {
    const badP2pk: ErgoTree = {
      header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
      constantTypes: [],
      constants: [],
      body: {
        tag: 'Const',
        tpe: { tag: 'SSigmaProp' },
        value: { kind: 'SigmaProp', value: { tag: 'ProveDlog', h: new Uint8Array(32) } },
      },
    }
    expect(() => addressFromErgoTree(badP2pk, 'mainnet')).toThrow(AddressDecodeError)
    expect(() => base58Encode(new Uint8Array(MAX_TREE_SIZE + 64))).toThrow(AddressDecodeError)
    expect(() => base58Decode('1'.repeat(MAX_TREE_SIZE * 2))).toThrow(AddressDecodeError)
  })

  it('validates Cthreshold bounds and handles deep reduced Cand trees iteratively in estimateCryptoCost', () => {
    const badThreshold: SigmaBoolean = {
      tag: 'Cthreshold',
      k: 2,
      items: [{ tag: 'ProveDlog', h: new Uint8Array(33) }],
    }
    expect(() => estimateCryptoCost(badThreshold)).toThrow(VerifyError)

    // Depth-115 reduced Cand tree (valid under JVM consensus when folded from a small ErgoTree)
    // must evaluate iteratively without rejecting or overflowing the call stack.
    let deep: SigmaBoolean = { tag: 'ProveDlog', h: new Uint8Array(33) }
    for (let i = 0; i < 115; i++) deep = { tag: 'Cand', items: [deep] }
    expect(estimateCryptoCost(deep)).toBe(115 * 15 + 3980)
  })

  it('evaluateWith enforces finite jitCostLimit cleanly after validation', () => {
    const tree = parseTree(new Uint8Array([0x00, 0x08, 0xd3]))
    const res = evaluateWith(tree, makeContext({ treeVersion: 0, jitCostLimit: 100 }))
    expect(res.kind).toBe('SigmaProp')
  })
})
