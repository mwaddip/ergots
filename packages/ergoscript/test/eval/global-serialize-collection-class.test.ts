/** The primitive array casts in CoreDataSerializer.scala:57-62 at sigma-state 6.0.7. */
import { ByteWriter } from '@ergots/scorex'
import { describe, expect, it } from 'vitest'
import { fromArray, zip } from '../../src/coll'
import { evaluateWith } from '../../src/eval/evaluate'
import { makeContext } from '../../src/eval/eval-context'
import { serializeCost } from '../../src/eval/serialize-cost'
import { SANY_JVM } from '../../src/mir/types'
import { serializeSValue } from '../../src/wire/serialize-svalue'
import { hexToBytes, parseParsedTree } from '../_helpers'

describe('Global.serialize casts primitive collection arrays before payload costs', () => {
  // SANTA 16d486b, eval/v6/authored/Global.serialize_runtime_class_empty_wrong_elem.json.
  // The JVM verdict for each entry is errored.
  it.each([
    ['static_coll_byte_runtime_coll_int_empty-errored#0', '0b0cdc6a03dd019501000e001000'],
    ['static_coll_boolean_runtime_coll_int_empty-errored#1', '0b0cdc6a03dd019501000d001000'],
    ['static_coll_byte_runtime_coll_int_nonempty-errored#2', '0b0edc6a03dd019501000e001003020406'],
  ])('%s', (_name, treeHex) => {
    const tree = parseParsedTree(hexToBytes(treeHex))
    const ctx = makeContext({})

    expect(() => evaluateWith(tree, ctx)).toThrow(expect.objectContaining({
      code: 'global-serialize-failed',
      cause: expect.objectContaining({ code: 'type-value-mismatch' }),
    }))
    // Includes StartWriterCost and putUShort, through SigmaByteWriter.scala:83-86,235.
    expect(ctx.jitCost).toBe(42)
  })

  it('charges the length write before rejecting a count above u16', () => {
    const items = Array.from({ length: 0x10000 }, () => ({ kind: 'Int', value: 0 }) as const)
    const value = fromArray({ tag: 'SInt' }, items, false)
    const ctx = makeContext({})

    expect(() => serializeCost({ tag: 'SColl', elem: { tag: 'SByte' } }, value, ctx))
      .toThrow(expect.objectContaining({ code: 'coll-length-out-of-range' }))
    expect(ctx.jitCost).toBe(3)
  })

  it('rejects a non-Coll runtime value before charging putUShort', () => {
    const tupleVal = { kind: 'Tuple' as const, items: [{ kind: 'Int' as const, value: 1 }, { kind: 'Int' as const, value: 2 }] }
    for (const elem of [{ tag: 'SByte' as const }, { tag: 'SInt' as const }]) {
      const ctx = makeContext({})
      expect(() => serializeCost({ tag: 'SColl', elem }, tupleVal, ctx))
        .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
      expect(ctx.jitCost).toBe(0)
    }
  })
})

describe('serializeSValue requires the primitive array at an empty collection slot', () => {
  it.each(['SByte', 'SBoolean'] as const)('rejects an empty Array[Int] for %s', (tag) => {
    const value = fromArray({ tag: 'SInt' }, [], false)

    expect(() => serializeSValue({ tag: 'SColl', elem: { tag } }, value, 3, new ByteWriter()))
      .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
  })

  it.each(['SByte', 'SBoolean'] as const)('rejects an empty Coll[Any] and empty PairOfCols for %s', (tag) => {
    const anyEmpty = fromArray(SANY_JVM, [], false)
    const pairEmpty = zip(fromArray({ tag: 'SByte' }, [], true), fromArray({ tag: 'SByte' }, [], true))

    for (const value of [anyEmpty, pairEmpty]) {
      expect(() => serializeSValue({ tag: 'SColl', elem: { tag } }, value, 3, new ByteWriter()))
        .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
      const ctx = makeContext({})
      expect(() => serializeCost({ tag: 'SColl', elem: { tag } }, value, ctx))
        .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
      expect(ctx.jitCost).toBe(3)
    }
  })

  it.each([
    ['SByte', true],
    ['SByte', false],
    ['SBoolean', true],
    ['SBoolean', false],
  ] as const)('accepts matching empty %s array (specialised=%s)', (tag, specialised) => {
    const value = fromArray({ tag }, [], specialised)
    const w = new ByteWriter()
    serializeSValue({ tag: 'SColl', elem: { tag } }, value, 3, w)
    expect(Array.from(w.toBytes())).toEqual([0])

    const ctx = makeContext({})
    serializeCost({ tag: 'SColl', elem: { tag } }, value, ctx)
    expect(ctx.jitCost).toBe(6)
  })

  it('accepts an empty wrong-elem collection at a non-primitive collection slot', () => {
    const value = fromArray({ tag: 'SInt' }, [], false)
    const w = new ByteWriter()
    serializeSValue({ tag: 'SColl', elem: { tag: 'SLong' } }, value, 3, w)
    expect(Array.from(w.toBytes())).toEqual([0])

    const ctx = makeContext({})
    serializeCost({ tag: 'SColl', elem: { tag: 'SLong' } }, value, ctx)
    expect(ctx.jitCost).toBe(3)
  })

  it('enforces the primitive array cast inside Option and Tuple slots', () => {
    const wrongEmpty = fromArray({ tag: 'SInt' }, [], false)
    const optVal = { kind: 'Option' as const, elem: { tag: 'SColl' as const, elem: { tag: 'SByte' as const } }, value: wrongEmpty }
    const optType = { tag: 'SOption' as const, elem: { tag: 'SColl' as const, elem: { tag: 'SByte' as const } } }
    expect(() => serializeSValue(optType, optVal, 3, new ByteWriter()))
      .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
    const optCtx = makeContext({})
    expect(() => serializeCost(optType, optVal, optCtx))
      .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
    expect(optCtx.jitCost).toBe(4)

    const tupVal = { kind: 'Tuple' as const, items: [{ kind: 'Byte' as const, value: 1 }, wrongEmpty] }
    const tupType = { tag: 'STuple' as const, items: [{ tag: 'SByte' as const }, { tag: 'SColl' as const, elem: { tag: 'SBoolean' as const } }] }
    expect(() => serializeSValue(tupType, tupVal, 3, new ByteWriter()))
      .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
    const tupCtx = makeContext({})
    expect(() => serializeCost(tupType, tupVal, tupCtx))
      .toThrow(expect.objectContaining({ code: 'type-value-mismatch' }))
    expect(tupCtx.jitCost).toBe(4)
  })
})
