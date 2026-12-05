/**
 * mir/method-signatures.ts — JVM v6.0.7 method signature catalog and static type resolver.
 *
 * `methodSignature` returns the declarative `MethodSignature` for all 199 JVM
 * `(typeId, methodId)` pairs. `resolveMethodCallType` and `resolvePropertyCallType`
 * mirror `MethodCallSerializer.scala:77-97`, `PropertyCallSerializer.scala:36-50`,
 * `SMethod.scala:177-199`, and `values.scala:1355-1357`: apply declared
 * `explicitTypeArgs`, unify against operands (`specializeFor`), leave unbound
 * type variables as `STypeVar`s, and apply declared `explicitTypeArgs` again.
 *
 * Specs: docs/specs/2026-06-01-ergoscript-a3-method-return-tpe-resolver-design.md,
 *        docs/specs/2026-06-02-ergoscript-v6-p0-typevar-substitution-engine-design.md
 */
import { describe, it, expect } from 'vitest'
import {
  methodSignature,
  resolveMethodCallType,
  resolvePropertyCallType,
} from '../src/mir/method-signatures'
import type { MethodSignature } from '../src/mir/method-signatures'
import type { SType } from '../src/mir/types'

const SBYTE: SType = { tag: 'SByte' }
const SINT: SType = { tag: 'SInt' }
const SLONG: SType = { tag: 'SLong' }
const SGROUPELEMENT: SType = { tag: 'SGroupElement' }
const collOf = (elem: SType): SType => ({ tag: 'SColl', elem })

describe('method-signatures — catalog lookup', () => {
  it('registers getEncoded (7:2) with tRange Coll[SByte]', () => {
    const sig = methodSignature(7, 2)
    expect(sig).toBeDefined()
    expect(sig!.tRange).toEqual(collOf(SBYTE))
  })

  it('registers indices (12:14) with tRange Coll[SInt]', () => {
    const sig = methodSignature(12, 14)
    expect(sig).toBeDefined()
    expect(sig!.tRange).toEqual(collOf(SINT))
  })

  it('returns undefined for an unregistered method', () => {
    expect(methodSignature(999, 999)).toBeUndefined()
  })
})

describe('method-signatures — parsed call type', () => {
  it('returns a closed tRange verbatim (getEncoded)', () => {
    const sig = methodSignature(7, 2)!
    expect(resolvePropertyCallType(sig, SGROUPELEMENT, {})).toEqual(collOf(SBYTE))
  })

  it('returns a closed tRange verbatim, ignoring receiver/args (indices)', () => {
    const sig = methodSignature(12, 14)!
    expect(resolvePropertyCallType(sig, collOf(SLONG), {})).toEqual(collOf(SINT))
    expect(resolvePropertyCallType(sig, collOf(SBYTE), {})).toEqual(collOf(SINT))
  })

  it('resolves a type-var tRange by unifying the receiver (Coll[T] ⇒ Coll[T])', () => {
    // The substitution engine binds T from the receiver's element type. This is
    // the FLIP of A3's deferred-substitution test (was → SAny).
    const genericSig: MethodSignature = {
      tDom: [collOf({ tag: 'STypeVar', name: 'T' })],
      tRange: collOf({ tag: 'STypeVar', name: 'T' }),
      tpeParams: [{ name: 'T' }],
    }
    expect(resolveMethodCallType(genericSig, collOf(SLONG), [], {})).toEqual(collOf(SLONG))
  })

  it('resolves a type-var tRange from a declared explicit type arg (getReg-shaped)', () => {
    // T appears only in tRange (Option[T]) — not inferable from tDom; it comes
    // from declared explicitTypeArgs, applied BEFORE unification (JVM withConcreteTypes).
    const getRegShaped: MethodSignature = {
      tDom: [{ tag: 'SBox' }, SINT],
      tRange: { tag: 'SOption', elem: { tag: 'STypeVar', name: 'T' } },
      tpeParams: [{ name: 'T' }],
      explicitTypeArgs: ['T'],
    }
    expect(resolveMethodCallType(getRegShaped, { tag: 'SBox' }, [SINT], { T: SLONG })).toEqual({
      tag: 'SOption',
      elem: SLONG,
    })
  })

  it('ignores undeclared explicitTypeArgs keys on caller-built MIR', () => {
    const genericSig: MethodSignature = {
      tDom: [collOf({ tag: 'STypeVar', name: 'T' })],
      tRange: collOf({ tag: 'STypeVar', name: 'T' }),
      tpeParams: [{ name: 'T' }],
    }
    expect(resolveMethodCallType(genericSig, { tag: 'SAny' }, [], { T: SLONG })).toEqual(
      collOf({ tag: 'STypeVar', name: 'T' })
    )
    expect(resolvePropertyCallType(genericSig, { tag: 'SAny' }, { T: SLONG })).toEqual(
      collOf({ tag: 'STypeVar', name: 'T' })
    )
  })

  it('keeps the unspecialized range when the receiver cannot bind the variable', () => {
    const genericSig: MethodSignature = {
      tDom: [collOf({ tag: 'STypeVar', name: 'T' })],
      tRange: collOf({ tag: 'STypeVar', name: 'T' }),
      tpeParams: [{ name: 'T' }],
    }
    expect(resolveMethodCallType(genericSig, { tag: 'SAny' }, [], {})).toEqual(
      collOf({ tag: 'STypeVar', name: 'T' })
    )
  })

  it('keeps the unspecialized range on a conflicting binding', () => {
    // tDom binds T twice; receiver says Coll[Int], arg says Long, so specializeFor keeps the method.
    const conflictSig: MethodSignature = {
      tDom: [collOf({ tag: 'STypeVar', name: 'T' }), { tag: 'STypeVar', name: 'T' }],
      tRange: collOf({ tag: 'STypeVar', name: 'T' }),
      tpeParams: [{ name: 'T' }],
    }
    expect(resolveMethodCallType(conflictSig, collOf(SINT), [SLONG], {})).toEqual(
      collOf({ tag: 'STypeVar', name: 'T' })
    )
  })
})
