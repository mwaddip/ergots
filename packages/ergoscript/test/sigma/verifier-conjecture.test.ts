/**
 * `verifySignature` conjecture-tree fixture tests (phase 2g-combinators Task 9).
 *
 * Nine fixture files cover Cand / Cor / Cthreshold (positive + reject +
 * mutation) for the full extended verifier. Suite shape mirrors
 * `verifier.test.ts` (2g-medium leaf-only) but parameterized over the
 * conjecture type.
 *
 * Critical invariant for mutation suites (OVERRIDES rule #2): a verifier
 * that returns `true` on any single-byte-flipped fixture is a critical
 * vulnerability. Each mutation entry must EITHER throw VerifyError OR
 * return `false`. Returning `true` is unconditionally a test failure.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifySignature } from '../../src/sigma/verifier'
import { fiatShamirHash } from '../../src/sigma/fiat-shamir'
import { VerifyError } from '../../src/sigma/errors'
import { hexToBytes } from '../_helpers'
import type { SigmaBoolean } from '../../src/mir/types'

interface PositiveEntry {
  name: string
  sigma_boolean_json: any
  message_hex: string
  signature_hex: string
  expected_result: boolean
}

interface RejectEntry {
  name: string
  sigma_boolean_json: any
  message_hex: string
  signature_hex: string
  expected_outcome: string
}

interface MutationEntry {
  name: string
  sigma_boolean_json: any
  message_hex: string
  mutated_signature_hex: string
  flip_offset: number
  expected_outcome: string
}

/**
 * Rehydrate a fixture's JSON SigmaBoolean into the runtime tagged-union
 * shape. Identical to the hydrator in `verifier.test.ts` (2g-medium) plus
 * the recursive Cand/Cor/Cthreshold cases that this suite exercises.
 */
function hydrateSigmaBoolean(json: any): SigmaBoolean {
  switch (json.tag) {
    case 'TrivialProp':
      return { tag: 'TrivialProp', value: json.value as boolean }
    case 'ProveDlog':
      return { tag: 'ProveDlog', h: hexToBytes(json.h as string) }
    case 'ProveDhTuple':
      return {
        tag: 'ProveDhTuple',
        g: hexToBytes(json.g as string),
        h: hexToBytes(json.h as string),
        u: hexToBytes(json.u as string),
        v: hexToBytes(json.v as string),
      }
    case 'Cand':
      return { tag: 'Cand', items: (json.items as any[]).map(hydrateSigmaBoolean) }
    case 'Cor':
      return { tag: 'Cor', items: (json.items as any[]).map(hydrateSigmaBoolean) }
    case 'Cthreshold':
      return {
        tag: 'Cthreshold',
        k: json.k as number,
        items: (json.items as any[]).map(hydrateSigmaBoolean),
      }
    default:
      throw new Error(`hydrateSigmaBoolean: unknown tag ${json.tag}`)
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url))

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(__dirname, `../fixtures/verify/${name}`), 'utf-8')) as T
}

/**
 * Positive suite — every entry must verify true. These are cross-validated
 * against sigma-rust's `verify_signature` at fixture-gen time, so any
 * failure here is a TS-side discrepancy.
 */
function positiveSuite(label: string, fixtureName: string): void {
  const fixture = loadFixture<{ description: string; entries: PositiveEntry[] }>(fixtureName)
  describe(`verifySignature — ${label} positive`, () => {
    for (const entry of fixture.entries) {
      it(`${entry.name} — verifies`, () => {
        const sb = hydrateSigmaBoolean(entry.sigma_boolean_json)
        const msg = hexToBytes(entry.message_hex)
        const sig = hexToBytes(entry.signature_hex)
        expect(verifySignature(sb, msg, sig)).toBe(true)
      })
    }
  })
}

/**
 * Reject suite — each entry has an `expected_outcome` of either a
 * VerifyError code (e.g. 'empty-signature', 'truncated-signature'),
 * 'returns-false', or 'returns-true'.
 */
function rejectSuite(label: string, fixtureName: string): void {
  const fixture = loadFixture<{ description: string; entries: RejectEntry[] }>(fixtureName)
  describe(`verifySignature — ${label} reject + malformed`, () => {
    for (const entry of fixture.entries) {
      it(`${entry.name} — ${entry.expected_outcome}`, () => {
        const sb = hydrateSigmaBoolean(entry.sigma_boolean_json)
        const msg = hexToBytes(entry.message_hex)
        const sig = hexToBytes(entry.signature_hex)
        switch (entry.expected_outcome) {
          case 'returns-true':
            expect(verifySignature(sb, msg, sig)).toBe(true)
            break
          case 'returns-false':
            expect(verifySignature(sb, msg, sig)).toBe(false)
            break
          default: {
            // expected_outcome is a VerifyError code
            let captured: unknown = null
            try {
              verifySignature(sb, msg, sig)
            } catch (e) {
              captured = e
            }
            expect(captured).toBeInstanceOf(VerifyError)
            expect((captured as VerifyError).code).toBe(entry.expected_outcome)
          }
        }
      })
    }
  })
}

/**
 * Mutation suite — single-byte-flipped baselines. The verifier must
 * either return false or throw VerifyError; returning true is a
 * vulnerability. Per OVERRIDES rule #2 we surface the failing entry
 * with the explicit flip offset for triage.
 */
function mutationSuite(label: string, fixtureName: string): void {
  const fixture = loadFixture<{
    description: string
    baseline_signature_hex: string
    entries: MutationEntry[]
  }>(fixtureName)
  describe(`verifySignature — ${label} mutation`, () => {
    for (const entry of fixture.entries) {
      it(`${entry.name} (offset ${entry.flip_offset}) — rejects`, () => {
        const sb = hydrateSigmaBoolean(entry.sigma_boolean_json)
        const msg = hexToBytes(entry.message_hex)
        const sig = hexToBytes(entry.mutated_signature_hex)
        try {
          const result = verifySignature(sb, msg, sig)
          // If we reach here, the verifier returned a boolean — must be false.
          if (result === true) {
            throw new Error(
              `mutation at offset ${entry.flip_offset} passed verification — verifier vulnerability!`,
            )
          }
          expect(result).toBe(false)
        } catch (e) {
          if (e instanceof VerifyError) {
            // Acceptable — typed error during parse / scalar bounds / etc.
            return
          }
          throw e
        }
      })
    }
  })
}

// Cand
positiveSuite('Cand', 'verifier-cand.json')
rejectSuite('Cand', 'verifier-cand-reject.json')
mutationSuite('Cand', 'verifier-cand-mutation.json')

// Cor
positiveSuite('Cor', 'verifier-cor.json')
rejectSuite('Cor', 'verifier-cor-reject.json')
mutationSuite('Cor', 'verifier-cor-mutation.json')

// Cthreshold
positiveSuite('Cthreshold', 'verifier-cthreshold.json')
rejectSuite('Cthreshold', 'verifier-cthreshold-reject.json')
mutationSuite('Cthreshold', 'verifier-cthreshold-mutation.json')

// -----------------------------------------------------------------------------
// JVM sigma-state 6.0.7 verifier parity for empty CAND/COR and k=0 CTHRESHOLD
// (SigmaBoolean.scala:149,185,223; SigSerializer.scala:210-263;
// Interpreter.scala:462-482).
// -----------------------------------------------------------------------------
describe('verifySignature -- empty conjectures and k=0 Cthreshold (JVM sigma-state 6.0.7 parity)', () => {
  const msg = hexToBytes('01020304')
  const zeroSig = new Uint8Array(64)
  const genG = hexToBytes('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')

  it('verifies empty Cand with the JVM Fiat-Shamir root challenge and rejects wrong proofs', () => {
    const sb: SigmaBoolean = { tag: 'Cand', items: [] }
    // JVM Interpreter.verify(00089600, msg=01020304): Blake2b256(00 00 0000 || 01020304)[0..24)
    const validProof = hexToBytes('6690fd9a9be534b974e4456d5776b408e9be152399269994')
    expect(verifySignature(sb, msg, validProof)).toBe(true)
    expect(verifySignature(sb, msg, zeroSig)).toBe(false)
  })

  it('returns false for empty Cor (top-level and nested), matching JVM Interpreter.verifySignature', () => {
    const emptyCor: SigmaBoolean = { tag: 'Cor', items: [] }
    // Even a hash-valid Fiat-Shamir challenge Blake2b256(00 01 0000 || 01020304)[0..24) must
    // return false (JVM throws on or.children(-1) inside Interpreter.verifySignature).
    const hashValidProof = hexToBytes('a365b4ab9d2d2a72c9f8d44d84e508519983bf3d1e6db6c0')
    expect(verifySignature(emptyCor, msg, hashValidProof)).toBe(false)
    expect(verifySignature(emptyCor, msg, zeroSig)).toBe(false)

    const nested: SigmaBoolean = { tag: 'Cand', items: [emptyCor] }
    expect(verifySignature(nested, msg, zeroSig)).toBe(false)
  })

  it('verifies Cthreshold(k=0, items=[]) with the JVM Fiat-Shamir root challenge and rejects wrong proofs', () => {
    const sb: SigmaBoolean = { tag: 'Cthreshold', k: 0, items: [] }
    // JVM Interpreter.verify(0008980000, msg=01020304): Blake2b256(00 02 00 0000 || 01020304)[0..24)
    const validProof = hexToBytes('2ae4abf4eaab4e9a08315e977211b42079276776307d24d7')
    expect(verifySignature(sb, msg, validProof)).toBe(true)
    expect(verifySignature(sb, msg, zeroSig)).toBe(false)
  })

  it('verifies Cthreshold(k=0, [ProveDlog(G)]) with a valid simulated 80-byte proof and rejects mutated proofs', () => {
    // Construct a valid k=0, n=1 transcript for ProveDlog(G) with z=1, c1=0:
    //   commitment a = G^1 * G^{-0} = G
    //   FS bytes = 00 02 00 0001 | 01 0027 <propBytes(G)> 0021 <G> | msg
    //   e0 = Blake2b256(FS || msg)[0..24)
    //   Q(x) = e0 + coeff1 * x; Q(1) = c1 = 0 => coeff1 = e0
    //   proof = e0 (24B) || coeff1 (24B) || z (32B) = 80 bytes
    const sb: SigmaBoolean = { tag: 'Cthreshold', k: 0, items: [{ tag: 'ProveDlog', h: genG }] }
    const propG = hexToBytes('100108cd' + '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' + '7300')
    const fsInput = Uint8Array.from([
      0x00, 0x02, 0x00, 0x00, 0x01,
      0x01, 0x00, propG.length, ...propG, 0x00, genG.length, ...genG,
      ...msg,
    ])
    const e0 = fiatShamirHash(fsInput)
    const z = new Uint8Array(32)
    z[31] = 1
    const proof = Uint8Array.from([...e0, ...e0, ...z])
    expect(proof.length).toBe(80)
    expect(verifySignature(sb, msg, proof)).toBe(true)

    const badProof = proof.slice()
    badProof[24] = (badProof[24] ?? 0) ^ 0x01
    expect(verifySignature(sb, msg, badProof)).toBe(false)
  })

  it('still rejects hand-constructed Cthreshold with k < 0 or non-integer k via invalid-sigma-tree', () => {
    for (const badK of [-1, 1.5, Number.NaN]) {
      const sb: SigmaBoolean = { tag: 'Cthreshold', k: badK, items: [{ tag: 'ProveDlog', h: genG }] }
      let captured: unknown = null
      try {
        verifySignature(sb, msg, zeroSig)
      } catch (e) {
        captured = e
      }
      expect(captured).toBeInstanceOf(VerifyError)
      expect((captured as VerifyError).code).toBe('invalid-sigma-tree')
    }
  })

  it('still rejects hand-constructed Cthreshold with k > items.length via cthreshold-polynomial-bytes-mismatch', () => {
    const sb: SigmaBoolean = { tag: 'Cthreshold', k: 2, items: [{ tag: 'ProveDlog', h: genG }] }
    let captured: unknown = null
    try {
      verifySignature(sb, msg, zeroSig)
    } catch (e) {
      captured = e
    }
    expect(captured).toBeInstanceOf(VerifyError)
    expect((captured as VerifyError).code).toBe('cthreshold-polynomial-bytes-mismatch')
  })
})
