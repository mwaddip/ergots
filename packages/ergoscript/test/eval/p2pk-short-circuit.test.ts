/**
 * P2PK SigmaProp-constant cost split between `evaluateWith` and `reduceWith`.
 *
 * - `evaluateWith` mirrors JVM `CErgoTreeEvaluator.eval` (`CErgoTreeEvaluator.scala:556-590`):
 *   a bare `Const(SSigmaProp, _)` charges 5 JitCost (`values.scala:380`) and a
 *   non-deserialize segregated `ConstPlaceholder(SSigmaProp)` charges 1 JitCost
 *   (`values.scala:421`).
 * - `reduceWith` mirrors JVM `Interpreter.fullReduction` (`Interpreter.scala:210-217`):
 *   either form takes the `SigmaPropConstant` fast path and charges 50 JitCost
 *   (5 block cost).
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseTree } from '../../src/wire/ergo-tree'
import { evaluate, evaluateWith, reduceWith } from '../../src/eval/evaluate'
import { EvalError, makeContext } from '../../src/eval/eval-context'
import { hexToBytes, hydrateSValue } from '../_helpers'

interface P2pkEntry {
  name: string
  tree_bytes_hex: string
  opts_json: Record<string, unknown>
  expected_value_json: unknown
  expected_cost: number
}

interface P2pkFixture {
  description: string
  entries: P2pkEntry[]
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturePath = join(__dirname, '../fixtures/eval/p2pk-short-circuit.json')
const fixture: P2pkFixture = JSON.parse(readFileSync(fixturePath, 'utf-8'))

const G_HEX = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const SEGREGATED_P2PK_HEX = `100108cd${G_HEX}7300`

describe('P2PK SigmaProp-constant cost (evaluate / evaluateWith vs reduceWith)', () => {
  for (const entry of fixture.entries) {
    it(`${entry.name}: evaluate/evaluateWith charge 5, reduceWith charges 50`, () => {
      const tree = parseTree(hexToBytes(entry.tree_bytes_hex))
      const expected = hydrateSValue(entry.expected_value_json)

      expect(evaluate(tree)).toEqual(expected)

      const evalCtx = makeContext({})
      const evalValue = evaluateWith(tree, evalCtx)
      expect(evalValue).toEqual(expected)
      expect(evalCtx.jitCost).toBe(entry.expected_cost)
      expect(evalCtx.jitCost).toBe(5)

      const reduceCtx = makeContext({})
      const reduceValue = reduceWith(tree, reduceCtx)
      expect(reduceValue).toEqual(expected)
      expect(reduceCtx.jitCost).toBe(50)
    })

    it(`${entry.name}: evaluateWith enforces exact jitCostLimit 5 boundary`, () => {
      const tree = parseTree(hexToBytes(entry.tree_bytes_hex))

      const tight = makeContext({ jitCostLimit: 4 })
      let err: unknown
      try { evaluateWith(tree, tight) } catch (e) { err = e }
      expect(err).toBeInstanceOf(EvalError)
      expect((err as EvalError).code).toBe('cost-limit-exceeded')
      expect(tight.jitCost).toBe(5)

      const exact = makeContext({ jitCostLimit: 5 })
      expect(evaluateWith(tree, exact).kind).toBe('SigmaProp')
      expect(exact.jitCost).toBe(5)
    })
  }

  it('segregated ConstPlaceholder(SSigmaProp): evaluate/evaluateWith charge 1, reduceWith charges 50', () => {
    const tree = parseTree(hexToBytes(SEGREGATED_P2PK_HEX))
    if ('error' in tree) throw new Error('expected parsed tree')
    const expected = { kind: 'SigmaProp', value: { tag: 'ProveDlog', h: hexToBytes(G_HEX) } }

    expect(evaluate(tree)).toEqual(expected)

    const evalCtx = makeContext({ constants: tree.constants })
    expect(evaluateWith(tree, evalCtx)).toEqual(expected)
    expect(evalCtx.jitCost).toBe(1)

    const reduceCtx = makeContext({ constants: tree.constants })
    expect(reduceWith(tree, reduceCtx)).toEqual(expected)
    expect(reduceCtx.jitCost).toBe(50)

    const zeroLimit = makeContext({ constants: tree.constants, jitCostLimit: 0 })
    let err: unknown
    try { evaluateWith(tree, zeroLimit) } catch (e) { err = e }
    expect(err).toBeInstanceOf(EvalError)
    expect((err as EvalError).code).toBe('cost-limit-exceeded')
    expect(zeroLimit.jitCost).toBe(1)

    const exactLimit = makeContext({ constants: tree.constants, jitCostLimit: 1 })
    expect(evaluateWith(tree, exactLimit)).toEqual(expected)
    expect(exactLimit.jitCost).toBe(1)
  })
})
