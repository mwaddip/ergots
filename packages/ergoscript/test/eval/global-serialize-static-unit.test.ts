/**
 * `Global.serialize` writes an argument using its static SType. In the JVM,
 * the SUnit data-writer arm emits no bytes and does not inspect the runtime
 * value (`CoreDataSerializer.scala:23` at sigma-state v6.0.7). These cases
 * keep that rule pinned at every nesting shape exercised by SANTA.
 */
import { describe, expect, it } from 'vitest'

import { evaluateWith } from '../../src/eval/evaluate'
import { makeContext } from '../../src/eval/eval-context'
import type { SValue } from '../../src/mir/types'
import { hexToBytes, parseParsedTree, specColl } from '../_helpers'

interface StaticUnitCase {
  name: string
  treeHex: string
  expectedHex: string
  expectedCost: number
}

const CASES: StaticUnitCase[] = [
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-top-Unit-bad-a3#1`: tree below; JVM value bytes `` at cost 39.
  {
    name: 'A-top-Unit-bad-a3#1',
    treeHex: '0b0bdc6a03dd01950100620402',
    expectedHex: '',
    expectedCost: 39,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-pair-first-Unit-bad-a3#3`: tree below; JVM value bytes `02` at cost 42.
  {
    name: 'A-pair-first-Unit-bad-a3#3',
    treeHex: '0b0edc6a03dd019501004c6202580202',
    expectedHex: '02',
    expectedCost: 42,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-pair-second-Unit-bad-a3#5`: tree below; JVM value bytes `02` at cost 42.
  {
    name: 'A-pair-second-Unit-bad-a3#5',
    treeHex: '0b0edc6a03dd01950100406202580202',
    expectedHex: '02',
    expectedCost: 42,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-coll-of-triples-0-Unit-bad-a3#7`: tree below; JVM value bytes
  // `0202020202` at cost 54.
  {
    name: 'A-coll-of-triples-0-Unit-bad-a3#7',
    treeHex: '0b1edc6a03dd019501000c4862040502020202020c4804040502020202020202',
    expectedHex: '0202020202',
    expectedCost: 54,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-coll-of-triples-1-Unit-bad-a3#9`: tree below; JVM value bytes
  // `0202020202` at cost 54.
  {
    name: 'A-coll-of-triples-1-Unit-bad-a3#9',
    treeHex: '0b1edc6a03dd019501000c4804620502020202020c4804040502020202020202',
    expectedHex: '0202020202',
    expectedCost: 54,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-coll-of-triples-2-Unit-bad-a3#11`: tree below; JVM value bytes
  // `0202020202` at cost 54.
  {
    name: 'A-coll-of-triples-2-Unit-bad-a3#11',
    treeHex: '0b1edc6a03dd019501000c4804056202020202020c4804050402020202020202',
    expectedHex: '0202020202',
    expectedCost: 54,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-coll-of-quads-after-bytes-Unit-bad-a3#13`: tree below; JVM value bytes
  // are the expected hex below at cost 166.
  {
    name: 'A-coll-of-quads-after-bytes-Unit-bad-a3#13',
    treeHex:
      '0bec01dc6a03dd019501000c540e04056202320101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101020232010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010102020c540e04050402320101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101020202320101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101020202',
    expectedHex:
      '0232010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010102023201010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010101010202',
    expectedCost: 166,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-option-Unit-bad-a3#15`: tree below; JVM value bytes `01` at cost 40.
  {
    name: 'A-option-Unit-bad-a3#15',
    treeHex: '0b0edc6a03dd01950100246201280102',
    expectedHex: '01',
    expectedCost: 40,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-pair-in-pair-Unit-bad-a3#17`: tree below; JVM value bytes `0202` at cost 45.
  {
    name: 'A-pair-in-pair-Unit-bad-a3#17',
    treeHex: '0b13dc6a03dd019501004041620202404104020202',
    expectedHex: '0202',
    expectedCost: 45,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-option-of-triple-Unit-bad-a3#19`: tree below; JVM value bytes `010202`
  // at cost 46.
  {
    name: 'A-option-of-triple-Unit-bad-a3#19',
    treeHex: '0b19dc6a03dd019501002448040562010202244804050401020202',
    expectedHex: '010202',
    expectedCost: 46,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-coll-of-pairs-3-Unit-bad-a3#21`: tree below; JVM value bytes `03020202`
  // at cost 51.
  {
    name: 'A-coll-of-pairs-3-Unit-bad-a3#21',
    treeHex: '0b18dc6a03dd019501000c4062030202020c5803020202020202',
    expectedHex: '03020202',
    expectedCost: 51,
  },
  // SANTA 889e518, eval/v6/authored/Global.serialize_runtime_class.json,
  // `A-coll-of-triple-in-triple-Unit-bad-a3#23`: tree below; JVM value bytes
  // `020202020202020202` at cost 66.
  {
    name: 'A-coll-of-triple-in-triple-Unit-bad-a3#23',
    treeHex: '0b2cdc6a03dd019501000c480448050462050202020202020202020c480448050404050202020202020202020202',
    expectedHex: '020202020202020202',
    expectedCost: 66,
  },
]

/**
 * Build the specialized byte collection returned by `Colls.fromArray` after
 * `DataSerializer.serialize` (`methods.scala:1982-1983` at sigma-state v6.0.7).
 */
function expectedByteColl(hex: string): SValue {
  const items: SValue[] = Array.from(hexToBytes(hex), (byte) => ({
    kind: 'Byte',
    value: byte > 0x7f ? byte - 0x100 : byte,
  }))
  return specColl({ tag: 'SByte' }, items)
}

describe('Global.serialize uses static SUnit slots without runtime-class casts', () => {
  it.each(CASES)('$name', ({ treeHex, expectedHex, expectedCost }) => {
    const tree = parseParsedTree(hexToBytes(treeHex))
    const ctx = makeContext({})

    expect(evaluateWith(tree, ctx)).toEqual(expectedByteColl(expectedHex))
    expect(ctx.jitCost).toBe(expectedCost)
  })
})
