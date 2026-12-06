/**
 * DeserializeContext arm: fixture-driven evaluation tests.
 *
 * `substituteDeserialize` runs as a bottom-up tree rewrite before `evalExpr`
 * (the Deserialize* eval arms throw `'deserialize-not-substituted'` when a
 * live node survives substitution). Under `evaluateWith`, a substituted
 * `Const(SSigmaProp, _)` body (`dc_const_sigmaprop_inner`) evaluates through
 * `evalConst` at 5 JitCost (`values.scala:380`).
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { evaluateWith } from '../../src/eval/evaluate'
import { makeContext } from '../../src/eval/eval-context'
import { captureEvalError, hexToBytes, hydrateSValue, rehydrateEvalOpts, parseParsedTree as parseTree } from '../_helpers'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const fixturePath = path.join(__dirname, '../fixtures/eval/deserialize-context.json')

interface EvalFixture {
  name: string
  tree_bytes_hex: string
  opts_json: Record<string, unknown>
  expected_value_json: { kind: string; value?: unknown } | null
  expected_cost: number
  expected_error: string | null
  expected_error_code: string | null
}

const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
  corpus: string
  entries: EvalFixture[]
}

describe('DeserializeContext arm — fixture-driven', () => {
  for (const entry of fixture.entries) {
    it(`${entry.name}: ${entry.expected_error_code ?? 'value + cost'}`, () => {
      const tree = parseTree(hexToBytes(entry.tree_bytes_hex))
      const ctx = makeContext({
        ...rehydrateEvalOpts(entry.opts_json),
        // evaluateWith does NOT auto-default constants from tree; supply explicitly.
        constants: tree.constants,
        treeVersion: tree.header.version,
      })
      if (entry.expected_error_code !== null) {
        const err = captureEvalError(() => evaluateWith(tree, ctx))
        expect(err.code).toBe(entry.expected_error_code)
        if (entry.expected_error !== null) {
          expect(err.message).toContain(entry.expected_error)
        }
      } else {
        const value = evaluateWith(tree, ctx)
        expect(value).toEqual(hydrateSValue(entry.expected_value_json))
        expect(ctx.jitCost).toBe(entry.expected_cost)
      }
    })
  }
})
