import { describe, it, expect } from 'vitest'
import { ByteReader, ByteWriter } from '@ergots/scorex'
import {
  serializeTransaction,
  TxValidationError,
  type ErgoLikeTransaction,
} from '../src/index'
import { parseInput, serializeInput } from '../src/wire/input'
import { parseDataInput, serializeDataInput } from '../src/wire/data-input'
import { checkStructural } from '../src/validate/stateful'
import { resolveParameters } from '../src/params'

describe('pre-release boundary and safety hardening (@ergots/transaction)', () => {
  it('detaches parsed input and data-input byte slices from backing buffers', () => {
    const raw = Buffer.alloc(32 + 1 + 4 + 1)
    raw.fill(0x11, 0, 32)
    raw[32] = 4 // proofLen = 4
    raw.fill(0x22, 33, 37)
    raw[37] = 0 // empty context extension
    const inp = parseInput(new ByteReader(raw), 3, new Map())
    raw.fill(0)
    expect(inp.boxId[0]).toBe(0x11)
    expect(inp.spendingProof.proofBytes[0]).toBe(0x22)

    const diRaw = Buffer.alloc(32, 0x33)
    const di = parseDataInput(new ByteReader(diRaw))
    diRaw.fill(0)
    expect(di.boxId[0]).toBe(0x33)
  })

  it('rejects non-32-byte boxId and token.id during serialization', () => {
    const badInput = {
      boxId: new Uint8Array(31),
      spendingProof: { proofBytes: new Uint8Array(0), contextExtension: { values: new Map() } },
    }
    expect(() => serializeInput(badInput, new ByteWriter(), 3)).toThrow(RangeError)
    expect(() => serializeDataInput({ boxId: new Uint8Array(33) }, new ByteWriter())).toThrow(RangeError)

    const txWithBadToken: ErgoLikeTransaction = {
      inputs: [{ boxId: new Uint8Array(32), spendingProof: { proofBytes: new Uint8Array(0), contextExtension: { values: new Map() } } }],
      dataInputs: [],
      outputCandidates: [{
        value: 1_000_000n,
        ergoTreeBytes: new Uint8Array([0x00, 0x08, 0xd3]),
        creationHeight: 1,
        tokens: [{ id: new Uint8Array(16), amount: 1n }],
        registers: {},
      }],
    }
    expect(() => serializeTransaction(txWithBadToken)).toThrow(RangeError)
  })

  it('checkStructural rejects empty inputs with typed TxValidationError inputs-empty', () => {
    const emptyTx: ErgoLikeTransaction = { inputs: [], dataInputs: [], outputCandidates: [] }
    const params = resolveParameters({ blockVersion: 3 })
    const deps = {
      inputBoxes: [],
      dataInputBoxes: [],
      stateContext: {
        headers: [],
        genesisStateDigest: new Uint8Array(33),
        preHeader: {
          version: 3,
          parentId: new Uint8Array(32),
          timestamp: 0n,
          nBits: 0,
          height: 1,
          minerPk: new Uint8Array(33),
          votes: new Uint8Array(3),
        },
        parameters: params,
      },
    }
    try {
      checkStructural(emptyTx, deps, params)
      expect.unreachable('expected TxValidationError')
    } catch (err) {
      expect(err).toBeInstanceOf(TxValidationError)
      expect((err as TxValidationError).code).toBe('inputs-empty')
    }
  })
})
