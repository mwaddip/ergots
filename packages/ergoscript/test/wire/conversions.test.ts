import { describe, it, expect } from 'vitest'
import { serializeTree } from '../../src/wire/ergo-tree'
import { parseParsedTree as parseTree } from '../_helpers'
import type { ErgoTree } from '../../src/mir/types'

// ValueSerializer.scala:157-169,362-394 and NumericCastSerializer.scala:15-23.
describe('Upcast serialization', () => {
  it.each([
    ['Int', [0x04, 0x02], 0x05],
    ['Byte', [0x02, 0x07], 0x05],
    ['Short', [0x03, 0xc8, 0x01], 0x06],
  ] as const)('strips an Upcast of %s before v3 and preserves it from v3', (_name, constant, target) => {
    const body = [0x7e, ...constant, target]
    for (const version of [0, 1, 2, 3]) {
      const envelope = version === 0 ? [0] : [0x08 | version, body.length]
      const parsed = parseTree(Uint8Array.from([...envelope, ...body]))
      expect(parsed.body.tag).toBe('Upcast')
      const expected = version === 3 ? body : constant
      expect(serializeTree(parsed)).toEqual(Uint8Array.from([
        ...(version === 0 ? [0] : [0x08 | version, expected.length]), ...expected,
      ]))
    }
  })

  it('preserves an Upcast of HEIGHT in a pre-v3 tree', () => {
    // The expression is the Upcast in wire/v5/Transaction.extension_evaluated_values #3 at 16d486b.
    const bytes = Uint8Array.of(0, 0x7e, 0xa3, 0x05)
    expect(serializeTree(parseTree(bytes))).toEqual(bytes)
  })
})

describe('Downcast variant', () => {
  it('round-trips Downcast(Const SLong 1) -> SInt', () => {
    // AST: downcast(1L, SInt)
    //
    // bytes:
    //   0x00       header
    //   0x7d       OP_DOWNCAST
    //   0x05 0x02  input = Const(SLong, ZigZag(1)=2)
    //   0x04       target SType = SInt
    const bytes = new Uint8Array([0x00, 0x7d, 0x05, 0x02, 0x04])

    const tree = parseTree(bytes)
    expect(tree.body.tag).toBe('Downcast')
    if (tree.body.tag !== 'Downcast') throw new Error('unreachable')
    expect(tree.body.tpe).toEqual({ tag: 'SInt' })
    if (tree.body.input.tag !== 'Const') throw new Error('unreachable')
    expect(tree.body.input.tpe).toEqual({ tag: 'SLong' })
    expect(tree.body.input.value).toEqual({ kind: 'Long', value: 1n })

    const out = serializeTree(tree)
    expect(Array.from(out)).toEqual(Array.from(bytes))
  })

  it('round-trips Downcast(Const SBigInt 42) -> SByte', () => {
    // AST: downcast(42.toBigInt, SByte)
    //
    // SBigInt is encoded as `[len:u8] [bytes(BigEndian, two's complement)]`
    // (see test/svalue.test.ts lines 103-112). 42 fits in one byte (0x2a,
    // non-negative). len = 1.
    // bytes:
    //   0x00       header
    //   0x7d       OP_DOWNCAST
    //   0x06       Const tpe-code = SBigInt
    //   0x01       len = 1
    //   0x2a       value = 42
    //   0x02       target SType = SByte
    const bytes = new Uint8Array([0x00, 0x7d, 0x06, 0x01, 0x2a, 0x02])

    const tree = parseTree(bytes)
    if (tree.body.tag !== 'Downcast') throw new Error('unreachable')
    expect(tree.body.tpe).toEqual({ tag: 'SByte' })
    if (tree.body.input.tag !== 'Const') throw new Error('unreachable')
    expect(tree.body.input.tpe).toEqual({ tag: 'SBigInt' })
    expect(tree.body.input.value).toEqual({ kind: 'BigInt', value: 42n })
    expect(Array.from(serializeTree(tree))).toEqual(Array.from(bytes))
  })

  it('round-trips Downcast(Const SInt 100) -> SShort', () => {
    // AST: downcast(100: SInt, SShort)
    //
    // ZigZag(100) = 200 = 0xc8 -> VLQ [0xc8, 0x01]
    // bytes:
    //   0x00       header
    //   0x7d       OP_DOWNCAST
    //   0x04       Const tpe-code = SInt
    //   0xc8 0x01  ZigZag VLQ(100)
    //   0x03       target SType = SShort
    const bytes = new Uint8Array([0x00, 0x7d, 0x04, 0xc8, 0x01, 0x03])

    const tree = parseTree(bytes)
    if (tree.body.tag !== 'Downcast') throw new Error('unreachable')
    expect(tree.body.tpe).toEqual({ tag: 'SShort' })
    if (tree.body.input.tag !== 'Const') throw new Error('unreachable')
    expect(tree.body.input.tpe).toEqual({ tag: 'SInt' })
    expect(tree.body.input.value).toEqual({ kind: 'Int', value: 100 })
    expect(Array.from(serializeTree(tree))).toEqual(Array.from(bytes))
  })

  it('builds and serializes Downcast programmatically', () => {
    // AST: downcast(5L, SInt)
    const tree: ErgoTree = {
      header: {
        version: 0,
        hasSize: false,
        constantSegregation: false,
        rawHeader: 0x00,
      },
      constantTypes: [],
      constants: [],
      body: {
        tag: 'Downcast',
        input: {
          tag: 'Const',
          tpe: { tag: 'SLong' },
          value: { kind: 'Long', value: 5n },
        },
        tpe: { tag: 'SInt' },
      },
    }
    const out = serializeTree(tree)
    // header + OP_DOWNCAST + SLong(0x05) + ZigZag(5)=10=0x0a + SInt(0x04)
    expect(Array.from(out)).toEqual([0x00, 0x7d, 0x05, 0x0a, 0x04])

    const reparsed = parseTree(out)
    if (reparsed.body.tag !== 'Downcast') throw new Error('unreachable')
    expect(reparsed.body.tpe).toEqual({ tag: 'SInt' })
  })
})

describe('Nesting: Upcast wrapping Downcast', () => {
  it('round-trips Upcast(Downcast(Const SLong 1, SInt), SLong)', () => {
    // AST: upcast(downcast(1L, SInt), SLong)
    //
    // Confirms recursive descent: the inner Downcast is parsed and
    // serialized by parseExpr / serializeExpr inside the outer Upcast.
    //
    // bytes:
    //   0x00            header
    //   0x7e            OP_UPCAST
    //     0x7d          OP_DOWNCAST
    //       0x05 0x02   input = Const(SLong, ZigZag(1)=2)
    //       0x04        target SType = SInt
    //     0x05          target SType = SLong
    const bytes = new Uint8Array([0x00, 0x7e, 0x7d, 0x05, 0x02, 0x04, 0x05])

    const tree = parseTree(bytes)
    if (tree.body.tag !== 'Upcast') throw new Error('unreachable')
    expect(tree.body.tpe).toEqual({ tag: 'SLong' })
    if (tree.body.input.tag !== 'Downcast') throw new Error('unreachable')
    expect(tree.body.input.tpe).toEqual({ tag: 'SInt' })
    if (tree.body.input.input.tag !== 'Const') throw new Error('unreachable')
    expect(tree.body.input.input.tpe).toEqual({ tag: 'SLong' })

    const out = serializeTree(tree)
    expect(Array.from(out)).toEqual(Array.from(bytes))
  })
})
