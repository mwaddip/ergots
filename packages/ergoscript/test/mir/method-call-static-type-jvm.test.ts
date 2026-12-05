import { describe, expect, it } from 'vitest'
import { ByteReader } from '@ergots/scorex'
import { evaluate } from '../../src/eval/evaluate'
import { EvalError } from '../../src/eval/eval-context'
import { recordedCallType } from '../../src/mir/expr-tpe'
import { ExprTpeError } from '../../src/mir/expr-tpe-error'
import { methodSignature, resolvePropertyCallType } from '../../src/mir/method-signatures'
import { isUnparsedTree } from '../../src/mir/types'
import { ErgoTreeParseError, parseTree } from '../../src/wire/ergo-tree'
import { ExprParseError } from '../../src/wire/errors'
import { jvmMethodTable } from '../../src/wire/jvm-method-table'
import { parseSValue } from '../../src/wire/parse-svalue'
import { captureEvalError, hexToBytes } from '../_helpers'
import { EQ, If, MC, bool, int, long, treeBytes } from '../_helpers/mir-build'

function captureThrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  throw new Error('expected function to throw')
}

describe('JVM method-call static types', () => {
  it('catalogs the exact 199 method pairs accepted by the JVM v6.0.7 lookup table in both directions', () => {
    const v3Pairs = new Set<string>()
    for (const [typeId, methodIds] of jvmMethodTable(3)) {
      for (const methodId of methodIds) {
        v3Pairs.add(`${typeId}:${methodId}`)
      }
    }
    expect(v3Pairs.size).toBe(199)

    let catalogCount = 0
    for (let typeId = 0; typeId <= 255; typeId++) {
      for (let methodId = 0; methodId <= 255; methodId++) {
        const key = `${typeId}:${methodId}`
        const sig = methodSignature(typeId, methodId)
        if (sig !== undefined) {
          catalogCount++
          expect(v3Pairs.has(key), `unexpected extra catalog entry ${key}`).toBe(true)
        } else {
          expect(v3Pairs.has(key), `missing static signature for ${key}`).toBe(false)
        }
      }
    }
    expect(catalogCount).toBe(199)

    for (const [typeId, methodIds] of jvmMethodTable(0)) {
      for (const methodId of methodIds) {
        expect(v3Pairs.has(`${typeId}:${methodId}`), `pre-v3 pair ${typeId}:${methodId} outside v3 table`).toBe(true)
      }
    }
  })

  it('rejects a missing receiver in resolvePropertyCallType when the signature has no explicit type arguments', () => {
    const sig = methodSignature(101, 1)!
    expect(() => resolvePropertyCallType(sig, undefined, {})).toThrow(
      'receiver type is required'
    )
  })

  it('uses the JVM T and R names for SOption.map', () => {
    expect(methodSignature(36, 7)).toEqual({
      tDom: [
        { tag: 'SOption', elem: { tag: 'STypeVar', name: 'T' } },
        {
          tag: 'SFunc',
          args: [{ tag: 'STypeVar', name: 'T' }],
          result: { tag: 'STypeVar', name: 'R' },
          tpeParams: [],
        },
      ],
      tRange: { tag: 'SOption', elem: { tag: 'STypeVar', name: 'R' } },
      tpeParams: [{ name: 'T' }, { name: 'R' }],
    })
  })

  it('types SContext.dataInputs as Coll[Box]', () => {
    expect(methodSignature(101, 1)?.tRange).toEqual({
      tag: 'SColl',
      elem: { tag: 'SBox' },
    })
  })
})

describe('numeric v6 owner-type specialization (methods.scala:232-249)', () => {
  // Derived from sigma-state v6.0.7 methods.scala:232-249 and SigmaBuilder.scala:686-693,757-763:
  // SInt numeric v6 methods carry concrete SInt range even when unification fails on mismatched widths.
  function parseDeadEqCallType(bytes: Uint8Array) {
    const tree = parseTree(bytes, { activatedVersion: 3 })
    expect(isUnparsedTree(tree)).toBe(false)
    if (isUnparsedTree(tree)) throw new Error('unexpected unparsed tree')
    expect(tree.body.tag).toBe('If')
    if (tree.body.tag !== 'If') throw new Error('expected If')
    expect(tree.body.falseBranch.tag).toBe('BinOp')
    if (tree.body.falseBranch.tag !== 'BinOp') throw new Error('expected BinOp')
    return recordedCallType(tree.body.falseBranch.left)
  }

  it('Int.bitwiseOr(Int, Long) == Int parses with recorded call type SInt', () => {
    const bytes = treeBytes(If(bool(true), bool(true), EQ(MC(4, 9, int(1), [long(1n)]), int(1))), 0x0b)
    expect(parseDeadEqCallType(bytes)).toEqual({ tag: 'SInt' })
  })

  it('Int.shiftLeft(Int, Long) == Int parses with recorded call type SInt', () => {
    const bytes = treeBytes(If(bool(true), bool(true), EQ(MC(4, 12, int(1), [long(1n)]), int(1))), 0x0b)
    expect(parseDeadEqCallType(bytes)).toEqual({ tag: 'SInt' })
  })

  it('Int.bitwiseOr(Long, Long) == Int keeps concrete SInt range when unification fails', () => {
    const bytes = treeBytes(If(bool(true), bool(true), EQ(MC(4, 9, long(1n), [long(1n)]), int(1))), 0x0b)
    expect(parseDeadEqCallType(bytes)).toEqual({ tag: 'SInt' })
  })

  it('Int.bitwiseOr(Int, Long) == Long rejects at parse with relation-operand-type-mismatch', () => {
    const bytes = treeBytes(If(bool(true), bool(true), EQ(MC(4, 9, int(1), [long(1n)]), long(1n))), 0x0b)
    const err = captureThrown(() => parseTree(bytes, { activatedVersion: 3 }))
    expect(err).toBeInstanceOf(ExprParseError)
    expect((err as ExprParseError).code).toBe('relation-operand-type-mismatch')
  })

  it('Int.bitwiseOr(Long, Long) == Long rejects at parse with relation-operand-type-mismatch', () => {
    const bytes = treeBytes(If(bool(true), bool(true), EQ(MC(4, 9, long(1n), [long(1n)]), long(1n))), 0x0b)
    const err = captureThrown(() => parseTree(bytes, { activatedVersion: 3 }))
    expect(err).toBeInstanceOf(ExprParseError)
    expect((err as ExprParseError).code).toBe('relation-operand-type-mismatch')
  })
})

describe('SANTA method-call static-type regressions at 889e518', () => {
  it('rejects a repeated explicit substitution that breaks a nested type parameter', () => {
    // vectors/eval/v6/authored/MethodCall.static_type_substitution_v6.json
    // entry rows1-getReg-T-Int-Int#0. The JVM errors while parsing these exact bytes.
    const bytes = hexToBytes(
      '0b659501010101d801d664dc631363c0843d0008cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179800000000000000000000000000000000000000000000000000000000000000000000000001040870010404016701540100'
    )
    const err = captureThrown(() => parseTree(bytes, { activatedVersion: 3 }))
    expect(err).toBeInstanceOf(ExprTpeError)
    expect((err as ExprTpeError).code).toBe('type-subst-invalid-tpe-param')
  })

  it('rejects SCollection.patch Plus evaluation when T is not the declared IV variable', () => {
    // vectors/eval/v5/authored/Coll.method_type_variable_names.json
    // entry patch-plus-t-int-errored#0. Parses with unspecialized Coll[IV], then ArithOp.impls(STypeVar) fails at eval.
    const bytes = hexToBytes(
      '009ab2dc0c13950100b283000c67015404000010030602040304001002060204020400000402'
    )
    const tree = parseTree(bytes, { activatedVersion: 2 })
    const err = captureEvalError(() => evaluate(tree, { activatedScriptVersion: 2 }))
    expect(err).toBeInstanceOf(EvalError)
    expect(err.code).toBe('bin-op-not-numeric')
  })

  it('rejects SOption.map Plus evaluation when IV is not the declared T variable', () => {
    // vectors/eval/v5/authored/Option.method_type_variable_names.json
    // entry map-plus-iv-errored#1. Parses with unspecialized Option[R], then ArithOp.impls(STypeVar) fails at eval.
    const bytes = hexToBytes(
      '009ae4dc2407950100b283002467024956040000e3010401d9010104040e0402'
    )
    const tree = parseTree(bytes, { activatedVersion: 2 })
    const err = captureEvalError(() =>
      evaluate(tree, {
        activatedScriptVersion: 2,
        extension: { values: { 1: { tpe: { tag: 'SInt' }, value: { kind: 'Int', value: 0 } } } },
      })
    )
    expect(err).toBeInstanceOf(EvalError)
    expect(err.code).toBe('bin-op-not-numeric')
  })

  it('keeps an unspecialized Option R distinct from a collection IV', () => {
    // vectors/eval/v6/authored/MethodCall.unspecialised_call_names_v6.json
    // entry parse-rows-nested2-arg-eq-Opt-R-getOrElse-7-C-updated-0-x-#689.
    // The JVM errors while parsing these exact bytes.
    const bytes = hexToBytes(
      '0b379501010101d801d66493dc0c141003060204020400dc2404950100b2830024670152040000dc6a09dd0104020401040e10030602040100'
    )
    const err = captureThrown(() => parseTree(bytes, { activatedVersion: 3 }))
    expect(err).toBeInstanceOf(ExprParseError)
    expect((err as ExprParseError).code).toBe('relation-operand-type-mismatch')
  })

  it('rejects an unsized box whose CONTEXT.dataInputs root is Coll[Box]', () => {
    // vectors/wire/v6/authored/Box.tree_root_forms.json
    // entry box-context-datainputs-root-reject#2. The JVM rejects these exact bytes.
    const bytes = hexToBytes(
      'c0843d00db6501fe0100001d823ee9ea823cc80232a19181efad41d66849c33ed5d0d6c5750b8d60f1d66400'
    )
    const reader = new ByteReader(bytes)
    reader.activatedVersion = 3
    const err = captureThrown(() => parseSValue({ tag: 'SBox' }, 3, reader, new Map()))
    expect(err).toBeInstanceOf(ErgoTreeParseError)
    expect((err as ErgoTreeParseError).code).toBe('soft-fork-without-size-bit')
    expect((err as ErgoTreeParseError).cause).toBeInstanceOf(ErgoTreeParseError)
    expect(((err as ErgoTreeParseError).cause as ErgoTreeParseError).code).toBe('root-not-sigma-prop')
  })
})
