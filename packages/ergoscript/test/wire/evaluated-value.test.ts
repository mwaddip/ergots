import { ByteReader } from '@ergots/scorex'
import { describe, expect, it } from 'vitest'
import { parseSValue } from '../../src/wire/parse-svalue'
import { boxBytesWithoutRefOf, serializeBoxAtTreeVersion } from '../../src/wire/ergo-box-bytes'
import { makeContext } from '../../src/eval/eval-context'
import { serializeCost } from '../../src/eval/serialize-cost'
import type { ErgoBox } from '../../src/mir/types'
import { hexToBytes } from '../_helpers'

// SANTA wire/v6/authored/Box.register_evaluated_values.json at 16d486b.
const suffix = '1d823ee9ea823cc80232a19181efad41d66849c33ed5d0d6c5750b8d60f1d66400'
const bytes = (register: string) => hexToBytes('c0843d0008d3010001' + register + suffix)

function box(register: string): ErgoBox {
  const parsed = parseSValue({ tag: 'SBox' }, 3, new ByteReader(bytes(register)), new Map())
  if (parsed.kind !== 'Box') throw new Error('expected a Box')
  return parsed.value
}

describe('evaluated-value registers', () => {
  it.each([
    ['#0 GroupGenerator', '82', '82'],
    ['#1 Coll[Int](1, 2)', '83020404020404', '83020404020404'],
    ['#2 TrueLeaf', '7f', '0101'],
    ['#3 Boolean constants', '83020101010100', '850201'],
    ['#4 Tuple with HEIGHT', '86020402a3', '86020402a3'],
    ['#5 one-item Tuple', '86010402', '86010402'],
    ['#14 collection of Tuple nodes', '830158860204020404', '830158860204020404'],
  ])('writes the JVM bytes for %s', (_name, input, expected) => {
    expect(serializeBoxAtTreeVersion(box(input), 3)).toEqual(bytes(expected))
  })

  it('memoizes the plain Int collection from #1', () => {
    const entry = box('83020404020404').registers[4]!
    expect(entry.value).toMatchObject({ kind: 'Coll', cls: { specialised: false } })
    expect(entry.value).toBe(entry.value)
  })

  it.each([
    ['#4 Tuple with HEIGHT', '86020402a3', 'evaluated-value-item-not-evaluated'],
    ['#7 Coll[Int] with HEIGHT', '830104a3', 'evaluated-value-item-not-evaluated'],
    ['#14 collection of Tuple nodes', '830158860204020404', 'coll-array-store'],
  ])('defers the runtime failure for %s', (_name, register, code) => {
    const entry = box(register).registers[4]!
    expect(() => entry.value).toThrow(expect.objectContaining({ code }))
  })

  it('applies rule 1019 to the tuple item type in #12', () => {
    expect(() => box('86020402e30004')).toThrow(expect.objectContaining({ code: 'register-v6-type' }))
  })

  it.each([[0, 3, 17], [3, 0, 19]])('caches the first version %i body read', (first, second, size) => {
    // The box body and Tuple register are from transaction/v6/evaluated-values-spend #51-58.
    const body = '8094ebdc030008d3010001860204027e040205'
    const parsed = parseSValue({ tag: 'SBox' }, 3, new ByteReader(hexToBytes(body + suffix)), new Map())
    if (parsed.kind !== 'Box') throw new Error('expected a Box')
    const full = serializeBoxAtTreeVersion(parsed.value, 1)
    const firstRead = boxBytesWithoutRefOf(parsed.value, first)
    expect(firstRead).toHaveLength(size)
    expect(boxBytesWithoutRefOf(parsed.value, second)).toBe(firstRead)
    expect(full).toHaveLength(50)
  })

  it.each([
    ['#0 GroupGenerator', '82', 50],
    ['#1 Coll[Int](1, 2)', '83020404020404', 62],
    ['#3 packed Boolean constants', '83020101010100', 58],
    ['#4 Tuple with HEIGHT', '86020402a3', 56],
    ['#14 collection of Tuple nodes', '830158860204020404', 64],
  ])('charges the JVM writer operations for %s', (_name, register, cost) => {
    const ctx = makeContext({ treeVersion: 3 })
    serializeCost({ tag: 'SBox' }, { kind: 'Box', value: box(register) }, ctx)
    expect(ctx.jitCost).toBe(cost)
  })

  it.each([[0, 59], [3, 61]])('charges Upcast(Const) at tree version %i', (treeVersion, cost) => {
    const ctx = makeContext({ treeVersion })
    // Tuple register from transaction/v6/evaluated-values-spend #51-58.
    serializeCost({ tag: 'SBox' }, { kind: 'Box', value: box('860204027e040205') }, ctx)
    expect(ctx.jitCost).toBe(cost)
  })
})
