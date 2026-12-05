/**
 * Self context-extension runtime type conversion in `validateStateful`.
 *
 * `ErgoLikeContext.toSigmaContext` (ErgoLikeContext.scala:158-162) converts each
 * self-extension value's `SType` via `Evaluation.stypeToRType`, and is called only
 * from `CErgoTreeEvaluator.eval` (CErgoTreeEvaluator.scala:563). `Interpreter.fullReduction`
 * short-circuits `SigmaPropConstant` (including P2PK) before building a sigma context
 * (Interpreter.scala:210-217), so an input carrying a wire-valid Constant extension with
 * an unconvertible `SType` (e.g. empty `Coll[(Int, Int, T)]`) is accepted on a
 * `SigmaPropConstant` guard and rejected on a non-trivial script.
 *
 * Source-derived from sigma-state 6.0.7 (`ErgoLikeContext.scala:158-162`,
 * `CErgoTreeEvaluator.scala:563`, `Interpreter.scala:210-217`,
 * `TypeSerializer.scala:38-95`). The SANTA `evaluated-values-spend.json` entries
 * `c2-ext-coll-of-func-reject#34` and `c2-ext-coll-of-func-one-arg-accept#35` @
 * `889e518` encode `0x83` (`ConcreteCollection`) extension expressions, which
 * `parseContextExtension` rejects at parse (`facts/transaction.md`, "Residual —
 * opcode-form values") before reaching `validateStateful`.
 */
import { describe, expect, it } from 'vitest'
import { EvalError, serializeTree } from '@ergots/ergoscript'
import type { ContextExtension, ErgoBox, SType } from '@ergots/ergoscript'
import { computeBoxId, validateStateful } from '../../src/validate/stateful'
import type { ErgoLikeTransaction, StatefulDeps } from '../../src/index.ts'
import { listStatefulFixtures, loadStatefulFixtureAsDeps } from './_load'

const TRUE_PROP_TREE_BYTES = serializeTree({
  header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
  constantTypes: [],
  constants: [],
  body: { tag: 'Const', tpe: { tag: 'SSigmaProp' }, value: { kind: 'SigmaProp', value: { tag: 'TrivialProp', value: true } } },
})

const NON_TRIVIAL_TRUE_TREE_BYTES = serializeTree({
  header: { version: 0, hasSize: false, constantSegregation: false, rawHeader: 0x00 },
  constantTypes: [],
  constants: [],
  body: {
    tag: 'BoolToSigmaProp',
    input: { tag: 'Const', tpe: { tag: 'SBoolean' }, value: { kind: 'Boolean', value: true } },
  },
})

const UNCONVERTIBLE_ELEM: SType = {
  tag: 'STuple',
  items: [{ tag: 'SInt' }, { tag: 'SInt' }, { tag: 'STypeVar', name: 'T' }],
}
const UNCONVERTIBLE_TPE: SType = { tag: 'SColl', elem: UNCONVERTIBLE_ELEM }

const UNCONVERTIBLE_EXTENSION: ContextExtension = {
  values: new Map([
    [1, {
      tpe: UNCONVERTIBLE_TPE,
      value: { kind: 'Coll', elem: UNCONVERTIBLE_ELEM, items: [] },
    }],
  ]),
}

function buildTx(ergoTreeBytes: Uint8Array): { tx: ErgoLikeTransaction; deps: StatefulDeps } {
  const { deps: base } = loadStatefulFixtureAsDeps(listStatefulFixtures()[0]!)
  const contextExtension = UNCONVERTIBLE_EXTENSION
  const inputBox: ErgoBox = {
    value: 50_000_000n,
    ergoTreeBytes,
    creationHeight: base.stateContext.preHeader.height - 10,
    tokens: [],
    registers: {},
    txId: new Uint8Array(32).fill(0x22),
    index: 0,
  }
  const tx: ErgoLikeTransaction = {
    inputs: [{
      boxId: computeBoxId(inputBox),
      spendingProof: { proofBytes: new Uint8Array(0), contextExtension },
    }],
    dataInputs: [],
    outputCandidates: [{
      value: 50_000_000n,
      ergoTreeBytes: TRUE_PROP_TREE_BYTES,
      creationHeight: base.stateContext.preHeader.height,
      tokens: [],
      registers: {},
    }],
  }
  const stateContext: StatefulDeps['stateContext'] = {
    ...base.stateContext,
    parameters: { ...base.stateContext.parameters, blockVersion: 4 },
  }
  return { tx, deps: { inputBoxes: [inputBox], dataInputBoxes: [], stateContext } }
}

describe('validateStateful self-extension runtime type conversion', () => {
  it('accepts an unconvertible self-extension on a SigmaPropConstant guard (source-derived)', () => {
    const { tx, deps } = buildTx(TRUE_PROP_TREE_BYTES)
    expect(validateStateful(tx, deps)).toBeGreaterThan(0)
  })

  it('rejects the same self-extension on a non-trivial script with unsupported-value-type (source-derived)', () => {
    const { tx, deps } = buildTx(NON_TRIVIAL_TRUE_TREE_BYTES)
    let caught: unknown
    try {
      validateStateful(tx, deps)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EvalError)
    expect((caught as EvalError).code).toBe('unsupported-value-type')
  })
})
