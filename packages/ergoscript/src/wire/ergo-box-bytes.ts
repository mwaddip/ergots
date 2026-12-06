/** Full box and candidate body serialization (ErgoBox.scala:204-212, ErgoBoxCandidate.scala:138-181). */

import type { ErgoBox, Expr, SType, SValue } from '../mir/types'
import { ByteWriter } from '@ergots/scorex'
import { childrenOf } from '../eval/_substitute-deserialize'
import { explicitTypeArgNames } from '../mir/method-signatures'
import { writeBoxBodyWithoutRef, writeBoxRef } from './serialize-svalue'
import { isTypeWrittenAt, STypeSerializeError } from './serialize-stype'

/** Element types whose collection items hold no Box: the walk for a nested Box skips their items. */
const BOX_FREE_ELEMS: ReadonlySet<SType['tag']> = new Set([
  'SBoolean', 'SByte', 'SShort', 'SInt', 'SLong', 'SBigInt', 'SUnsignedBigInt', 'SGroupElement', 'SSigmaProp',
])

/**
 * Throws `STypeSerializeError('sfunc-tree-version-too-low')` when the JVM's type writer has no case, at
 * `treeVersion`, for the type of one of `box`'s R4-R9, or of one in a Box nested in a register's value
 * (through a collection's items, a tuple's items and an Option's value).
 */
function checkRegisterTypesWritten(box: ErgoBox, treeVersion: number): void {
  for (let k = 4; k <= 9; k++) {
    const entry = box.registers[k]
    if (entry === undefined) continue
    if (entry.tpe === undefined) {
      throw new TypeError(`R${k}: the register entry carries no type`)
    }
    if (entry.expr !== undefined) {
      checkExprTypesWritten(entry.expr, treeVersion)
    } else {
      checkTypeWritten(entry.tpe, treeVersion)
      checkValueBoxesWritten(entry.value, treeVersion)
    }
  }
}

function checkTypeWritten(tpe: SType, treeVersion: number): void {
  if (!isTypeWrittenAt(tpe, treeVersion)) {
    throw new STypeSerializeError(
      `type ${tpe.tag} cannot be written at tree version ${treeVersion}`,
      'sfunc-tree-version-too-low'
    )
  }
}

/** Check the descriptors the expression serializer writes (ValueSerializer.scala:362-394). */
function checkExprTypesWritten(expr: Expr, treeVersion: number): void {
  switch (expr.tag) {
    case 'Const':
      checkTypeWritten(expr.tpe, treeVersion)
      checkValueBoxesWritten(expr.value, treeVersion)
      return
    case 'Collection':
      if (expr.kind === 'Exprs') checkTypeWritten(expr.elemTpe, treeVersion)
      break
    case 'Upcast':
      if (treeVersion >= 3 || expr.input.tag !== 'Const') checkTypeWritten(expr.tpe, treeVersion)
      break
    case 'Downcast':
    case 'DeserializeContext':
    case 'DeserializeRegister':
    case 'TaggedVariable':
      checkTypeWritten(expr.tpe, treeVersion)
      break
    case 'GetVar':
      checkTypeWritten(expr.varTpe, treeVersion)
      break
    case 'ExtractRegisterAs':
      checkTypeWritten(expr.elemTpe, treeVersion)
      break
    case 'FuncValue':
      for (const arg of expr.args) checkTypeWritten(arg.tpe, treeVersion)
      break
    case 'MethodCall':
    case 'PropertyCall':
      for (const name of explicitTypeArgNames(expr.typeId, expr.methodId)) {
        const type = expr.explicitTypeArgs[name]
        if (type !== undefined) checkTypeWritten(type, treeVersion)
      }
      break
  }
  for (const child of childrenOf(expr)) checkExprTypesWritten(child, treeVersion)
}

function checkValueBoxesWritten(v: SValue, treeVersion: number): void {
  switch (v.kind) {
    case 'Box':
      checkRegisterTypesWritten(v.value, treeVersion)
      return
    case 'Coll':
      if (BOX_FREE_ELEMS.has(v.elem.tag)) return
      for (const item of v.items) checkValueBoxesWritten(item, treeVersion)
      return
    case 'Tuple':
      for (const item of v.items) checkValueBoxesWritten(item, treeVersion)
      return
    case 'Option':
      if (v.value !== null) checkValueBoxesWritten(v.value, treeVersion)
      return
    default:
      return
  }
}

/**
 * The JVM's write of a full box (`ErgoBox.sigmaSerializer`) inside a version context whose tree
 * version is `treeVersion`: a function type is written from tree version 3 only, so a register
 * whose type holds one (also in a Box nested in a register's value) throws
 * `STypeSerializeError('sfunc-tree-version-too-low')`. A register entry without its type, which only
 * a box built by hand can hold, is a `TypeError` naming the register. Outside any context the tree
 * version is 1.
 */
export function serializeBoxAtTreeVersion(box: ErgoBox, treeVersion: number): Uint8Array {
  checkRegisterTypesWritten(box, treeVersion)
  const w = new ByteWriter()
  writeBoxBodyWithoutRef(box, w, treeVersion)
  writeBoxRef(box, w)
  return w.toBytes()
}

/**
 * Serialize a full `ErgoBox` to bytes (with tx_id + index).
 *
 * Mirrors sigma-rust `ErgoBox::sigma_serialize_bytes()`.
 */
export function serializeBoxBytes(box: ErgoBox): Uint8Array {
  const w = new ByteWriter()
  // Standalone box-bytes serialization pins version 0 deliberately: the JVM
  // prevents version-gated DATA (Option/SHeader/SUnsignedBigInt) from ever
  // ENTERING box registers via rule 1019 CheckV6Type (ErgoBoxCandidate.scala:232)
  // — ergots' rule-1019 mirror is in effect (commit d9cb19e, 'register-v6-type'
  // at register ingress), so v6-typed register values are rejected at parse time
  // and this pinned-v0 path is unreachable from well-formed input.
  writeBoxBodyWithoutRef(box, w, 0)
  writeBoxRef(box, w)
  return w.toBytes()
}

/**
 * Serialize an `ErgoBox` without the transaction reference (no tx_id, no
 * index). Equivalent to sigma-rust's `ErgoBoxCandidate` serialization and
 * `ErgoBox::bytes_without_ref()`.
 *
 * Used by `ExtractBytesWithNoRef`.
 */
export function serializeBoxBytesWithoutRef(box: ErgoBox): Uint8Array {
  const w = new ByteWriter()
  // Standalone box-bytes serialization pins version 0 deliberately: the JVM
  // prevents version-gated DATA (Option/SHeader/SUnsignedBigInt) from ever
  // ENTERING box registers via rule 1019 CheckV6Type (ErgoBoxCandidate.scala:232)
  // — ergots' rule-1019 mirror is in effect (commit d9cb19e, 'register-v6-type'
  // at register ingress), so v6-typed register values are rejected at parse time
  // and this pinned-v0 path is unreachable from well-formed input.
  writeBoxBodyWithoutRef(box, w, 0)
  return w.toBytes()
}

const bytesWithoutRef = new WeakMap<ErgoBox, Uint8Array>()

/** ErgoBoxCandidate.scala:54 and CBox.scala:26 cache the first successful body write. */
export function boxBytesWithoutRefOf(box: ErgoBox, treeVersion: number): Uint8Array {
  const cached = bytesWithoutRef.get(box)
  if (cached !== undefined) return cached
  checkRegisterTypesWritten(box, treeVersion)
  const w = new ByteWriter()
  writeBoxBodyWithoutRef(box, w, treeVersion)
  const bytes = w.toBytes()
  bytesWithoutRef.set(box, bytes)
  return bytes
}
