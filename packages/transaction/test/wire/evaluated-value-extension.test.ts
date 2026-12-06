import { ByteReader } from '@ergots/scorex'
import { describe, expect, it } from 'vitest'
import { parseTransaction, serializeTransaction } from '../../src/wire/transaction'
import { signingMessage } from '../../src/wire/signing-message'
import { parseContextExtension } from '../../src/wire/input'
import { registerNodesEqual, storageRentVerdict } from '../../src/validate/storage-rent'
import { hexToBytes } from '../_helpers'

// SANTA wire/v5 and wire/v6 Transaction.extension_evaluated_values.json at 16d486b.
const prefix = '0100a19de1b5fa998df5a48630a611180690abad5270c33f23a79baba2f8840d71000100'
const suffix = '000001c0843d0008d3010000'
const bytes = (value: string) => hexToBytes(prefix + value + suffix)

describe('evaluated-value context extensions', () => {
  it.each([
    ['v5 #0', 2, '860204027e040205', '860204020402'],
    ['v5 #3', 2, '860204027ea305', '860204027ea305'],
    ['v6 #14', 3, '860204027e040205', '860204027e040205'],
  ] as const)('uses the parsed version for wire and signing bytes of %s', (_name, version, input, expected) => {
    const tx = parseTransaction(bytes(input), { activated: version, ergoTree: version })
    expect(serializeTransaction(tx)).toEqual(bytes(expected))
    expect(signingMessage(tx)).toEqual(bytes(expected))
  })

  it.each([
    ['#16 HEIGHT', 'a3', 'extension-unsupported-expr'],
    ['#19 GetVar in a Tuple', '86020402e30004', 'extension-v6-type'],
  ])('rejects v6 %s at the codec', (_name, input, code) => {
    expect(() => parseTransaction(bytes(input), { activated: 3, ergoTree: 3 }))
      .toThrow(expect.objectContaining({ code }))
  })

  it('defers runtime type resolution for the empty collection of binary functions in #22', () => {
    const raw = bytes('8300700204040400')
    const tx = parseTransaction(raw, { activated: 3, ergoTree: 3 })
    expect(serializeTransaction(tx)).toEqual(raw)
    const entry = tx.inputs[0]!.spendingProof.contextExtension.values.get(0)!
    expect(() => entry.value).toThrow(expect.objectContaining({ code: 'unsupported-value-type' }))
  })

  it('compares Boolean collections structurally across packed and general encodings', () => {
    const unpacked = parseTransaction(bytes('83020101010100'), { activated: 3, ergoTree: 3 })
    const packed = parseTransaction(bytes('850201'), { activated: 3, ergoTree: 3 })
    expect(registerNodesEqual(
      unpacked.inputs[0]!.spendingProof.contextExtension.values.get(0),
      packed.inputs[0]!.spendingProof.contextExtension.values.get(0),
    )).toBe(true)
  })

  it('compares the unreadable Tuple node from #12 without forcing its value', () => {
    const tx = () => parseTransaction(bytes('86020402a3'), { activated: 3, ergoTree: 3 })
    const entry = () => tx().inputs[0]!.spendingProof.contextExtension.values.get(0)
    expect(registerNodesEqual(entry(), entry())).toBe(true)
  })

  it('falls back to the script when rent index evaluation throws', () => {
    // SANTA v6 #12 supplies the Tuple(1, HEIGHT) node.
    const ext = parseContextExtension(new ByteReader(hexToBytes('017f86020402a3')), 3, new Map())
    const tx = parseTransaction(bytes('86020402a3'), { activated: 3, ergoTree: 3 })
    const self = { ...tx.outputCandidates[0]!, txId: new Uint8Array(32), index: 0 }
    expect(() => ext.values.get(127)!.value).toThrow(expect.objectContaining({ code: 'evaluated-value-item-not-evaluated' }))
    expect(storageRentVerdict(self, new Uint8Array(), ext, tx.outputCandidates, 1_051_201, 0)).toBeNull()
  })
})
