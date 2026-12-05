import { describe, expect, it } from 'vitest'
import { evaluateWith } from '../../src/eval/evaluate'
import { makeContext } from '../../src/eval/eval-context'
import { parseTree } from '../../src/wire/ergo-tree'
import { captureEvalError, hexToBytes } from '../_helpers'

describe('ArithOp.division_overflow (SANTA 889e518)', () => {
  // SANTA 889e518, eval/v6/authored/ArithOp.division_overflow.json:
  // fixed-width MIN / -1 wraps to MIN at cost 25 (ExactIntegral.scala:18-31,36-144).
  it.each([
    ['int-min-div-minus-one-v3-accept#2', '0b0e9d04ffffffffffffffffff010401', 'Int', -2147483648],
    ['int-min-div-minus-one-v0-accept#3', '009d04ffffffffffffffffff010401', 'Int', -2147483648],
    ['long-min-div-minus-one-v3-accept#6', '0b0e9d05ffffffffffffffffff010501', 'Long', -9223372036854775808n],
    ['long-min-div-minus-one-v0-accept#7', '009d05ffffffffffffffffff010501', 'Long', -9223372036854775808n],
    ['byte-min-div-minus-one-v3-accept#10', '0b059d028002ff', 'Byte', -128],
    ['byte-min-div-minus-one-v0-accept#11', '009d028002ff', 'Byte', -128],
    ['short-min-div-minus-one-v3-accept#14', '0b079d03ffff030301', 'Short', -32768],
    ['short-min-div-minus-one-v0-accept#15', '009d03ffff030301', 'Short', -32768],
  ])('%s wraps MIN / -1 to MIN at cost 25', (_entry, hex, kind, value) => {
    const tree = parseTree(hexToBytes(hex), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind, value })
    expect(ctx.jitCost).toBe(25)
  })

  // Modulo controls: MIN % -1 == 0 at cost 25 across fixed widths.
  it.each([
    ['int-min-rem-minus-one-v3-accept#4', '0b0e9e04ffffffffffffffffff010401', 'Int', 0],
    ['long-min-rem-minus-one-v3-accept#8', '0b0e9e05ffffffffffffffffff010501', 'Long', 0n],
    ['byte-min-rem-minus-one-v3-accept#12', '0b059e028002ff', 'Byte', 0],
    ['short-min-rem-minus-one-v3-accept#16', '0b079e03ffff030301', 'Short', 0],
  ])('%s returns 0 at cost 25', (_entry, hex, kind, value) => {
    const tree = parseTree(hexToBytes(hex), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(evaluateWith(tree, ctx)).toEqual({ kind, value })
    expect(ctx.jitCost).toBe(25)
  })

  // Divide-by-zero control: int-div-by-zero-v3-errored#18.
  it('int-div-by-zero-v3-errored#18 throws arith-divide-by-zero', () => {
    const tree = parseTree(hexToBytes('0b059d040e0400'), { activatedVersion: 3 })
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('arith-divide-by-zero')
  })
})

describe('BigInt.range_check_tree_version (SANTA 889e518)', () => {
  // SANTA 889e518, eval/v6/authored/BigInt.range_check_tree_version.json,
  // min-div-minus-one-v3-errored#2: BigInt MIN / -1 overflows signed 256-bit
  // range at tree v3 (CBigInt.scala:18-20,45).
  it('min-div-minus-one-v3-errored#2 throws arith-overflow', () => {
    const tree = parseTree(
      hexToBytes('0b269d062080000000000000000000000000000000000000000000000000000000000000000601ff'),
      { activatedVersion: 3 },
    )
    const ctx = makeContext({ activatedScriptVersion: 3 })
    expect(captureEvalError(() => evaluateWith(tree, ctx)).code).toBe('arith-overflow')
  })
})
