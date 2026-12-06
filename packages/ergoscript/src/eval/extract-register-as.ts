/**
 * ExtractRegisterAs arm — Box → Option[T], with type-assertion against
 * the expected element type. R0..R3 are mandatory registers synthesized
 * from box fields; R4..R9 are non-mandatory registers from the
 * additional_registers map.
 *
 * JVM ref: `CBox.scala:32-44, 56-58, 76-94`, `transformers.scala:490-495`
 *
 * The JVM evaluates the box, charges 50, then resolves the requested RType
 * (`transformers.scala:490-495`).
 *
 * R0..R3 synthesis (`CBox.scala:76-94`, `ErgoBoxCandidate.scala:69-83`):
 *   R0: SLong(box.value) (signed-i64 view)
 *   R1: SColl[SByte] of box.ergoTreeBytes
 *   R2: SColl[STuple[SColl[SByte], SLong]] of tokens (id × amount; amounts signed-i64 view)
 *   R3: STuple[SInt, SColl[SByte]] of (creationHeight, txId ++ BE_u16(index))
 *
 * R4..R9: read box.registers[id]; if undefined, return Option None.
 *
 * Type-assertion: when entry exists and tpe ≠ elemTpe, JVM `CBox.getReg`
 * (`CBox.scala:32-44`) throws (NOT returns None), surfaced as
 * `'register-type-mismatch'`.
 *
 * New error codes introduced here:
 *   'register-id-out-of-range'  — registerId outside 0..=9
 *   'register-type-mismatch'    — register's stored tpe ≠ elemTpe
 */

import type { ErgoBox, ExtractRegisterAs, SType, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { evalExpr } from './eval'
import { sTypeEquals } from '../mir/stype-helpers'
import { assertRuntimeType, byteColl, collOverArray } from './_coll'
import { creationInfoTupleSValue, SINT, SCOLL_BYTE } from './_box-synthesis'

// Cost source: JVM ExtractRegisterAs.costKind = FixedCost(50) (`transformers.scala:490-495`).
const EXTRACT_REGISTER_AS_COST = 50

// Cached SType singletons for mandatory register synthesis (`ErgoBoxCandidate.scala:69-83`).
// SINT and SCOLL_BYTE are imported from _box-synthesis (shared with ExtractCreationInfo).
const SLONG: SType = { tag: 'SLong' }
// R2: SColl[STuple[SColl[SByte], SLong]]
const STUPLE_COLLBYTE_LONG: SType = {
  tag: 'STuple',
  items: [SCOLL_BYTE, SLONG],
}
const SCOLL_TOKEN: SType = { tag: 'SColl', elem: STUPLE_COLLBYTE_LONG }
// R3: STuple[SInt, SColl[SByte]] — SINT and SCOLL_BYTE imported from _box-synthesis
const STUPLE_INT_COLLBYTE: SType = {
  tag: 'STuple',
  items: [SINT, SCOLL_BYTE],
}

/**
 * Build an SValue for R2: SColl[STuple[SColl[SByte], SLong]] from box.tokens
 * (`ErgoBoxCandidate.scala:73-76`, `CBox.scala:56-58`). Each element is
 * (32-byte tokenId, signed-i64 amount).
 */
function tokensToCollTupleSValue(
  tokens: { id: Uint8Array; amount: bigint }[]
): SValue {
  // R2 mirrors `Box.tokens`
  // (`data/shared/src/main/scala/sigma/data/CBox.scala:56-58`): a plain
  // `CollOverArray` over a pair ITEM type, with the pair held as the runtime
  // `Tuple2` rather than routed to `PairOfCols`. Built in R2 by
  // `data/shared/src/main/scala/org/ergoplatform/ErgoBoxCandidate.scala:73-76`
  // as `Constant(additionalTokens.map(identity).asWrappedType, STokensRegType)`:
  // the `.map(identity)` returns a plain `CollOverArray` directly, bypassing
  // pair routing (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:317-324`
  // for `PairOfCols.map` or `:63-65` for `CollOverArray.map`). The token id
  // is specialised (`Colls.fromArray` on an `Array[Byte]`).
  const items: SValue[] = tokens.map((t) => ({
    kind: 'Tuple' as const,
    items: [
      byteColl(t.id, true),
      { kind: 'Long' as const, value: BigInt.asIntN(64, t.amount) },
    ],
  }))
  return collOverArray(STUPLE_COLLBYTE_LONG, items)
}

/**
 * Synthesize or look up a register entry for the given box and register id.
 *
 * R0..R3 are always present (synthesized from box fields).
 * R4..R9 are looked up in box.registers; returns undefined if absent.
 *
 * Mirrors JVM `ErgoBoxCandidate.get` / `CBox.regs` (`ErgoBoxCandidate.scala:69-83`,
 * `ErgoBox.scala:75-82`, `CBox.scala:76-94`).
 *
 * Shared with `DeserializeRegister` substitution (`_substitute-deserialize.ts`).
 * `SBox.getReg` (99:19) calls `readBoxRegister` instead.
 */
export function getRegisterEntry(
  box: ErgoBox,
  id: number
): { tpe: SType; value: SValue } | undefined {
  switch (id) {
    case 0:
      // R0 → SLong(box.value) — signed-i64 view (JVM `as Long`; F3.5)
      return { tpe: SLONG, value: { kind: 'Long', value: BigInt.asIntN(64, box.value) } }
    case 1:
      // R1 → SColl[SByte] of box.ergoTreeBytes. JVM `ErgoBoxCandidate.get(R1)`
      // (`data/shared/src/main/scala/org/ergoplatform/ErgoBoxCandidate.scala:72`)
      // returns `Some(ByteArrayConstant(propositionBytes))`. The constant's
      // data value is `ByteArrayConstant(bytes: Array[Byte])` which calls
      // `Colls.fromArray(bytes)` at the ERASED `Byte` parameter of the
      // `Constant.value` field — the generic `fromArray` branch
      // (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`):
      // PLAIN. Note the asymmetry with the box PROPERTY `propositionBytes`
      // (99:2), which reads the same bytes through
      // `data/shared/src/main/scala/sigma/data/CBox.scala:27` under the
      // concrete `Byte` and is specialised.
      return {
        tpe: SCOLL_BYTE,
        value: byteColl(box.ergoTreeBytes, false),
      }
    case 2:
      // R2 → SColl[STuple[SColl[SByte], SLong]] of tokens_raw
      return { tpe: SCOLL_TOKEN, value: tokensToCollTupleSValue(box.tokens) }
    case 3:
      // R3 → STuple[SInt, SColl[SByte]] of creation_info
      return {
        tpe: STUPLE_INT_COLLBYTE,
        value: creationInfoTupleSValue(box),
      }
    default:
      // R4..R9 → non-mandatory registers
      return box.registers[id]
  }
}

const convertedRegisters = new WeakSet<ErgoBox>()

/** CBox.scala:28,76-94 converts all register values and types on the first nonnegative read. */
export function readBoxRegister(box: ErgoBox, id: number): ReturnType<typeof getRegisterEntry> {
  if (id < 0) return undefined
  if (!convertedRegisters.has(box)) {
    for (const register of Object.values(box.registers)) {
      if (register === undefined) continue
      void register.value
      assertRuntimeType(register.tpe)
    }
    convertedRegisters.add(box)
  }
  return id <= 9 ? getRegisterEntry(box, id) : undefined
}

export function evalExtractRegisterAs(
  e: ExtractRegisterAs,
  env: Env,
  ctx: EvalContext
): SValue {
  const input = evalExpr(e.input, env, ctx)
  if (input.kind !== 'Box') {
    throw new EvalError(
      `ExtractRegisterAs: input must be Box, got '${input.kind}'`,
      'extract-input-not-box'
    )
  }
  ctx.addCost(EXTRACT_REGISTER_AS_COST)
  // Validate register id (`transformers.scala:483-495`, `ErgoBox.findRegisterByIndex`).
  if (e.registerId < 0 || e.registerId > 9) {
    throw new EvalError(
      `ExtractRegisterAs: registerId ${e.registerId} is out of range (0..=9)`,
      'register-id-out-of-range'
    )
  }
  assertRuntimeType(e.elemTpe)
  const entry = readBoxRegister(input.value, e.registerId)
  if (entry === undefined) {
    // Absent non-mandatory register → Option(None) (`CBox.scala:32-44`).
    return { kind: 'Option', elem: e.elemTpe, value: null }
  }
  // Type-assertion: if entry.tpe ≠ elemTpe, JVM `CBox.getReg` throws (`CBox.scala:41`).
  if (!sTypeEquals(entry.tpe, e.elemTpe)) {
    throw new EvalError(
      `ExtractRegisterAs: register R${e.registerId} type mismatch ` +
        `(expected ${e.elemTpe.tag}, got ${entry.tpe.tag})`,
      'register-type-mismatch'
    )
  }
  return { kind: 'Option', elem: e.elemTpe, value: entry.value }
}
