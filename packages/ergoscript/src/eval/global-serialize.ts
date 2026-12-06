/**
 * SGlobal.serialize (MethodCall, 106:3) — v6 P5a eval handler.
 *
 * JVM source: sigma/ast/methods.scala:1957-1984 — DynamicCost:
 *   StartWriterCost(10) + per-write costs charged via cost-instrumented writer
 *   as DataSerializer walks the value. V3-gated (isV3OrLaterErgoTreeVersion).
 *
 * Cost model: an analytical walk — serializeCost(T, v, ctx) charges each
 * JVM primitive before the byte write, then serializeSValue produces the bytes.
 * This decouples cost from the byte-validated serializer (see spec §Cost).
 *
 * Type resolution: the JVM `serialize_eval` writes by the argument's STATIC
 * type, `mc.args(0).tpe` (`sigma/ast/methods.scala:1982`). ergots is handed
 * that static type whenever it carries the information the writer reads; the
 * value-derived type (through `sValueType`) is the fallback only where the
 * static type holds ergots' own `SAny` at any depth — a fresh
 * `{ tag: 'SAny' }` object the method typing builds for a method the signature
 * catalog does not resolve (residual 1 of `facts/ergoscript-wire.md`); there
 * the concrete runtime value carries the elem / value information. The JVM's
 * `SAny` (`SANY_JVM`, told from ergots' own by object identity) and `NoType`
 * (`NOTYPE_JVM`, e.g. from `Apply` on a non-function) stay on the static path:
 * the writer's catch-all refuses them (`CoreDataSerializer.scala:89-91`,
 * `CheckSerializableTypeCode`, wrapped as `'global-serialize-failed'`). A tuple
 * type at any arity on the static path writes through `fromDslTuple`
 * (`Evaluation.scala:91-96`): the pair case takes a `Coll[Any]` whose
 * `tItem == AnyType`, so a two-item `tupleColl` under a pair-typed read
 * writes the pair's bytes.
 *
 * Output: Coll[Byte] containing the raw data bytes (no type prefix), matching
 * the JVM DataSerializer.serialize output — confirmed by verifyCases:
 *   serialize[Byte](-128) → [0x80] (1 byte, no type tag).
 *
 * Errors: any failure in serializeCost or serializeSValue (type mismatch, bounds
 * violation, unsupported type, a Box tree that cannot be re-encoded) is wrapped in
 * EvalError 'global-serialize-failed', with the failure as its `cause`; an EvalError
 * from the cost walk passes through.
 */

import { BoundedByteWriter, MAX_SERIALIZED_LENGTH } from '../wire/_bounded-writer'
import { serializeSValue } from '../wire/serialize-svalue'
import { byteColl } from './_coll'
import { sValueType } from './svalue-type'
import { serializeCost } from './serialize-cost'
import { EvalError, type EvalContext } from './eval-context'
import { exprTpe } from '../mir/expr-tpe'
import type { Env } from './env'
import type { MethodCall, SType, SValue } from '../mir/types'
import { hasOwnSAny } from '../mir/jvm-types'

/**
 * The static type the writer is handed, following the JVM's `serialize_eval`
 * (`sigma/ast/methods.scala:1982`): `mc.args(0).tpe` unless that type holds
 * ergots' own `SAny` at any depth (a `{ tag: 'SAny' }` object that is neither
 * `SANY_JVM` nor `NOTYPE_JVM`; the fresh object the method typing builds for a
 * method the signature catalog does not resolve, residual 1 of
 * `facts/ergoscript-wire.md`), in which case the value-derived type is used:
 * the concrete runtime value carries the information behind ergots' own
 * `SAny`. Both `SANY_JVM` and `NOTYPE_JVM` stay on the static path so the
 * serializer refuses them as the JVM's `CoreDataSerializer` catch-all does.
 */
function serializeType(value: SValue, mc: MethodCall, treeVersion: number): SType {
  const argExpr = mc.args[0]!
  const staticTpe = exprTpe(argExpr, treeVersion)
  if (hasOwnSAny(staticTpe)) return sValueType(value)
  return staticTpe
}

export function evalGlobalSerialize(
  obj: SValue,
  args: SValue[],
  ctx: EvalContext,
  _explicitTypeArgs: Record<string, SType>,
  extra?: { mc: MethodCall; env: Env },
): SValue {
  if (obj.kind !== 'Global') {
    throw new EvalError(
      `SGlobal.serialize expects a Global obj; got '${obj.kind}'`,
      'global-serialize-failed',
    )
  }
  if (args.length !== 1) {
    throw new EvalError(
      `SGlobal.serialize expects 1 arg; got ${args.length}`,
      'global-serialize-failed',
    )
  }

  const value = args[0]!

  // The writer is handed the argument's static type (`mc.args(0).tpe`,
  // `methods.scala:1982`), falling back to the value-derived type only where
  // that static type holds ergots' own `SAny` (see `serializeType`). `extra`
  // is supplied by `evalMethodCall` (`eval/method-call.ts:147-152`):
  // `serialize` is registered at (106, 3), a MethodCall opcode, and the
  // PropertyCall path (zero args, no `extra`) is rejected by the length check
  // above before any read of `extra`.
  let T: SType
  try {
    T = serializeType(value, extra!.mc, ctx.treeVersion ?? 0)
  } catch (e) {
    if (e instanceof EvalError) throw e
    throw new EvalError(
      `Global.serialize failed: ${(e as Error).message}`,
      'global-serialize-failed',
      { cause: e },
    )
  }

  // StartWriterCost(10) — charged once, before the walk (matches JVM ordering:
  // startWriterCostCounter is installed before DataSerializer.serialize runs).
  ctx.addCost(10)

  // DynamicCost walk — charges per JVM SigmaByteWriter primitive write.
  // Throws EvalError 'global-serialize-failed' for unsupported/non-serializable T.
  // A value the JVM's DataSerializer.serialize (methods.scala:1982) fails on can fail
  // the walk too, e.g. a Box whose tree cannot be re-encoded (ErgoBoxCandidate.scala:142):
  // wrapped like the byte emission below. An EvalError (the cost limit) passes through.
  try {
    serializeCost(T, value, ctx)
  } catch (e) {
    if (e instanceof EvalError) throw e
    throw new EvalError(
      `Global.serialize failed: ${(e as Error).message}`,
      'global-serialize-failed',
      { cause: e },
    )
  }

  // Byte emission — separate from cost to avoid touching the byte-validated serializer.
  // Enforce MaxArrayLength (100,000 bytes) matching JVM methods.scala:2005.
  const w = new BoundedByteWriter(MAX_SERIALIZED_LENGTH)
  try {
    serializeSValue(T, value, ctx.treeVersion ?? 0, w)
  } catch (e) {
    throw new EvalError(
      `Global.serialize failed: ${(e as Error).message}`,
      'global-serialize-failed',
      { cause: e },
    )
  }

  // JVM `Global.serialize_eval` ends `Colls.fromArray(w.toBytes)`
  // (`data/shared/src/main/scala/sigma/ast/methods.scala:1983`) on an
  // `Array[Byte]` — the specialised `fromArray` branch
  // (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`).
  return byteColl(w.toBytes(), true)
}
