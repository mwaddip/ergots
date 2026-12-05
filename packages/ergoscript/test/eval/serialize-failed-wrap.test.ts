/**
 * STypeSerializeError escape from box serialization → EvalError('serialize-failed').
 *
 * Verifies the try/catch wrappers at two call sites (Task 02):
 *   - method-call.ts:268-275 — SBox.bytesWithoutRef handler (99:4)
 *   - extract-bytes-with-no-ref.ts:63-70 — ExtractBytesWithNoRef op-form arm
 *
 * Both paths call `serializeBoxBytesWithoutRef` which serializes each register's
 * `SType` via `serializeSType`. When a register's type is `STypeVar` with a
 * UTF-8 name > 255 bytes, `serializeSTypeVar` throws `STypeSerializeError`
 * with code `'stypevar-name-length'` (serialize-stype.ts:328-339).
 *
 * The wrapper converts that to `EvalError('serialize-failed')` with the
 * original error attached as `.cause`.
 */
import { describe, it, expect } from 'vitest'

import { STypeSerializeError } from '../../src/wire/serialize-stype'
import { evalMethodCall } from '../../src/eval/method-call'
import { evalExpr } from '../../src/eval/eval'
import { makeContext } from '../../src/eval/eval-context'
import { Env } from '../../src/eval/env'
import type { ErgoBox, ExtractBytesWithNoRef } from '../../src/mir/types'
import { captureEvalError, hexToBytes } from '../_helpers'

describe('serialize-failed wrap — STypeVar name > 255 bytes', () => {
  it('SBox.bytesWithoutRef (method-call handler) → EvalError serialize-failed', () => {
    // A box with a register whose type is STypeVar("A".repeat(256)) triggers
    // STypeSerializeError('stypevar-name-length') during serializeBoxBytesWithoutRef.
    // The wrapper converts it to EvalError('serialize-failed').
    const longName = 'A'.repeat(256)
    const box: ErgoBox = {
      value: 1000000n,
      ergoTreeBytes: hexToBytes('09020101'), // v1(false) + Const(true) — minimal valid tree
      registers: {
        4: {
          tpe: { tag: 'STypeVar', name: longName },
          value: { kind: 'Long', value: 42n },
        },
      },
      tokens: [],
      creationHeight: 0,
      txId: new Uint8Array(32),
      index: 0,
    }

    const ctx = makeContext({ treeVersion: 3 })
    const err = captureEvalError(() =>
      evalMethodCall(
        {
          tag: 'MethodCall',
          obj: { tag: 'Const', tpe: { tag: 'SBox' }, value: { kind: 'Box', value: box } },
          typeId: 99,
          methodId: 4,
          args: [],
          explicitTypeArgs: {},
        },
        Env.empty(),
        ctx
      )
    )

    expect(err.code).toBe('serialize-failed')
    expect(err.cause).toBeInstanceOf(STypeSerializeError)
    expect((err.cause as STypeSerializeError).code).toBe('stypevar-name-length')
  })

  it('ExtractBytesWithNoRef (op-form arm) → EvalError serialize-failed', () => {
    const longName = 'B'.repeat(256)
    const box: ErgoBox = {
      value: 1000000n,
      ergoTreeBytes: hexToBytes('09020101'), // v1(false) + Const(true) — minimal valid tree
      registers: {
        4: {
          tpe: { tag: 'STypeVar', name: longName },
          value: { kind: 'Long', value: 42n },
        },
      },
      tokens: [],
      creationHeight: 0,
      txId: new Uint8Array(32),
      index: 0,
    }

    const ctx = makeContext()
    const expr: ExtractBytesWithNoRef = {
      tag: 'ExtractBytesWithNoRef',
      input: {
        tag: 'Const',
        tpe: { tag: 'SBox' },
        value: { kind: 'Box', value: box },
      },
    }
    const err = captureEvalError(() => evalExpr(expr, Env.empty(), ctx))

    expect(err.code).toBe('serialize-failed')
    expect(err.cause).toBeInstanceOf(STypeSerializeError)
    expect((err.cause as STypeSerializeError).code).toBe('stypevar-name-length')
  })
})
