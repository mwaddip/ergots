/**
 * v6 (ErgoTree V3) SCollection method handlers — phase v6 P3.
 *
 * reverse (30), startsWith (31), endsWith (32), get (33). Registered with
 * minVersion:3 in eval/method-call.ts. obj + args arrive pre-evaluated from the
 * dispatcher. Receiver/arg-kind mismatches throw 'method-call-type-mismatch'
 * in evalCollGet and 'method-not-implemented' in reverse/startsWith/endsWith.
 *
 * JVM source: sigma/ast/methods.scala SCollectionMethods (v6Methods, :1211-1216).
 */
import type { SValue } from '../mir/types'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { scalaBoxedEqual } from './bin-op/relation'
import { endsWith, reversed, startsWith } from './_coll'

// reverse (12:30) — Append.costKind PerItemCost(20,2,100) on receiver length.
// JVM: methods.scala:1126-1141. tRange Coll[IV] (generic; resolved by P0).
export function evalCollReverse(obj: SValue, _args: SValue[], ctx: EvalContext): SValue {
  if (obj.kind !== 'Coll') {
    throw new EvalError(`SColl.reverse expects a Coll obj; got '${obj.kind}'`, 'method-not-implemented')
  }
  ctx.addPerItemCost(20, 2, 100, obj.items.length) // Append.costKind; methods.scala:1124
  // `CollOverArray.reverse` (CollsOverArrays.scala:59-66) calls
  // `builder.fromArray(reversed Array[A])` — specialisation preserved, pair
  // routing restores a pair shape on a plain-Tuple2 receiver.
  // `PairOfCols.reverse` (:384-394) reverses each side, pre-cutting the longer
  // side with its own `slice` where the lengths differ.
  return reversed(obj)
}

// startsWith (12:31) — Zip_CostKind PerItemCost(10, 1, 10) on RECEIVER length.
// JVM: methods.scala:1145-1161 (addSeqCost(Zip_CostKind, xs.length){ xs.startsWith(ys) } —
// the cost is charged BEFORE the method body; `Coll.startsWith`'s elements are uncosted).
// The method body's rule — specialised receiver casts the argument's array, pairs receiver
// delegates side by side or falls back to a Tuple2[] cast — is in `coll/ops.ts`
// (CollsOverArrays.scala:44, :398-401).
export function evalCollStartsWith(obj: SValue, args: SValue[], ctx: EvalContext): SValue {
  if (obj.kind !== 'Coll') {
    throw new EvalError(`SColl.startsWith expects a Coll obj; got '${obj.kind}'`, 'method-not-implemented')
  }
  ctx.addPerItemCost(10, 1, 10, obj.items.length) // Zip_CostKind on receiver length; methods.scala:1143,1158
  const prefix = args[0]
  if (args.length !== 1 || prefix === undefined || prefix.kind !== 'Coll') {
    throw new EvalError(`SColl.startsWith expects 1 Coll arg; got ${args.map((a) => a.kind).join(',')}`, 'method-not-implemented')
  }
  return { kind: 'Boolean', value: startsWith(obj, prefix, (a, b) => scalaBoxedEqual(a, b, ctx.treeVersion ?? 0)) }
}

// endsWith (12:32) — Zip_CostKind PerItemCost(10,1,10) on RECEIVER length.
// JVM: methods.scala:1165-1181. Same shape as `startsWith`: cost charged before the body,
// body is `CollsOverArrays.scala:46, :403-406`, rule in `coll/ops.ts`.
export function evalCollEndsWith(obj: SValue, args: SValue[], ctx: EvalContext): SValue {
  if (obj.kind !== 'Coll') {
    throw new EvalError(`SColl.endsWith expects a Coll obj; got '${obj.kind}'`, 'method-not-implemented')
  }
  ctx.addPerItemCost(10, 1, 10, obj.items.length) // Zip_CostKind on receiver length; methods.scala:1163,1178
  const suffix = args[0]
  if (args.length !== 1 || suffix === undefined || suffix.kind !== 'Coll') {
    throw new EvalError(`SColl.endsWith expects 1 Coll arg; got ${args.map((a) => a.kind).join(',')}`, 'method-not-implemented')
  }
  return { kind: 'Boolean', value: endsWith(obj, suffix, (a, b) => scalaBoxedEqual(a, b, ctx.treeVersion ?? 0)) }
}

// get (12:33) — ByIndex.costKind FixedCost(30). Total: 0<=i<len ? Some : None.
// JVM: methods.scala:1183-1189 (.withIRInfo(MethodCallIrBuilder) → stays a MethodCall).
// tRange Option[IV] (generic; resolved by P0).
export function evalCollGet(obj: SValue, args: SValue[], ctx: EvalContext): SValue {
  ctx.addCost(30) // ByIndex.costKind FixedCost(30); values.scala:1377, transformers.scala:285
  if (obj.kind !== 'Coll') {
    throw new EvalError(`SColl.get expects a Coll obj; got '${obj.kind}'`, 'method-call-type-mismatch')
  }
  const idx = args[0]
  if (args.length !== 1 || idx === undefined || idx.kind !== 'Int') {
    throw new EvalError(`SColl.get expects 1 Int arg; got ${args.map((a) => a.kind).join(',')}`, 'method-call-type-mismatch')
  }
  const i = idx.value
  const inBounds = i >= 0 && i < obj.items.length
  return { kind: 'Option', elem: obj.elem, value: inBounds ? obj.items[i]! : null }
}
