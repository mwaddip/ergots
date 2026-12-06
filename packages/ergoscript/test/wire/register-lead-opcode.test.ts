/**
 * Register parsing reads the complete node before the EvaluatedValue cast.
 * Rule 1002 can degrade a sized tree during the payload read
 * (ValueSerializer.scala:171-175, ErgoBoxCandidate.scala:231).
 */
import { describe, it, expect } from 'vitest'
import { ByteReader } from '@ergots/scorex'
import { parseTreeFromReader } from '../../src/wire/ergo-tree'
import { parseAdditionalRegisters } from '../../src/wire/parse-svalue'
import { isUnparsedTree } from '../../src/mir/types'

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)))
const errOf = (f: () => unknown): unknown => { try { f(); return undefined } catch (e) { return e } }

/** Box data: value 1, the tree `00 08 d3`, creation height 0, no tokens, the registers, a 0x11 tx id, index 0. */
const boxData = (regs: string) => '01' + '0008d3' + '0000' + regs + '11'.repeat(32) + '00'
/** A tree over one SBox constant: BoolToSigmaProp(GT(ExtractAmount(placeholder 0), 0L)). `18`: sized, segregated. */
const treeWithBox = (header: string, box: string) => {
  const inner = '0163' + box + 'd191c173000500'
  return header === '18' ? header + (inner.length / 2).toString(16) + inner : header + inner
}
/** The box-rules parse (rule 1001) of `t`, with the cursor after it. */
const boxRules = (t: string) => {
  const r = new ByteReader(hex(t))
  return { tree: parseTreeFromReader(r, { checkType: true }, new Map()), position: r.position }
}

describe('a nested register lead with no JVM serializer degrades the enclosing sized tree', () => {
  for (const [name, r4, code] of [
    // The reviewer's example: 18 32 01 63 01 00 08 d3 00 00 01 84 <11 x 32> 00 d1 91 c1 73 00 05 00.
    ['lead 0x84, a byte in no opcode table', '84', 'unknown-opcode'],
    ['lead 0xd3, TrivialPropTrue, reserved', 'd3', 'opcode-reserved'],
    ['a Tuple item whose lead is 0x84', '860204' + '00' + '84', 'unknown-opcode'],
  ] as const) {
    it(`${name}: the JVM degrades T, and so does ergots`, () => {
      const t = treeWithBox('18', boxData('01' + r4))
      const { tree, position } = boxRules(t)
      expect(isUnparsedTree(tree)).toBe(true)
      if (isUnparsedTree(tree)) expect(tree.error).toMatchObject({ code })
      expect(position).toBe(t.length / 2)
    })
  }
  it('lead 0x84 in an unsized tree: rejected (the JVM SerializerException: no size bit)', () => {
    const err = errOf(() => boxRules(treeWithBox('10', boxData('0184'))))
    expect(err).toMatchObject({ code: 'soft-fork-without-size-bit' })
    expect((err as Error).cause).toMatchObject({ code: 'unknown-opcode' })
  })
  it('lead 0x84 outside any tree rejects with the soft code, which nothing degrades there', () => {
    // A top-level output's registers: the JVM rejects the transaction (ValidationException, rule 1002).
    expect(errOf(() => parseAdditionalRegisters(new ByteReader(hex('0184')), 0, new Map()))).toMatchObject({ code: 'unknown-opcode' })
  })
})

describe('a nested register lead the JVM parses stays a hard reject', () => {
  for (const [name, r4] of [
    // JVM: ClassCastException, Height$ cannot be cast to EvaluatedValue.
    ['lead 0xa3, HEIGHT', 'a3'],
    // The JVM casts each completed ModQ, ModQArithOp and TaggedVariable node.
    ['lead 0xe7, ModQ(BigInt 5)', 'e7060105'],
    ['lead 0xe8, PlusModQ(BigInt 1, BigInt 1)', 'e8060101060101'],
    ['lead 0xe9, MinusModQ(BigInt 1, BigInt 1)', 'e9060101060101'],
    ['lead 0x71, TaggedVariable(1, Int)', '710104'],
  ] as const) {
    it(`${name}: rejected, as in the JVM`, () => {
      const t = treeWithBox('18', boxData('01' + r4))
      expect(errOf(() => boxRules(t))).toMatchObject({ code: 'sbox-register-unsupported-expr' })
    })
  }
})

describe('evaluated-value leads and rule 1002 in a register payload', () => {
  it.each([
    ['7f', true],
    ['80', false],
  ])('reads leaf %s as a Boolean constant', (r4, value) => {
    const r = new ByteReader(hex('01' + r4))
    expect(parseAdditionalRegisters(r, 0, new Map())[4]).toEqual({
      tpe: { tag: 'SBoolean' },
      value: { kind: 'Boolean', value },
    })
  })

  it.each(['d184', 'e784'])('degrades a sized tree on unknown opcode in %s', (r4) => {
    const { tree } = boxRules(treeWithBox('18', boxData('01' + r4)))
    expect(isUnparsedTree(tree)).toBe(true)
    if (isUnparsedTree(tree)) expect(tree.error).toMatchObject({ code: 'unknown-opcode' })
  })

  it('accepts a Tuple node whose HEIGHT child fails on value access', () => {
    const r = new ByteReader(hex('0186020400a3'))
    const entry = parseAdditionalRegisters(r, 0, new Map())[4]!
    expect(entry.expr?.tag).toBe('Tuple')
    expect(() => entry.value).toThrow(expect.objectContaining({ code: 'evaluated-value-item-not-evaluated' }))
  })
})
