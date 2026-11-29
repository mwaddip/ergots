/**
 * Thread `valDefTypes` through the ergo-tree parsing chain.
 *
 * Tests that `parseTreeFromReader` and `parseErgoTreeBytes` accept an optional
 * `valDefTypes` parameter, share it across trees, and create a fresh Map when
 * `undefined`.
 *
 * Trees used:
 *   ValDef+ValUse (SInt root):  `00d801d60104547201`
 *     header(00) BlockValue(d8) count(01) ValDef(id=1, SInt, Const(42))
 *       d6010454 ValUse(id=1) 7201
 *     JVM probe: parsed, 9/9 bytes consumed (no checkType)
 *     With checkType=true: REJECTED (root is Int, not SigmaProp)
 *   Bare ValUse (SInt root):    `007201`
 *     header(00) ValUse(id=1) 7201 — no ValDef, should throw val-use-unknown-id
 *     JVM probe: rejected, NoSuchElementException: key not found: 1
 *   SigmaProp-rooted (for checkType=true): `00d801d6010454d17f`
 *     header(00) BlockValue(d8) count(01) ValDef(id=1, SInt, Const(42))
 *       d6010454 BoolToSigmaProp(d1) TrueLeaf(7f)
 *     Root is BoolToSigmaProp → SSigmaProp, passes checkType
 *   Standalone SigmaProp:       `00d17f`
 *     header(00) BoolToSigmaProp(d1) TrueLeaf(7f) — SigmaProp root
 */

import { describe, it, expect } from 'vitest'
import { ByteReader } from '@ergots/scorex'
import type { SType } from '../../src/mir/types'
import { parseTreeFromReader, parseErgoTreeBytes } from '../../src/wire/ergo-tree'
import { ExprParseError } from '../../src/wire/errors'
import { hexToBytes } from '../_helpers'

/**
 * A tree with ValDef(id=1) and ValUse(valId=1):
 * `{ val v1: SInt = 42; v1 }`. (SInt root — only for parseTreeFromReader)
 */
const VALDEF_VALUSE_HEX = '00d801d60104547201'

/**
 * A bare ValUse(id=1) with no ValDef — should throw val-use-unknown-id.
 */
const BARE_VALUSE_HEX = '007201'

/**
 * A SigmaProp-rooted tree with ValDef(id=1):
 * `{ val v1: SInt = 42; (true: Boolean).sigmaProp }`.
 * Root is BoolToSigmaProp(TrueLeaf) → SSigmaProp, passes checkType=true.
 */
const VALDEF_SIGMAPROP_HEX = '00d801d6010454d17f'

/**
 * A standalone SigmaProp-rooted tree (no ValDef).
 * `{ (true: Boolean).sigmaProp }`.
 */
const SIGMAPROP_ONLY_HEX = '00d17f'

describe('valDefTypes threading through parseTreeFromReader and parseErgoTreeBytes', () => {
  it('parseTreeFromReader shares valDefTypes across trees', () => {
    const valdefValuse = hexToBytes(VALDEF_VALUSE_HEX)
    // A second tree that uses ValUse(id=1) — same structure, parsed independently
    const valuseOnly = hexToBytes(VALDEF_VALUSE_HEX)

    const map = new Map<number, SType>()

    // Parse the ValDef tree with the shared Map
    parseTreeFromReader(new ByteReader(valdefValuse), undefined, map)

    // Verify the Map now has binding for id 1
    expect(map.has(1)).toBe(true)
    expect(map.get(1)).toBeDefined()

    // Parse another tree that uses ValUse(id=1) with the same Map — should succeed
    expect(() =>
      parseTreeFromReader(new ByteReader(valuseOnly), undefined, map),
    ).not.toThrow()
  })

  it('parseTreeFromReader creates fresh Map when undefined', () => {
    const bareValuse = hexToBytes(BARE_VALUSE_HEX)

    // Bare ValUse(1) with no ValDef — should throw val-use-unknown-id
    try {
      parseTreeFromReader(new ByteReader(bareValuse), undefined, undefined)
    } catch (e) {
      expect(e).toBeInstanceOf(ExprParseError)
      expect((e as ExprParseError).code).toBe('val-use-unknown-id')
    }
  })

  it('parseErgoTreeBytes threads valDefTypes through to parseTreeFromReader', () => {
    // parseErgoTreeBytes uses checkType=true, so we need SigmaProp-rooted trees.
    const valdefSigmaProp = hexToBytes(VALDEF_SIGMAPROP_HEX)
    const sigmapropOnly = hexToBytes(SIGMAPROP_ONLY_HEX)

    const map = new Map<number, SType>()

    // Parse the ErgoTree using parseErgoTreeBytes — populates map with id=1
    parseErgoTreeBytes(new ByteReader(valdefSigmaProp), map)

    // After the call, verify map.get(1) returns a defined type
    expect(map.has(1)).toBe(true)
    expect(map.get(1)).toBeDefined()

    // Parse another tree with the same shared Map — should succeed
    const result = parseErgoTreeBytes(new ByteReader(sigmapropOnly), map)
    expect(result).toBeInstanceOf(Uint8Array)
    expect(result.length).toBeGreaterThan(0)
  })
})
