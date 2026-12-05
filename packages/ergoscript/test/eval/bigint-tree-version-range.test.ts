/**
 * BigInt range checks follow sigma-state 6.0.7's CBigInt construction rules.
 * The focused rows below are copied from the JVM-blessed SANTA corpus at
 * commit 889e518. Each test carries one exact tree and one blessed outcome.
 */
import { describe, expect, it } from 'vitest'

import { rowMismatch } from '../conformance/_red-table'
import type { SantaEntry } from '../conformance/_santa'

const INPUT = { kind: 'Int', value: 0 } as const

function bigint(value: string): unknown {
  return { kind: 'BigInt', value }
}

function groupElement(bytes_hex: string): unknown {
  return { kind: 'GroupElement', bytes_hex }
}

function byteColl(hex: string): unknown {
  const items = Array.from({ length: hex.length / 2 }, (_, i) => {
    const unsigned = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return { kind: 'Byte', value: unsigned >= 0x80 ? unsigned - 0x100 : unsigned }
  })
  return { kind: 'Coll', elem: { tag: 'SByte' }, items }
}

function entry(
  name: string,
  tree_bytes_hex: string,
  activated: number,
  ergoTree: number,
  value: unknown,
  cost: number | null,
  error: string | null = null,
): SantaEntry {
  return {
    name,
    tree_bytes_hex,
    input: INPUT,
    version: { activated, ergoTree },
    expected: { value, cost, error },
  }
}

function expectJvmMatch(row: SantaEntry): void {
  expect(rowMismatch(row)).toBeNull()
}

describe('CBigInt result construction is gated by ErgoTree version', () => {
  it('accepts 2^255 from divide below tree version 3', () => {
    // SANTA vectors/eval/v6/authored/BigInt.range_check_tree_version.json,
    // min-div-minus-one-v0-accept#3 at 889e518. Bytes below return BigInt 2^255 at cost 35.
    expectJvmMatch(entry(
      'min-div-minus-one-v0-accept#3',
      '009d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819968'),
      35,
    ))
  })

  it('rejects 2^255 from the same divide at tree version 3', () => {
    // SANTA vectors/eval/v6/authored/BigInt.range_check_tree_version.json,
    // min-div-minus-one-v3-errored#2 at 889e518. Bytes below error.
    expectJvmMatch(entry(
      'min-div-minus-one-v3-errored#2',
      '0b269d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      3,
      null,
      null,
      'errored',
    ))
  })

  it('allows an out-of-range quotient to shrink through checked subtraction below v3', () => {
    // SANTA vectors/eval/v6/authored/BigInt.range_check_tree_version.json,
    // min-div-minus-one-minus-one-v0-accept#1 at 889e518. Bytes below return BigInt.MAX at cost 60.
    expectJvmMatch(entry(
      'min-div-minus-one-minus-one-v0-accept#1',
      '00999d062080000000000000000000000000000000000000000000000000000000000000000601ff060101',
      3,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
      60,
    ))
  })
})

describe('BigInt operations keep their operation-specific exact checks below v3', () => {
  it('rejects an out-of-range multiply result', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // b3-errored#2 at 889e518. Bytes below error because X * 1 stays 2^255.
    expectJvmMatch(entry(
      'b3-errored#2',
      '009c9d062080000000000000000000000000000000000000000000000000000000000000000601ff060101',
      2,
      0,
      null,
      null,
      'errored',
    ))
  })

  it('rejects an out-of-range addition result', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // b6-errored#5 at 889e518. Bytes below error because X + 0 stays 2^255.
    expectJvmMatch(entry(
      'b6-errored#5',
      '009a9d062080000000000000000000000000000000000000000000000000000000000000000601ff060100',
      2,
      0,
      null,
      null,
      'errored',
    ))
  })

  it('accepts negation when the wide input produces BigInt.MIN', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // b8-accept#7 at 889e518. Bytes below return BigInt.MIN at cost 65.
    expectJvmMatch(entry(
      'b8-accept#7',
      '00f09d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      2,
      0,
      bigint('-57896044618658097711785492504343953926634992332820282019728792003956564819968'),
      65,
    ))
  })

  it('allows max to return the wide value below v3', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // b10-accept#9 at 889e518. Bytes below return BigInt 2^255 at cost 50.
    expectJvmMatch(entry(
      'b10-accept#9',
      '00a29d062080000000000000000000000000000000000000000000000000000000000000000601ff060100',
      2,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819968'),
      50,
    ))
  })

  it('allows modulo to consume the wide operand below v3', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // b15-accept#14 at 889e518. Bytes below return BigInt 1 at cost 65.
    expectJvmMatch(entry(
      'b15-accept#14',
      '009e9d062080000000000000000000000000000000000000000000000000000000000000000601ff060107',
      2,
      0,
      bigint('1'),
      65,
    ))
  })
})

describe('wide pre-v3 BigInt values flow through composite values and bindings', () => {
  it('moves through a collection element', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // s1-accept#17 at 889e518. Bytes below return BigInt.MAX at cost 115.
    expectJvmMatch(entry(
      's1-accept#17',
      '0099b28301069d062080000000000000000000000000000000000000000000000000000000000000000601ff040000060101',
      2,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
      115,
    ))
  })

  it('moves through a tuple field', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // s2-accept#19 at 889e518. Bytes below return BigInt.MAX at cost 90.
    expectJvmMatch(entry(
      's2-accept#19',
      '00998c86029d062080000000000000000000000000000000000000000000000000000000000000000601ff040201060101',
      2,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
      90,
    ))
  })

  it('moves through a block binding', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // s3-accept#21 at 889e518. Bytes below return BigInt.MAX at cost 72.
    expectJvmMatch(entry(
      's3-accept#21',
      '00d801d6019d062080000000000000000000000000000000000000000000000000000000000000000601ff997201060101',
      2,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
      72,
    ))
  })

  it('moves through a lambda argument', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // s4-accept#23 at 889e518. Bytes below return BigInt.MAX at cost 105.
    expectJvmMatch(entry(
      's4-accept#23',
      '00dad9010106997201060101019d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      2,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
      105,
    ))
  })

  it('moves through a mapped collection result', () => {
    // SANTA vectors/eval/v5/authored/BigInt.out_of_range_below_v3.json,
    // s5-accept#25 at 889e518. Bytes below return BigInt.MAX at cost 151.
    expectJvmMatch(entry(
      's5-accept#25',
      '00b2ad8301069d062080000000000000000000000000000000000000000000000000000000000000000601ffd9010106997201060101040000',
      2,
      0,
      bigint('57896044618658097711785492504343953926634992332820282019728792003956564819967'),
      151,
    ))
  })
})

describe('SubstConstants checks a wide BigInt only when the constant writer uses it', () => {
  it('rejects a wide replacement selected for writing', () => {
    // SANTA vectors/eval/v6/authored/SubstConstants.wide_new_value.json,
    // x-at-position-0-errored#0 at 889e518. The constant writer rejects 2^255.
    expectJvmMatch(entry(
      'x-at-position-0-errored#0',
      '00740e0c1001060101d1939f827300821001008301069d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      0,
      null,
      null,
      'errored',
    ))
  })

  it('returns the original bytes for an out-of-range position', () => {
    // SANTA vectors/eval/v6/authored/SubstConstants.wide_new_value.json,
    // x-at-position-past-the-constants-accept#1 at 889e518. Bytes below return
    // 1001060101d1939f82730082 at cost 265.
    expectJvmMatch(entry(
      'x-at-position-past-the-constants-accept#1',
      '00740e0c1001060101d1939f8273008210010a8301069d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      0,
      byteColl('1001060101d1939f82730082'),
      265,
    ))
  })

  it('writes the first value when a position is selected twice', () => {
    // SANTA vectors/eval/v6/authored/SubstConstants.wide_new_value.json,
    // y-then-x-at-position-0-accept#3 at 889e518. Bytes below return
    // 10010601fad1939f82730082 at cost 300.
    expectJvmMatch(entry(
      'y-then-x-at-position-0-accept#3',
      '00740e0c1001060101d1939f82730082100200008302069d0601060601ff9d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      0,
      byteColl('10010601fad1939f82730082'),
      300,
    ))
  })
})

describe('GroupElement exponentiation accepts a wide exponent below v3', () => {
  const G_TO_2_255 = '02b23790a42be63e1b251ad6c94fdef07271ec0aada31db6c3e8bd32043f8be384'

  it('passes the wide exponent through SGroupElement.exp MethodCall', () => {
    // SANTA vectors/eval/v6/authored/GroupElement.exp_methodcall_wide_exponent.json,
    // x-exponent-v0-accept#0 at 889e518. Bytes below return G_TO_2_255 at cost 949.
    expectJvmMatch(entry(
      'x-exponent-v0-accept#0',
      '00dc070382019d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      0,
      groupElement(G_TO_2_255),
      949,
    ))
  })

  it('passes the wide exponent through the Exponentiate node', () => {
    // SANTA vectors/eval/v6/authored/GroupElement.exp_methodcall_wide_exponent.json,
    // x-exponent-node-v0-accept#4 at 889e518. Bytes below return G_TO_2_255 at cost 945.
    expectJvmMatch(entry(
      'x-exponent-node-v0-accept#4',
      '009f829d062080000000000000000000000000000000000000000000000000000000000000000601ff',
      3,
      0,
      groupElement(G_TO_2_255),
      945,
    ))
  })
})
