import { describe, it, expect } from 'vitest'
import { ByteReader, ByteWriter } from '@ergots/scorex'
import { candNormalized, corNormalized } from '../../src/mir/sigma-boolean-normalize'
import { parseSType, STypeParseError, MAX_TYPE_DEPTH } from '../../src/wire/parse-stype'
import { isZeroWidth, parseSValue, SValueParseError } from '../../src/wire/parse-svalue'
import { serializeSValue, SValueSerializeError } from '../../src/wire/serialize-svalue'
import { parseTree, substituteConstantsBytes } from '../../src/wire/ergo-tree'
import { WriterLimitError } from '../../src/wire/_bounded-writer'
import { isUnparsedTree } from '../../src/mir/types'
import type { Expr, SigmaBoolean, SType, SValue } from '../../src/mir/types'
import { evalExpr } from '../../src/eval/eval'
import { Env } from '../../src/eval/env'
import { EvalError, makeContext } from '../../src/eval/eval-context'
import { serializeCost } from '../../src/eval/serialize-cost'
import { evalGlobalSerialize } from '../../src/eval/global-serialize'
import { byteColl, fromArray, MAX_ARRAY_LENGTH } from '../../src/coll'
import { GROUP_GENERATOR_BYTES } from '../../src/eval/_group-generator'

const DLOG: SigmaBoolean = { tag: 'ProveDlog', h: GROUP_GENERATOR_BYTES.slice() }
const DHT: SigmaBoolean = {
  tag: 'ProveDhTuple',
  g: GROUP_GENERATOR_BYTES.slice(),
  h: GROUP_GENERATOR_BYTES.slice(),
  u: GROUP_GENERATOR_BYTES.slice(),
  v: GROUP_GENERATOR_BYTES.slice(),
}

function captureError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (e) {
    return e
  }
  return undefined
}

/** Build a k-level shared binary DAG (k - 1 doublings from a ProveDlog leaf). */
function sharedSigmaDag(levels: number, combine: (items: SigmaBoolean[]) => SigmaBoolean): SigmaBoolean {
  let cur: SigmaBoolean = DLOG
  for (let i = 1; i < levels; i++) {
    cur = combine([cur, cur])
  }
  return cur
}

describe('SigmaPropBytes: MaxArrayLength = 100_000 and memoized numNodes (v6.0.7 parity)', () => {
  const sigmaConst = (sb: SigmaBoolean): Expr => ({
    tag: 'Const',
    tpe: { tag: 'SSigmaProp' },
    value: { kind: 'SigmaProp', value: sb },
  })

  it('k11 (36,864 B) and k12 (73,728 B) shared CAND/COR DAGs succeed with exact length and JVM numNodes cost', () => {
    for (const combine of [candNormalized, corNormalized]) {
      // k11: 10 doublings -> 2^11 - 1 = 2047 nodes, propBytes = 36 * 2^10 = 36,864 bytes
      const dag11 = sharedSigmaDag(11, combine)
      const ctx11 = makeContext({ treeVersion: 3, jitCostLimit: 1_000_000 })
      const res11 = evalExpr({ tag: 'SigmaPropBytes', input: sigmaConst(dag11) }, Env.empty(), ctx11)
      expect(res11.kind === 'Coll' && res11.items.length).toBe(36_864)
      // Const(5) + PerItemCost(35, 6, 1, 2047) = 5 + 35 + 6 * 2047 = 12,322
      expect(ctx11.jitCost).toBe(5 + 35 + 6 * 2047)

      // k12: 11 doublings -> 2^12 - 1 = 4095 nodes, propBytes = 36 * 2^11 = 73,728 bytes
      const dag12 = sharedSigmaDag(12, combine)
      const ctx12 = makeContext({ treeVersion: 3, jitCostLimit: 1_000_000 })
      const res12 = evalExpr({ tag: 'SigmaPropBytes', input: sigmaConst(dag12) }, Env.empty(), ctx12)
      expect(res12.kind === 'Coll' && res12.items.length).toBe(73_728)
      // Const(5) + PerItemCost(35, 6, 1, 4095) = 5 + 35 + 6 * 4095 = 24,610
      expect(ctx12.jitCost).toBe(5 + 35 + 6 * 4095)
    }
  })

  it('exact MaxArrayLength mirror boundary: 100,000 B succeeds and 100,001 B rejects with EvalError', () => {
    // Wire size of Cand(a * ProveDlog + b * ProveDhTuple) propBytes:
    //   2 (header 0x00 + Const SSigmaProp 0x08) + 1 (OP_AND) + 2 (VLQ count in [128, 16383]) + 34*a + 133*b
    // a = 2898, b = 11 -> 5 + 98,532 + 1,463 = 100,000 bytes; numNodes = 1 + 2898 + 44 = 2943
    const exact100k = candNormalized([
      ...Array.from({ length: 2898 }, () => DLOG),
      ...Array.from({ length: 11 }, () => DHT),
    ])
    const ctxOk = makeContext({ treeVersion: 3, jitCostLimit: 1_000_000 })
    const resOk = evalExpr({ tag: 'SigmaPropBytes', input: sigmaConst(exact100k) }, Env.empty(), ctxOk)
    expect(resOk.kind === 'Coll' && resOk.items.length).toBe(MAX_ARRAY_LENGTH)
    expect(ctxOk.jitCost).toBe(5 + 35 + 6 * 2943)

    // a = 2855, b = 22 -> 5 + 97,070 + 2,926 = 100,001 bytes
    const over100k = candNormalized([
      ...Array.from({ length: 2855 }, () => DLOG),
      ...Array.from({ length: 22 }, () => DHT),
    ])
    const ctxBad = makeContext({ treeVersion: 3, jitCostLimit: 1_000_000 })
    const err = captureError(() =>
      evalExpr({ tag: 'SigmaPropBytes', input: sigmaConst(over100k) }, Env.empty(), ctxBad),
    )
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('coll-length-limit-exceeded')
    expect((err as Error).cause).toBeInstanceOf(WriterLimitError)
  })

  it('k13 (147,456 B > 100,000) and deep shared DAGs reject via BoundedByteWriter without allocating > 100 KiB', () => {
    for (const combine of [candNormalized, corNormalized]) {
      // k13: 12 doublings -> 2^13 - 1 = 8191 nodes, propBytes = 36 * 2^12 = 147,456 bytes
      const dag13 = sharedSigmaDag(13, combine)
      const ctx13 = makeContext({ treeVersion: 3, jitCostLimit: 1_000_000 })
      const err13 = captureError(() =>
        evalExpr({ tag: 'SigmaPropBytes', input: sigmaConst(dag13) }, Env.empty(), ctx13),
      )
      expect(err13).toBeInstanceOf(EvalError)
      expect((err13 as EvalError).code).toBe('coll-length-limit-exceeded')
      expect((err13 as Error).cause).toBeInstanceOf(WriterLimitError)
      expect(((err13 as Error).cause as WriterLimitError).maxLength).toBeLessThanOrEqual(MAX_ARRAY_LENGTH)
      expect(ctx13.jitCost).toBe(5 + 35 + 6 * 8191)
    }

    // k20: 19 doublings -> 1,048,575 nodes, 37.7 MiB uncompressed; memoized numNodes + bounded writer abort fast
    const dag20 = sharedSigmaDag(20, candNormalized)
    const ctx20 = makeContext({ treeVersion: 3 }) // unlimited cost -> exercises bounded writer directly
    const err20 = captureError(() =>
      evalExpr({ tag: 'SigmaPropBytes', input: sigmaConst(dag20) }, Env.empty(), ctx20),
    )
    expect(err20).toBeInstanceOf(EvalError)
    expect((err20 as EvalError).code).toBe('coll-length-limit-exceeded')
    expect((err20 as Error).cause).toBeInstanceOf(WriterLimitError)
    expect(ctx20.jitCost).toBe(5 + 35 + 6 * 1_048_575)
  })
})

describe('ES-02: TypeSerializer.MaxTypeDepth = 8', () => {
  it('accepts Coll nested to depth 8 (8 prefix 0x0c bytes + SBox) and rejects depth 9', () => {
    // depth 0..7 are 0x0c (Coll), depth 8 is 0x63 (SBox): allowed
    const okBytes = Uint8Array.from([...new Array(MAX_TYPE_DEPTH).fill(0x0c), 0x63])
    const parsed = parseSType(new ByteReader(okBytes), 3)
    expect(parsed.tag).toBe('SColl')

    // depth 0..8 are 0x0c, depth 9 triggers BEFORE reading next byte
    const badBytes = Uint8Array.from([...new Array(MAX_TYPE_DEPTH + 1).fill(0x0c)])
    const err = captureError(() => parseSType(new ByteReader(badBytes), 3))
    expect(err).toBeInstanceOf(STypeParseError)
    expect((err as STypeParseError).code).toBe('type-depth-exceeded')
  })

  it('hard-rejects over-deep type inside a sized ErgoTree (NOT soft-forkable)', () => {
    // 0x08 (sized v0), declared size 11, body = 9x 0x0c + 0x63 + 0x00
    const body = Uint8Array.from([...new Array(9).fill(0x0c), 0x63, 0x00])
    const bytes = Uint8Array.from([0x08, body.length, ...body])
    const err = captureError(() => parseTree(bytes))
    expect(err).toBeInstanceOf(STypeParseError)
    expect((err as STypeParseError).code).toBe('type-depth-exceeded')
  })

  it('matches JVM recursion count for NestedColl (0x18 = +1 per byte, not +2)', () => {
    // 8 bytes of 0x18 (Coll[Coll[_]]) + 0x10 (Coll[Int]): 8 recursive calls (depth 8) -> accepted
    const okBytes = Uint8Array.from([...new Array(8).fill(0x18), 0x10])
    expect(parseSType(new ByteReader(okBytes), 3).tag).toBe('SColl')

    // 9 bytes of 0x18 -> depth 9 -> rejected
    const badBytes = Uint8Array.from([...new Array(9).fill(0x18), 0x10])
    const err = captureError(() => parseSType(new ByteReader(badBytes), 3))
    expect(err).toBeInstanceOf(STypeParseError)
    expect((err as STypeParseError).code).toBe('type-depth-exceeded')
  })

  it('enforces MaxTypeDepth through Pair1, Tuple, and SFunc', () => {
    // Pair1 with embedded Int (0x3c + 4 = 0x40) nested 8 times -> depth 8 leaf SInt (0x04) OK; 9 times -> reject
    const okPair = Uint8Array.from([...new Array(8).fill(0x40), 0x04])
    expect(parseSType(new ByteReader(okPair), 3).tag).toBe('STuple')
    const badPair = Uint8Array.from([...new Array(9).fill(0x40), 0x04])
    expect((captureError(() => parseSType(new ByteReader(badPair), 3)) as STypeParseError).code).toBe('type-depth-exceeded')

    // SFunc nesting: 0x70 (SFunc), 0 args, range = SFunc ...
    const badFunc = Uint8Array.from([
      ...Array.from({ length: 9 }, () => [0x70, 0x00]).flat(),
      0x04,
      ...new Array(9).fill(0x00),
    ])
    expect((captureError(() => parseSType(new ByteReader(badFunc), 3)) as STypeParseError).code).toBe('type-depth-exceeded')
  })
})

describe('ES-03: Rule 1020 isZeroWidth(t)', () => {
  const SUNIT: SType = { tag: 'SUnit' }
  const SINT: SType = { tag: 'SInt' }

  it('classifies zero-width types identically to JVM CoreDataSerializer.isZeroWidth', () => {
    expect(isZeroWidth(SUNIT)).toBe(true)
    expect(isZeroWidth({ tag: 'SColl', elem: SUNIT })).toBe(true)
    expect(isZeroWidth({ tag: 'STuple', items: [] })).toBe(true)
    expect(isZeroWidth({ tag: 'STuple', items: [SUNIT, SUNIT] })).toBe(true)
    expect(isZeroWidth({ tag: 'STuple', items: [SUNIT, { tag: 'SColl', elem: SUNIT }] })).toBe(true)
    expect(isZeroWidth(SINT)).toBe(false)
    expect(isZeroWidth({ tag: 'STuple', items: [SUNIT, SINT] })).toBe(false)
    expect(isZeroWidth({ tag: 'SOption', elem: SUNIT })).toBe(false)
  })

  it('rejects Coll of zero-width element on parse (soft-forkable in sized tree), serialize, and serializeCost', () => {
    const collUnit: SType = { tag: 'SColl', elem: SUNIT }
    const collPairUnit: SType = { tag: 'SColl', elem: { tag: 'STuple', items: [SUNIT, SUNIT] } }

    for (const t of [collUnit, collPairUnit]) {
      const parseErr = captureError(() => parseSValue(t, 3, new ByteReader(new Uint8Array([0x00])), new Map()))
      expect(parseErr).toBeInstanceOf(SValueParseError)
      expect((parseErr as SValueParseError).code).toBe('zero-width-collection')

      const serErr = captureError(() => serializeSValue(t, fromArray(t.elem, [], false), 3, new ByteWriter()))
      expect(serErr).toBeInstanceOf(SValueSerializeError)
      expect((serErr as SValueSerializeError).code).toBe('zero-width-collection')

      const ctx = makeContext({ treeVersion: 3 })
      const costErr = captureError(() => serializeCost(t, fromArray(t.elem, [], false), ctx))
      expect(costErr).toBeInstanceOf(EvalError)
      expect((costErr as EvalError).code).toBe('global-serialize-failed')
      // Throws BEFORE putUShort(3) cost charge
      expect(ctx.jitCost).toBe(0)
    }

    // Sized tree carrying Coll[Unit] constant degrades to UnparsedErgoTree (Rule 1020 soft-forkable)
    const sized = parseTree(new Uint8Array([0x08, 0x03, 0x0c, 0x62, 0x00]))
    expect(isUnparsedTree(sized)).toBe(true)
    if (isUnparsedTree(sized)) {
      expect((sized.error as SValueParseError).code).toBe('zero-width-collection')
    }
  })
})

describe('ES-07/ES-08: MaxArrayLength = 100_000 writer limit (mirror boundaries)', () => {
  it('ES-08: Global.serialize allows exact 100,000 bytes and rejects 100,001 bytes', () => {
    // SColl[SColl[SByte]] of 2 items: 1 (outer len=2) + (3 + 50,000) + (3 + L1) = 50,007 + L1
    const tpe: SType = { tag: 'SColl', elem: { tag: 'SColl', elem: { tag: 'SByte' } } }
    const makeOuter = (len2: number) =>
      fromArray(
        { tag: 'SColl', elem: { tag: 'SByte' } },
        [byteColl(new Uint8Array(50_000), true), byteColl(new Uint8Array(len2), true)],
        false,
      )
    const run = (outer: SValue) => {
      const mc = {
        tag: 'MethodCall' as const,
        obj: { tag: 'Global' as const },
        typeId: 106,
        methodId: 3,
        args: [{ tag: 'Const' as const, tpe, value: outer }],
        explicitTypeArgs: {},
      }
      return evalGlobalSerialize(
        { kind: 'Global' },
        [outer],
        makeContext({ treeVersion: 3, jitCostLimit: 10_000_000 }),
        {},
        { mc, env: Env.empty() },
      )
    }

    // L1 = 49,993 -> 50,007 + 49,993 = 100,000 bytes -> accepted
    const ok = run(makeOuter(49_993))
    expect(ok.kind === 'Coll' && ok.items.length).toBe(MAX_ARRAY_LENGTH)

    // L1 = 49,994 -> 50,007 + 49,994 = 100,001 bytes -> rejected
    const err = captureError(() => run(makeOuter(49_994)))
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('global-serialize-failed')
    expect((err as Error).cause).toBeInstanceOf(WriterLimitError)
  })

  it('ES-07: SubstConstants allows exact 100,000 bytes and rejects 100,001 bytes', () => {
    // Template: 0x10 (v0 seg), count=2, two empty Coll[Byte] constants, 2-byte body 0x73 0x00.
    // Reassembled size: 1 (header) + 1 (count) + (1 + 3 + 50,000) + (1 + 3 + L1) + 2 (body) = 50,012 + L1.
    const tpl = new Uint8Array([0x10, 0x02, 0x0e, 0x00, 0x0e, 0x00, 0x73, 0x00])
    const collByteType: SType = { tag: 'SColl', elem: { tag: 'SByte' } }
    const c50k = byteColl(new Uint8Array(50_000), true)

    // L1 = 49,988 -> 50,012 + 49,988 = 100,000 bytes -> accepted
    const ok = substituteConstantsBytes(
      tpl,
      [0, 1],
      [
        { tpe: collByteType, value: c50k },
        { tpe: collByteType, value: byteColl(new Uint8Array(49_988), true) },
      ],
      3,
      undefined,
    )
    expect(ok.bytes.length).toBe(MAX_ARRAY_LENGTH)

    // L1 = 49,989 -> 50,012 + 49,989 = 100,001 bytes -> rejected with WriterLimitError
    const wireErr = captureError(() =>
      substituteConstantsBytes(
        tpl,
        [0, 1],
        [
          { tpe: collByteType, value: c50k },
          { tpe: collByteType, value: byteColl(new Uint8Array(49_989), true) },
        ],
        3,
        undefined,
      ),
    )
    expect(wireErr).toBeInstanceOf(WriterLimitError)
    expect((wireErr as WriterLimitError).code).toBe('writer-limit-exceeded')

    // Via evalExpr(SubstConstants): exact 100,000 succeeds and 100,001 throws EvalError('subst-constants-error')
    const makeSubstExpr = (len2: number): Expr => ({
      tag: 'SubstConstants',
      scriptBytes: { tag: 'Const', tpe: collByteType, value: byteColl(tpl, true) },
      positions: {
        tag: 'Const',
        tpe: { tag: 'SColl', elem: { tag: 'SInt' } },
        value: fromArray({ tag: 'SInt' }, [{ kind: 'Int', value: 0 }, { kind: 'Int', value: 1 }], true),
      },
      newValues: {
        tag: 'Const',
        tpe: { tag: 'SColl', elem: collByteType },
        value: fromArray(collByteType, [c50k, byteColl(new Uint8Array(len2), true)], false),
      },
    })
    const evalOk = evalExpr(makeSubstExpr(49_988), Env.empty(), makeContext({ treeVersion: 3, jitCostLimit: 10_000_000 }))
    expect(evalOk.kind === 'Coll' && evalOk.items.length).toBe(MAX_ARRAY_LENGTH)

    const evalErr = captureError(() =>
      evalExpr(makeSubstExpr(49_989), Env.empty(), makeContext({ treeVersion: 3, jitCostLimit: 10_000_000 })),
    )
    expect(evalErr).toBeInstanceOf(EvalError)
    expect((evalErr as EvalError).code).toBe('subst-constants-error')
    expect((evalErr as Error).cause).toBeInstanceOf(WriterLimitError)
  })
})

describe('ES-11: MaxArrayLength = 100_000 on Append and Patch', () => {
  it('Append rejects result > 100,000 items and accepts exact 100,000', () => {
    const a50k = byteColl(new Uint8Array(50_000), true)
    const a50k1 = byteColl(new Uint8Array(50_001), true)
    const c = (v: SValue): Expr => ({ tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: v })

    const ok = evalExpr({ tag: 'Append', input: c(a50k), col2: c(a50k) }, Env.empty(), makeContext({ jitCostLimit: 10_000_000 }))
    expect(ok.kind === 'Coll' && ok.items.length).toBe(MAX_ARRAY_LENGTH)

    const err = captureError(() =>
      evalExpr({ tag: 'Append', input: c(a50k), col2: c(a50k1) }, Env.empty(), makeContext({ jitCostLimit: 10_000_000 })),
    )
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('coll-length-limit-exceeded')
  })

  it('Patch rejects result > 100,000 items and accepts exact 100,000', () => {
    const a50k = byteColl(new Uint8Array(50_000), true)
    const a50k1 = byteColl(new Uint8Array(50_001), true)
    const cColl = (v: SValue): Expr => ({ tag: 'Const', tpe: { tag: 'SColl', elem: { tag: 'SByte' } }, value: v })
    const cInt = (value: number): Expr => ({ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value } })

    const ok = evalExpr(
      { tag: 'MethodCall', obj: cColl(a50k), typeId: 12, methodId: 19, args: [cInt(0), cColl(a50k), cInt(0)], explicitTypeArgs: {} },
      Env.empty(),
      makeContext({ jitCostLimit: 10_000_000 }),
    )
    expect(ok.kind === 'Coll' && ok.items.length).toBe(MAX_ARRAY_LENGTH)

    const err = captureError(() =>
      evalExpr(
        { tag: 'MethodCall', obj: cColl(a50k), typeId: 12, methodId: 19, args: [cInt(0), cColl(a50k1), cInt(0)], explicitTypeArgs: {} },
        Env.empty(),
        makeContext({ jitCostLimit: 10_000_000 }),
      ),
    )
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('coll-length-limit-exceeded')
  })
})

describe('ES-18: Slice cost when until - from > 0x7fffffff', () => {
  it('clamps costLen to clipped slice length instead of charging 4 billion items', () => {
    const input: Expr = {
      tag: 'Const',
      tpe: { tag: 'SColl', elem: { tag: 'SByte' } },
      value: byteColl(new Uint8Array([1, 2, 3, 4]), true),
    }
    const cInt = (value: number): Expr => ({ tag: 'Const', tpe: { tag: 'SInt' }, value: { kind: 'Int', value } })
    const expr: Expr = {
      tag: 'Slice',
      input,
      from: cInt(-2147483648),
      until: cInt(2147483647),
    }
    const ctx = makeContext({ jitCostLimit: 1000 })
    const res = evalExpr(expr, Env.empty(), ctx)
    expect(res.kind === 'Coll' && res.items.length).toBe(4)
    // Const(input)=5 + Const(from)=5 + Const(until)=5 + PerItemCost(10, 2, 100, 4)=12 => 27
    expect(ctx.jitCost).toBe(27)
  })
})
