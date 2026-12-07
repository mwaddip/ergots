import { describe, expect, test } from 'vitest'
import { captureEvalError } from '../_helpers'
import {
  avlTreeDataToConfig,
  buildSingleLookupOp,
  withUpdatedDigest,
  extractBytes,
  bindCollItem,
  expectEntryPair,
} from '../../src/eval/_avltree-adapter'
import { EvalError } from '../../src/eval/eval-context'
import type { SValue, AvlTreeData } from '../../src/mir/types'

const sampleTree: AvlTreeData = {
  digest: new Uint8Array(33),
  treeFlags: 0x07,
  keyLength: 32,
  valueLengthOpt: 64,
}

const collOfBytes = (bytes: number[]): SValue => ({
  kind: 'Coll',
  elem: { tag: 'SByte' },
  items: bytes.map(b => ({ kind: 'Byte', value: b >= 128 ? b - 256 : b })),
})

describe('avlTreeDataToConfig', () => {
  test('projects keyLength + valueLengthOpt; ignores other fields', () => {
    expect(avlTreeDataToConfig(sampleTree)).toEqual({ keyLength: 32, valueLengthOpt: 64 })
  })

  test('preserves null valueLengthOpt', () => {
    expect(avlTreeDataToConfig({ ...sampleTree, valueLengthOpt: null }))
      .toEqual({ keyLength: 32, valueLengthOpt: null })
  })
})

describe('buildSingleLookupOp', () => {
  test('1-element Lookup array', () => {
    const key = new Uint8Array([0xAA, 0xBB])
    expect(buildSingleLookupOp(key)).toEqual([{ tag: 'Lookup', key }])
  })
})

describe('withUpdatedDigest', () => {
  test('returns new tree with new digest; other fields unchanged', () => {
    const newDigest = Uint8Array.from({ length: 33 }, (_, i) => i + 1)
    const result = withUpdatedDigest(sampleTree, newDigest)
    expect(result.digest).toEqual(newDigest)
    expect(result.treeFlags).toBe(sampleTree.treeFlags)
    expect(result.keyLength).toBe(sampleTree.keyLength)
    expect(result.valueLengthOpt).toBe(sampleTree.valueLengthOpt)
    expect(result).not.toBe(sampleTree)
  })

  test('preserves null valueLengthOpt', () => {
    const newDigest = new Uint8Array(33)
    const tree: AvlTreeData = { ...sampleTree, valueLengthOpt: null }
    const result = withUpdatedDigest(tree, newDigest)
    expect(result.valueLengthOpt).toBeNull()
  })
})

describe('extractBytes', () => {
  test('extracts bytes from Coll[Byte]', () => {
    expect(extractBytes(collOfBytes([0, 127, 255]))).toEqual(new Uint8Array([0, 127, 255]))
  })

  test('handles negative i8 values (sign-extended)', () => {
    const v: SValue = { kind: 'Coll', elem: { tag: 'SByte' }, items: [{ kind: 'Byte', value: -1 }] }
    expect(extractBytes(v)).toEqual(new Uint8Array([255]))
  })

  test('throws on non-Coll input', () => {
    expect(() => extractBytes({ kind: 'Int', value: 42 })).toThrow(EvalError)
  })

  test('throws on non-Byte item kind', () => {
    const bad: SValue = { kind: 'Coll', elem: { tag: 'SByte' }, items: [{ kind: 'Int', value: 42 }] }
    expect(() => extractBytes(bad)).toThrow(EvalError)
  })

  test('empty Coll returns empty Uint8Array', () => {
    expect(extractBytes({ kind: 'Coll', elem: { tag: 'SByte' }, items: [] })).toEqual(new Uint8Array(0))
  })
})

describe('bindCollItem and expectEntryPair', () => {
  test('rejects non-Coll and non-pair entries with coll-class-cast', () => {
    expect(captureEvalError(() => bindCollItem({ kind: 'Boolean', value: false })).code).toBe('coll-class-cast')
    expect(captureEvalError(() => expectEntryPair({ kind: 'Boolean', value: true }, 0)).code).toBe('coll-class-cast')
    expect(captureEvalError(() => expectEntryPair({ kind: 'Tuple', items: [collOfBytes([1])] }, 0)).code).toBe('coll-class-cast')
    const [k, v] = expectEntryPair({ kind: 'Tuple', items: [collOfBytes([1]), collOfBytes([10])] }, 0)
    expect(extractBytes(k)).toEqual(new Uint8Array([1]))
    expect(extractBytes(v)).toEqual(new Uint8Array([10]))
  })
})
