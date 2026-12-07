/**
 * `MethodCall` + `PropertyCall` dispatcher — routes to per-method handlers
 * via a (typeId, methodId) registry.
 *
 * The JVM evaluates the receiver, charges 4, resolves any fixed-method
 * descriptors, then evaluates the arguments (`values.scala:1361-1399`).
 *
 * The registry is module-internal. Handlers are registered inline below the
 * dispatcher definition (in this same file) — keeping co-location simple
 * while the registry size is moderate (8 entries as of Task 7; 15 after
 * phase 2h-b Tier 1; 21 after phase 2h-b Tier 2). Tier-1 AND Tier-2 SAvlTree
 * handlers (typeId=100, methodIds 1..7 and 9..14) live in `./savltree.ts`
 * — the wrappers here only forward to those exports.
 *
 * Error codes originated here:
 *   'method-not-implemented'    — dispatcher hit a (typeId, methodId) not in the registry and not in
 *                                  the JVM-unbound set; also used for internal missing-extra guards
 *                                  and defensive shape guards in several handlers.
 *   'method-call-type-mismatch' — catalogued MethodCall / PropertyCall receiver, arity, or argument
 *                                  runtime class disagrees with the reflected JVM parameter type
 *                                  (SMethod.scala:92-100,119-125; values.scala:1361-1379).
 *   'context-obj-not-context'   — thrown by SContext.dataInputs handler when obj is not Context;
 *                                  also reused by SContext.preHeader (Task 6) for the same shape.
 *   'avl-tree-obj-not-avl-tree' — thrown by the 7 SAvlTree Tier-1 accessor handlers AND the 6
 *                                  Tier-2 verification op handlers when obj is not AvlTree
 *                                  (defensive; unreachable for parser-produced trees).
 *                                  Code originated in `./savltree.ts` (phase 2h-b Tier 1).
 *   'avl-tree-proof-failed'     — thrown by `get` (any fail) / `getMany` (any fail, ≥1 key) /
 *                                  `insert` at treeVersion<3 with ≥1 op (F4 JVM-canonical surface;
 *                                  contains/update/remove/insertOrUpdate never throw it — see the
 *                                  authoritative taxonomy entry in `./errors.ts` and the per-handler
 *                                  doc-comments in savltree.ts). Code originated in `./savltree.ts`
 *                                  (phase 2h-b Tier 2 / Phase F; surface narrowed in F4).
 *   'header-obj-not-header'     — thrown by the 15 SHeader property accessor handlers (typeId 104,
 *                                  methodIds 1-15) when obj is not a Header SValue.
 *                                  Code originated in `./sheader.ts` (phase 2h-c.1).
 *
 * Codes callers may also observe (owned by other modules):
 *   'cost-limit-exceeded'       — thrown by ctx.addCost() in eval-context.ts when jitCostLimit is reached.
 *   'context-field-missing'     — thrown by the SContext.preHeader and SContext.selfBoxIndex handlers when
 *                                  ctx.preHeader === undefined; code originated in global-vars.ts / get-var.ts.
 */

import type { ErgoBox, Expr, MethodCall, PropertyCall, SType, SValue } from '../mir/types'
import type { Header } from '@ergots/scorex'
import { GROUP_GENERATOR_BYTES } from './_group-generator'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { activatedScriptVersion } from './_activated-version'
import { hasSAny } from '../mir/stype-helpers'
import { methodRangeTpe } from '../mir/expr-tpe'
import { ExprTpeError } from '../mir/expr-tpe-error'
import { specializeMethodRange } from '../mir/method-signatures'
import { MAP_SIGNATURE, canSpecializeMapper, evalStaticExprType } from './_eval-call-tpe'
import { evalExpr } from './eval'
import { assertCheckedNode } from './_check-type'
import { boxBytesOf, boxIdOf } from './_box-id'
import { boxBytesWithoutRefOf } from '../wire/ergo-box-bytes'
import { STypeSerializeError } from '../wire/serialize-stype'
import { sValueEquals } from './bin-op/relation'
import { decodePoint, pointAdd, pointNegate, encodePoint, expPoint } from '../crypto/secp256k1'
import {
  evalSAvlTreeContains,
  evalSAvlTreeDigest,
  evalSAvlTreeEnabledOperations,
  evalSAvlTreeGet,
  evalSAvlTreeGetMany,
  evalSAvlTreeInsert,
  evalSAvlTreeInsertOrUpdate,
  evalSAvlTreeIsInsertAllowed,
  evalSAvlTreeIsRemoveAllowed,
  evalSAvlTreeIsUpdateAllowed,
  evalSAvlTreeKeyLength,
  evalSAvlTreeRemove,
  evalSAvlTreeUpdate,
  evalSAvlTreeUpdateDigest,
  evalSAvlTreeUpdateOperations,
  evalSAvlTreeValueLengthOpt,
} from './savltree'
import { evalSCollFlatMap } from './scoll-flat-map'
import { xorWithCosting } from './xor'
import { evalMappedCollection } from './coll-map'
import { evalCollReverse, evalCollGet, evalCollStartsWith, evalCollEndsWith } from './scoll-v6'
import {
  assertRuntimeType,
  byteColl,
  fromArray,
  getOrElse as collGetOrElse,
  indices as collIndices,
  patch as collPatch,
  updateMany as collUpdateMany,
  updated as collUpdated,
  zip as collZip,
} from './_coll'
import { evalGlobalDeserializeTo } from './global-deserialize-to'
import { evalGlobalFromBigEndianBytes } from './global-from-bigendian-bytes'
import { evalGlobalEncodeNbits } from './global-encode-nbits'
import { evalGlobalDecodeNbits } from './global-decode-nbits'
import { evalGlobalPowHit } from './global-pow-hit'
import { evalGlobalSerialize } from './global-serialize'
import { numericV6Handlers } from './_numeric-v6'
import { readBoxRegister } from './extract-register-as'
import { sTypeEquals } from '../mir/stype-helpers'
import { evalSOptionMap } from './soption-map'
import { evalSOptionFilter } from './soption-filter'
import { umod, umodInverse } from './_ubi-modular'
import {
  evalSHeaderId,
  evalSHeaderVersion,
  evalSHeaderParentId,
  evalSHeaderAdProofsRoot,
  evalSHeaderStateRoot,
  evalSHeaderTransactionsRoot,
  evalSHeaderTimestamp,
  evalSHeaderNBits,
  evalSHeaderHeight,
  evalSHeaderExtensionRoot,
  evalSHeaderMinerPk,
  evalSHeaderPowOnetimePk,
  evalSHeaderPowNonce,
  evalSHeaderPowDistance,
  evalSHeaderVotes,
  evalSHeaderCheckPow,  // NEW phase 2h-c.2
} from './sheader'

// Module-level SType singletons used in handler helpers.
// SBox — element type for dataInputsCollOf.
// SHeader — element type for headersCollOf.
const SBOX: SType = { tag: 'SBox' }
const SHEADER: SType = { tag: 'SHeader' }

export type HandlerFn = (
  obj: SValue,
  args: SValue[],
  ctx: EvalContext,
  explicitTypeArgs: Record<string, SType>,
  // Phase 2h-f: optional 5th arg for handlers that need the originating
  // MethodCall MIR node (for static type access not on the runtime Closure
  // SValue, e.g. SColl.flatMap's elem-type check) + the caller's Env
  // (for env-extend during per-item body eval). 41 of 43 existing handlers
  // (post-2h-f) ignore this arg via TS structural typing.
  extra?: { mc: MethodCall; env: Env }
) => SValue

interface HandlerEntry {
  handler: HandlerFn
  minVersion?: number // optional ErgoTreeVersion gate; undefined = always callable
  runtimeDescriptor?: 'type-argument' | 'option-result' | 'option-elem'
}

function handlerKey(typeId: number, methodId: number): string {
  return `${typeId}:${methodId}`
}

const HANDLERS = new Map<string, HandlerEntry>()

type PrimitiveInteger = 'Byte' | 'Short' | 'Int' | 'Long'

const integerWidth: Record<PrimitiveInteger, number> = { Byte: 8, Short: 16, Int: 32, Long: 64 }

// Primitive parameter positions from the reflective JVM bindings in methods.scala.
// SMethod.invokeFixed bypasses reflection for userDefinedInvoke, including numeric shifts.
const reflectedIntegerArgs = new Map<string, ReadonlyArray<readonly [number, PrimitiveInteger]>>([
  ['12:2', [[0, 'Int']]], // getOrElse_eval (:839)
  ['12:10', [[0, 'Int']]], // apply (:941)
  ['12:19', [[0, 'Int'], [2, 'Int']]], // patch_eval (:1024)
  ['12:20', [[0, 'Int']]], // updated_eval (:1044)
  ['12:26', [[1, 'Int']]], // indexOf_eval (:1080)
  ['12:33', [[0, 'Int']]], // get (:1183)
  ['99:19', [[0, 'Int']]], // getReg (:1338)
  ['101:12', [[0, 'Short'], [1, 'Byte']]], // getVarFromInput (:1755)
  ['106:7', [[0, 'Long']]], // decodeNbits (:1943)
  ['106:8', [[0, 'Int'], [4, 'Int']]], // powHit_eval (:1897)
])

/** JRMethod.invoke (JavaImpl.scala:136-138) unboxes and widens primitive arguments. */
function widenReflectiveArguments(key: string, args: SValue[]): void {
  for (const [index, target] of reflectedIntegerArgs.get(key) ?? []) {
    const arg = args[index]
    if (arg?.kind !== 'Byte' && arg?.kind !== 'Short' && arg?.kind !== 'Int') continue
    if (integerWidth[arg.kind] >= integerWidth[target]) continue
    if (target === 'Long') {
      args[index] = { kind: 'Long', value: BigInt(arg.value) }
    } else if (target === 'Int' || target === 'Short') {
      args[index] = { kind: target, value: arg.value }
    }
  }
}

export function evalMethodCall(e: MethodCall, env: Env, ctx: EvalContext): SValue {
  return evalCall(e, e.args, env, ctx, { mc: e, env })
}

/** The JVM uses MethodCall.eval for a zero-argument property (values.scala:1351,1361-1389). */
export function evalPropertyCall(e: PropertyCall, env: Env, ctx: EvalContext): SValue {
  return evalCall(e, [], env, ctx, undefined)
}

/**
 * Resolve the JVM-specialized `method.stype.tRange` of a `MethodCall` or `PropertyCall`
 * BEFORE `MethodCall.tpe`'s second explicit substitution (`MethodCallSerializer.scala:77-97`,
 * `SMethod.scala:108-115`), returning `undefined` only if a hand-built MIR node raises
 * `ExprTpeError`.
 */
function resolveMethodRangeType(e: MethodCall | PropertyCall, treeVersion: number): SType | undefined {
  try {
    return methodRangeTpe(e, treeVersion)
  } catch (err) {
    if (err instanceof ExprTpeError) return undefined
    throw err
  }
}

/**
 * Shared call evaluation mirroring JVM `MethodCall.eval` (`values.scala:1360-1391`) and
 * `SMethod.evalMethod` / `invokeFixed` descriptor conversion (`SMethod.scala:108-114`):
 * evaluate receiver, charge overhead 4, resolve fixed-method type descriptors, evaluate args,
 * then dispatch the handler (including reflective-eval misses).
 */
function evalCall(
  e: MethodCall | PropertyCall,
  argExprs: Expr[],
  env: Env,
  ctx: EvalContext,
  extra: { mc: MethodCall; env: Env } | undefined
): SValue {
  const obj = evalExpr(e.obj, env, ctx)
  ctx.addCost(4)
  const { typeId, methodId, explicitTypeArgs } = e
  const key = handlerKey(typeId, methodId)
  const entry = HANDLERS.get(key)
  // MethodCall.eval resolves fixed-method descriptors after the overhead and
  // before evaluating arguments or charging the method's own cost.
  // SMethod.extraDescriptors runs stypeToRType on the specialized method's mtype
  // (after first explicit substitution AND argument unification, BEFORE MethodCall.tpe's
  // second explicit substitution: MethodCallSerializer.scala:77-94, SMethod.scala:108-115),
  // so e.g. Global.some[Q](1) unifies Q := SInt -> Option[SInt], while
  // Global.fromBigEndianBytes[SFunc([Int], Int, [T])] still sees tpeParams=[T] and rejects here.
  if (entry?.runtimeDescriptor !== undefined && (ctx.treeVersion ?? 0) >= (entry.minVersion ?? 0)) {
    const explicitT = explicitTypeArgs['T']
    if (explicitT !== undefined) {
      const rangeTpe = resolveMethodRangeType(e, ctx.treeVersion ?? 0)
      let descriptorTpe: SType
      if (entry.runtimeDescriptor === 'option-elem') {
        // SBox.getReg (methods.scala:1342) and SContext.getVarFromInput (methods.scala:1760)
        // pass m.stype.tRange.asOption.elemType to stypeToRType.
        descriptorTpe = rangeTpe?.tag === 'SOption' ? rangeTpe.elem : (rangeTpe ?? explicitT)
      } else if (entry.runtimeDescriptor === 'option-result') {
        descriptorTpe = rangeTpe ?? { tag: 'SOption' as const, elem: explicitT }
      } else {
        descriptorTpe = rangeTpe ?? explicitT
      }
      assertRuntimeType(descriptorTpe)
    }
  }
  const args = argExprs.map((arg) => evalExpr(arg, env, ctx))
  if (entry === undefined) {
    rejectUnboundJvmMethod(typeId, methodId, ctx)
    throw new EvalError(
      `method not implemented: typeId=${typeId}, methodId=${methodId}`,
      'method-not-implemented'
    )
  }
  if (entry.minVersion !== undefined && (ctx.treeVersion ?? 0) < entry.minVersion) {
    throw new EvalError(
      `method ${typeId}:${methodId} requires tree version >= ${entry.minVersion}, got ${ctx.treeVersion ?? 0}`,
      'tree-version-too-low'
    )
  }
  widenReflectiveArguments(key, args)
  return entry.handler(obj, args, ctx, explicitTypeArgs, extra)
}

/** SMethod.scala:92-101,128-162 resolves the fixed method or the companion's `_eval` method. */
function rejectUnboundJvmMethod(typeId: number, methodId: number, ctx: EvalContext): void {
  const register = typeId === 99 && (methodId === 7 || (methodId >= 9 && methodId <= 18))
  const contextVar = typeId === 101 && methodId === 11
  const optionDefault = typeId === 36 && methodId === 4
  const collection = typeId === 12 && methodId >= 4 && methodId <= 9
  const numeric = ((typeId >= 2 && typeId <= 6) || typeId === 9) && methodId >= 1 && methodId <= 5
  const sigmaProp = typeId === 8 && (methodId === 1 || methodId === 2)
  if (register || contextVar || optionDefault || collection || numeric || sigmaProp) {
    // Fixed-cost reflection runs inside addFixedCost (values.scala:1364-1378):
    // Box.getRegV5 / R0..R9 charge ExtractRegisterAs (50), Context.getVar charges
    // GetVar (10), and Option.getOrElse charges OptionGetOrElse (20) before failing.
    // PerItemCost / null-cost unbound methods (12:4-9, 8:1-2, numeric 1-5) fail before costing.
    if (register) ctx.addCost(50)
    if (contextVar) ctx.addCost(10)
    if (optionDefault) ctx.addCost(20)
    throw new EvalError(`JVM has no evaluator binding for method ${typeId}:${methodId}`, 'unsupported-eval-node')
  }
}

// ---------- Handler registration ----------

/** JVM method implementations are resolved by SMethod.scala:90-123,139-161. */
function registerHandlers(): void {
  // SCollection methods.scala:821-866. getOrElse and map use companion `_eval` bindings.
  HANDLERS.set(handlerKey(12, 1), { handler: (obj, args, ctx) => {
    ctx.addCost(14)
    if (obj.kind !== 'Coll' || args.length !== 0) {
      throw new EvalError('Coll.size requires a collection and zero arguments', 'method-call-type-mismatch')
    }
    return { kind: 'Int', value: obj.items.length }
  } })
  HANDLERS.set(handlerKey(12, 2), { handler: (obj, args, ctx, _typeArgs, extra) => {
    const [index, fallback] = args
    if (obj.kind !== 'Coll' || args.length !== 2 || index?.kind !== 'Int' || fallback === undefined) {
      throw new EvalError('Coll.getOrElse requires a collection, Int index, and default', 'method-call-type-mismatch')
    }
    if (extra === undefined) {
      throw new EvalError('Coll.getOrElse requires extra={mc, env}; got undefined (programming error)', 'method-not-implemented')
    }
    ctx.addCost(30)
    assertCheckedNode(extra.mc.args[1]!, fallback, ctx)
    return collGetOrElse(obj, index.value, fallback)
  } })
  // Coll.map (12:3): JVM `map_eval` (`methods.scala:862-866`) converts `mc.tpe.elemType`
  // from the specialised call (`SMethod.scala:177-199`, `MethodCallSerializer.scala:84-96`).
  // Recover the receiver and mapper JVM static types via `evalStaticExprType` (using the
  // eval-only signature table and parse-order `ValUse` bindings) so incompatible mapper
  // argument types keep `OV` unspecialised and reject via `assertRuntimeType` before
  // `MapCollection.costKind` is charged. Falls back to the mapper's declared range when an
  // operand still carries an unrecoverable ergots-own `SAny`.
  HANDLERS.set(handlerKey(12, 3), {
    handler: (obj, args, ctx, _typeArgs, extra) => {
      const mapper = args[0]
      if (obj.kind !== 'Coll' || args.length !== 1 || mapper?.kind !== 'Lambda' || mapper.closure.argIds.length !== 1) {
        throw new EvalError('Coll.map requires a collection and unary function', 'method-call-type-mismatch')
      }
      if (extra === undefined) {
        throw new EvalError('Coll.map requires extra={mc, env}; got undefined (programming error)', 'method-not-implemented')
      }
      const tv = ctx.treeVersion ?? 0
      const mc = extra.mc
      const mapperExpr = mc.args[0]!
      const effectiveReceiverTpe = evalStaticExprType(mc.obj, tv)
      const mapperTpe = evalStaticExprType(mapperExpr, tv)
      let outElemTpe: SType | null
      if (!hasSAny(effectiveReceiverTpe) && canSpecializeMapper(mapperTpe)) {
        const specialized = specializeMethodRange(
          MAP_SIGNATURE,
          effectiveReceiverTpe,
          [mapperTpe],
          mc.explicitTypeArgs,
        )
        outElemTpe = specialized.tag === 'SColl' ? specialized.elem : null
      } else {
        outElemTpe = mapperTpe.tag === 'SFunc' ? mapperTpe.result : null
      }
      return evalMappedCollection(obj, mapper, outElemTpe, ctx)
    },
  })
  // SBox.tokens (PropertyCall, typeId=99, methodId=8)
  // Source: JVM `CBox.scala:56-58` (`tokens` reads register R2 via `getReg`).
  // Cost 15 (Pattern A within handler). Returns Coll[(Coll[Byte], Long)].
  HANDLERS.set(handlerKey(99, 8), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(15)
    if (obj.kind !== 'Box') {
      throw new EvalError(
        `SBox.tokens expects a Box obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1 (spec: error-taxonomy decision)
      )
    }
    return readBoxRegister(obj.value, 2)!.value
  } })

  // ---- SBox accessor METHOD-forms (PropertyCall, typeId=99, methodIds 1..6) — v6 batch-6 (Ask 19) ----
  // The JVM catalogues the SBox accessors as `commonBoxMethods` (present from
  // v5Methods, NO version gate); `MethodCall.eval` evaluates ANY catalogued
  // FixedCost method via invokeFixed reflection (values.scala:1332-1351). So a
  // hand-crafted `PropertyCall(99, N)` tree EVALUATES JVM-side, where ergots —
  // registering only the op-forms (ExtractAmount … ExtractCreationInfo) plus
  // 99:8 tokens / 99:19 getReg — threw 'method-not-implemented' on the
  // method-forms (sigma-rust diverges identically; convergence routed to SANTA).
  // Adversarial-only: honest compilers emit the op-forms (which we handle), but
  // a hand-crafted method-form tree is a real us-vs-JVM fork (full adversarial
  // weight). Each handler charges the SAME op-form cost and returns the SAME
  // value as its op-form twin on the already-eval'd box; the PropertyCall
  // envelope addCost(4) + receiver ConstantPlaceholder visit(1) (evalPropertyCall
  // above) supply the +5, so the blessed method-form totals are 13/15/17/17/17/21
  // (= op-form 8/10/12/12/12/16 + 5). Charge the op-form cost only; the vector's
  // receiver produces the +5. NO version gate (all-version). Wire = PropertyCall
  // (0xdb), per the zero-arg-method convention. Blessed:
  // conformance/v5/authored/Box.accessor_method_form.json. Defensive obj-kind
  // guard reuses 'method-not-implemented' (error-taxonomy option 1, as 99:8/99:19).

  // SBox.value (99:1) — op-form ExtractAmount (extract-amount.ts), cost 8.
  HANDLERS.set(handlerKey(99, 1), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(8)
    if (obj.kind !== 'Box') {
      throw new EvalError(`SBox.value expects a Box obj; got '${obj.kind}'`, 'method-not-implemented')
    }
    // Signed-i64 view of the u64 wire field (mirrors ExtractAmount).
    return { kind: 'Long', value: BigInt.asIntN(64, obj.value.value) }
  } })

  // SBox.propositionBytes (99:2) — op-form ExtractScriptBytes (extract-script-bytes.ts), cost 10.
  HANDLERS.set(handlerKey(99, 2), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'Box') {
      throw new EvalError(`SBox.propositionBytes expects a Box obj; got '${obj.kind}'`, 'method-not-implemented')
    }
    // JVM `box.propositionBytes` is specialised — `CBox.scala:27`
    // `Colls.fromArray(ebox.propositionBytes)` under the concrete `Byte` type.
    return byteColl(obj.value.ergoTreeBytes, true)
  } })

  // SBox.bytes (99:3) — op-form ExtractBytes (extract-bytes.ts), cost 12.
  HANDLERS.set(handlerKey(99, 3), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(12)
    if (obj.kind !== 'Box') {
      throw new EvalError(`SBox.bytes expects a Box obj; got '${obj.kind}'`, 'method-not-implemented')
    }
    // JVM `.bytes` basis: parse-retained slice, canonical re-serialization only
    // for constructed boxes (shared with box-EQ + 99:5 id via boxBytesOf/boxIdOf).
    // Specialised — `CBox.scala:25` `Colls.fromArray(ebox.bytes)` under `Byte`.
    return byteColl(boxBytesOf(obj.value), true)
  } })

  // SBox.bytesWithoutRef (99:4) — op-form ExtractBytesWithNoRef (extract-bytes-with-no-ref.ts), cost 12.
  HANDLERS.set(handlerKey(99, 4), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(12)
    if (obj.kind !== 'Box') {
      throw new EvalError(`SBox.bytesWithoutRef expects a Box obj; got '${obj.kind}'`, 'method-not-implemented')
    }
    // ALWAYS canonical re-serialization (no retained candidate slice JVM-side).
    // Specialised — `CBox.scala:26` `Colls.fromArray(ebox.bytesWithNoRef)` under `Byte`.
    try {
      return byteColl(boxBytesWithoutRefOf(obj.value, ctx.treeVersion ?? 0), true)
    } catch (e) {
      if (e instanceof STypeSerializeError) {
        throw new EvalError(`SBox.bytesWithoutRef serialization failed: ${e.message}`, 'serialize-failed', { cause: e })
      }
      throw e
    }
  } })

  // SBox.id (99:5) — op-form ExtractId (extract-id.ts), cost 12.
  HANDLERS.set(handlerKey(99, 5), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(12)
    if (obj.kind !== 'Box') {
      throw new EvalError(`SBox.id expects a Box obj; got '${obj.kind}'`, 'method-not-implemented')
    }
    // blake2b256 over the `.bytes` basis: Box.id == blake2b256(Box.bytes) by
    // construction (boxIdOf shares boxBytesOf). Specialised — `CBox.scala:24`
    // `Colls.fromArray(ebox.id)` under the concrete `Byte` type.
    return byteColl(boxIdOf(obj.value), true)
  } })

  // SBox.creationInfo (99:6) — op-form ExtractCreationInfo (extract-creation-info.ts), cost 16.
  HANDLERS.set(handlerKey(99, 6), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(16)
    if (obj.kind !== 'Box') {
      throw new EvalError(`SBox.creationInfo expects a Box obj; got '${obj.kind}'`, 'method-not-implemented')
    }
    // Tuple[Int, Coll[Byte]] = (creationHeight as i32, txId ++ BE-u16 index).
    return readBoxRegister(obj.value, 3)!.value
  } })

  // SContext.dataInputs (PropertyCall, typeId=101, methodId=1)
  // Source: ergotree-interpreter/src/eval/scontext.rs:17-31 — DATA_INPUTS_EVAL_FN
  // Cost 15 (Pattern A within handler). Returns Coll[Box] from ctx.dataInputs ?? [].
  HANDLERS.set(handlerKey(101, 1), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(15)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.dataInputs expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    return dataInputsCollOf(ctx.dataInputs ?? [])
  } })

  // SContext.preHeader (PropertyCall, typeId=101, methodId=3)
  // Source: ergotree-interpreter/src/eval/scontext.rs:72-81 — PRE_HEADER_EVAL_FN
  // Pattern A cost 15 (charged before obj check). Returns { kind: 'PreHeader', value: ctx.preHeader }.
  HANDLERS.set(handlerKey(101, 3), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(15)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.preHeader expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context' // reuses existing code (also used by SContext.dataInputs)
      )
    }
    if (ctx.preHeader === undefined) {
      throw new EvalError(
        `SContext.preHeader: ctx.preHeader is undefined`,
        'context-field-missing'
      )
    }
    return { kind: 'PreHeader', value: ctx.preHeader }
  } })

  // SContext.minerPubKey (PropertyCall, typeId=101, methodId=10)
  // Source: ergotree-interpreter/src/eval/scontext.rs:101-115 — MINER_PUBKEY_EVAL_FN
  // Descriptor: ergotree-ir/src/types/scontext.rs:151-164 — returns SColl(SByte).
  // Pattern A cost 20 (charged before obj check). Returns the 33-byte
  // SEC1-compressed secp256k1 miner pubkey as Coll[Byte] — our PreHeader.minerPk
  // is already stored in that form (mir/types.ts:184), byte-equivalent to
  // sigma-rust's `EcPoint::sigma_serialize_bytes()`.
  HANDLERS.set(handlerKey(101, 10), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(20)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.minerPubKey expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    if (ctx.preHeader === undefined) {
      throw new EvalError(
        `SContext.minerPubKey: ctx.preHeader is undefined`,
        'context-field-missing'
      )
    }
    // JVM `ErgoLikeContext.toSigmaContext()` hands the `CContext` constructor
    // `preHeader.minerPk.getEncoded`
    // (`interpreter/shared/src/main/scala/org/ergoplatform/ErgoLikeContext.scala:171`),
    // which is `CGroupElement.getEncoded`
    // (`core/shared/src/main/scala/sigma/data/CGroupElement.scala:16`):
    // `Colls.fromArray(GroupElementSerializer.toBytes(wrappedValue))` on an
    // `Array[Byte]` — specialised. The handler reads back from
    // `ctx.preHeader.minerPk`, the already-serialised bytes.
    return byteColl(ctx.preHeader.minerPk, true)
  } })

  // SContext.selfBoxIndex (PropertyCall, typeId=101, methodId=8)
  // Source: ergotree-interpreter/src/eval/scontext.rs:33-57 — SELF_BOX_INDEX_EVAL_FN
  // Descriptor: ergotree-ir/src/types/scontext.rs:124 — returns SInt.
  // Pattern A cost 20 (charged before obj check). Returns 0-based index of
  // ctx.selfBox in ctx.inputs, OR -1 for blocks with activated_script_version < V2.
  //
  // Activated-script-version gate (JVM bug #603 compat): below V2 this arm returns -1
  // unconditionally (the JVM's CostingDataContext.scala reference-equality `eq` branch,
  // which never finds SELF in inputs); at V2 and above it returns the real index. Gate
  // is on BLOCK version, not tree version. The activated version comes from the context
  // (its own field, else `preHeader.version - 1` wrapped as a signed byte); see
  // `_activated-version.ts`. From mainnet block 342,964 this arm is reachable.
  //
  // Box equality: validate-tx.ts sets `ctx.selfBox = inputBoxes[inputIndex]`
  // (same object reference as the corresponding entry in `ctx.inputs`), so
  // `inputs.indexOf(selfBox)` (reference equality) gives the right index.
  HANDLERS.set(handlerKey(101, 8), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(20)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.selfBoxIndex expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    const activatedVersion = activatedScriptVersion(ctx, 'SContext.selfBoxIndex')
    if (activatedVersion < 2) {
      return { kind: 'Int', value: -1 }
    }
    if (ctx.selfBox === undefined || ctx.inputs === undefined) {
      throw new EvalError(
        `SContext.selfBoxIndex: ctx.${ctx.selfBox === undefined ? 'selfBox' : 'inputs'} is undefined`,
        'context-field-missing'
      )
    }
    const idx = ctx.inputs.indexOf(ctx.selfBox)
    if (idx === -1) {
      throw new EvalError(
        `SContext.selfBoxIndex: ctx.selfBox not found in ctx.inputs (` +
          `${ctx.inputs.length} inputs) — chain invariant violated`,
        'context-field-missing'
      )
    }
    return { kind: 'Int', value: idx }
  } })

  // SPreHeader.parentId (PropertyCall, typeId=105, methodId=2)
  // Source: ergotree-interpreter/src/eval/spreheader.rs:14-18 — PARENT_ID_EVAL_FN
  // Descriptor: ergotree-ir/src/types/spreheader.rs:20,53-58 — returns SColl(SByte).
  // Pattern A cost 10 (charged before obj check). Returns the 32-byte
  // parentId as Coll[Byte] — contrast with SPreHeader.minerPk (105:6) which
  // returns SGroupElement of a raw 33-byte pubkey.
  HANDLERS.set(handlerKey(105, 2), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.parentId expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    // JVM `preHeader.parentId` is PLAIN. `CPreHeader.scala:9-17` carries
    // `parentId: Coll[Byte]` as a stored field; the chain's deserializer
    // wraps the 32 wire bytes with `.toColl` (`ArrayOps[T: RType].toColl`,
    // `core/shared/src/main/scala/sigma/Extensions.scala:16-19`), which calls
    // `Colls.fromArray` at an ERASED `Byte` parameter — the generic branch,
    // not the specialised one. Blessed-row pin: SANTA
    // `Coll.patch_array_class_context_v6` row
    // `ctx-patch-B.preHeader.parentId-Zconst0-v3-a3#551`
    // (`CONTEXT.preHeader.parentId.patch(0, <empty Coll[Boolean]>, 0)`)
    // answers with a value; its header twin
    // `ctx-patch-B.header.parentId-Zconst0-v3-a3#343` errors — the signature
    // of a plain receiver and a specialised one.
    return byteColl(obj.value.parentId, false)
  } })

  // SPreHeader.timestamp (PropertyCall, typeId=105, methodId=3)
  // Source: ergotree-interpreter/src/eval/spreheader.rs:20-24 — TIMESTAMP_EVAL_FN
  // Pattern A cost 10 (charged before obj check). Returns Long.
  // sigma-rust spreheader.rs / JVM PreHeader.toLong — same signed i64 view as SHeader.timestamp.
  HANDLERS.set(handlerKey(105, 3), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.timestamp expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    return { kind: 'Long', value: BigInt.asIntN(64, obj.value.timestamp) }
  } })

  // SPreHeader.height (PropertyCall, typeId=105, methodId=5)
  // Source: ergotree-interpreter/src/eval/spreheader.rs:32-36 — HEIGHT_EVAL_FN
  // Descriptor: ergotree-ir/src/types/spreheader.rs:26,73-77 — returns SType::SInt.
  // Pattern A cost 10 (charged before obj check). Returns height as Int (i32).
  // PreHeader.height in mir/types.ts:182 is already a JS number — fits i32.
  HANDLERS.set(handlerKey(105, 5), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.height expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    return { kind: 'Int', value: obj.value.height }
  } })

  // SPreHeader.minerPk (PropertyCall, typeId=105, methodId=6)
  // Source: ergotree-interpreter/src/eval/spreheader.rs:38-42 — MINER_PK_EVAL_FN
  // Descriptor: ergotree-ir/src/types/spreheader.rs:79-84 — returns SGroupElement.
  // Pattern A cost 10 (charged before obj check). Returns the raw 33-byte
  // SEC1-compressed secp256k1 miner pubkey as SGroupElement — NOT serialized
  // to Coll[Byte] (cf. SContext.minerPubKey at 101:10, which calls
  // sigma_serialize_bytes). Our PreHeader.minerPk is already a 33-byte
  // Uint8Array (mir/types.ts:184), exactly the SValue.GroupElement encoding.
  HANDLERS.set(handlerKey(105, 6), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.minerPk expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    return { kind: 'GroupElement', value: obj.value.minerPk }
  } })

  // SPreHeader.version (PropertyCall, typeId=105, methodId=1)
  // Source (JVM canonical): methods.scala:1841 (SPreHeaderMethods) — all 7
  // accessors FixedCost(JitCost(10)). Returns SByte. NO version gate (v1+).
  // Pattern A cost 10 (charged before obj check). Sign-extends the u8 version
  // to a signed i8 Byte, mirroring SHeader.version (sheader.ts:60).
  HANDLERS.set(handlerKey(105, 1), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.version expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    return { kind: 'Byte', value: (obj.value.version << 24) >> 24 }
  } })

  // SPreHeader.nBits (PropertyCall, typeId=105, methodId=4)
  // Source (JVM canonical): methods.scala:1844 (SPreHeaderMethods) —
  // FixedCost(JitCost(10)). Returns SLong. NO version gate (v1+).
  // Pattern A cost 10 (charged before obj check). nBits is a u32 number; the
  // accessor is typed SLong, so BigInt(nBits) — a POSITIVE Long up to 2^32-1
  // (NOT a signed-i64 view like timestamp).
  HANDLERS.set(handlerKey(105, 4), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.nBits expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    return { kind: 'Long', value: BigInt(obj.value.nBits) }
  } })

  // SPreHeader.votes (PropertyCall, typeId=105, methodId=7)
  // Source (JVM canonical): methods.scala:1847 (SPreHeaderMethods) —
  // FixedCost(JitCost(10)). Returns Coll[Byte] (3 bytes). NO version gate (v1+).
  // Pattern A cost 10 (charged before obj check). Same route as
  // SPreHeader.parentId (105:2) — a PLAIN `Coll[Byte]`.
  HANDLERS.set(handlerKey(105, 7), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'PreHeader') {
      throw new EvalError(
        `SPreHeader.votes expects a PreHeader obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    // JVM `preHeader.votes` is PLAIN, same route as `parentId` (105:2):
    // `CPreHeader.scala:9-17` stores `votes: Coll[Byte]`, built by the
    // chain's deserializer through `.toColl` at an ERASED `Byte` parameter
    // (`sigma.Extensions.scala:16-19`).
    return byteColl(obj.value.votes, false)
  } })

  // SColl.indexOf (MethodCall, typeId=12, methodId=26)
  // Source: ergotree-interpreter/src/eval/scoll.rs:21-50 — INDEX_OF_EVAL_FN
  // Cost (JVM indexOf_eval): per-comparison element eq cost during the scan +
  // PerItemCost(20,10,2) over ITERATIONS performed, charged after. 'from < 0'
  // clamped to 0. Returns Int index or -1.
  HANDLERS.set(handlerKey(12, 26), { handler: (obj, args, ctx, _explicitTypeArgs) => {
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SColl.indexOf expects a Coll obj; got '${obj.kind}'`,
        'method-call-type-mismatch'
      )
    }
    const n = obj.items.length
    if (args.length !== 2) {
      throw new EvalError(
        `SColl.indexOf expects 2 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    const [target, fromArg] = args as [SValue, SValue]
    if (fromArg.kind !== 'Int') {
      throw new EvalError(
        `SColl.indexOf expects 'from' to be Int; got '${fromArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    // JVM `indexOf_eval` (methods.scala:1080-1097): scan from `start`, charging
    // the element eq cost per comparison via `equalDataValues`, THEN charge
    // PerItemCost(20,10,2) over the ITERATIONS performed (`i - start`) — not the
    // full input length. Our prior code charged full-length up-front and used the
    // uncharged `primitiveValueEqual`, diverging from JVM on BOTH; sigma-rust
    // shares it (scoll.rs:31 full-length + bare `==`). Routed in santa
    // prompts/ergots-v5-divergences.md §B3. JVM canonical. `sValueEquals` charges
    // the element-type eq cost (mirrors equalDataValues) and returns equality.
    const from = Math.max(0, fromArg.value)
    let foundIdx = -1
    let i = from
    while (i < n) {
      const eq = sValueEquals(obj.items[i]!, target, ctx)
      i++
      if (eq) {
        foundIdx = i - 1
        break
      }
    }
    ctx.addPerItemCost(20, 10, 2, i - from)
    return { kind: 'Int', value: foundIdx }
  } })

  // SGlobal.groupGenerator (PropertyCall, typeId=106, methodId=1)
  // Source: methods.scala:1871-1874, values.scala:738-741 — FixedCost(10),
  // zero-parameter SigmaDslBuilder.groupGenerator() (SMethod.scala:92-101,
  // JavaImpl.scala:136). Charges 10 before receiver and arity checks.
  HANDLERS.set(handlerKey(106, 1), { handler: (obj, args, ctx, _explicitTypeArgs) => {
    ctx.addCost(10)
    if (obj.kind !== 'Global') {
      throw new EvalError(
        `SGlobal.groupGenerator expects a Global obj; got '${obj.kind}'`,
        'method-call-type-mismatch'
      )
    }
    if (args.length !== 0) {
      throw new EvalError(
        `SGlobal.groupGenerator expects 0 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    return { kind: 'GroupElement', value: new Uint8Array(GROUP_GENERATOR_BYTES) }
  } })

  // Global.xor (106:2) delegates to the opcode's costing implementation
  // (methods.scala:1876-1881,1917-1920).
  HANDLERS.set(handlerKey(106, 2), { handler: (obj, args, ctx) => {
    if (obj.kind !== 'Global' || args.length !== 2) {
      throw new EvalError('Global.xor expects a Global receiver and two operands', 'method-not-implemented')
    }
    return xorWithCosting(args[0]!, args[1]!, ctx)
  } })

  // SGlobal.some (MethodCall, typeId=106, methodId=9) — v6 P4.
  // Source (JVM): sigma/ast/methods.scala:1986-1992 — FixedCost(JitCost(5)),
  // V3-gated (isV3OrLaterErgoTreeVersion). `some(value: T): Option[T]`.
  // Pattern A self-cost 5 (charged before obj check). Returns Some(arg) with
  // elem from the specialized Option[T] range (falling back to explicitTypeArgs['T']
  // only for hand-built MIR without extra). minVersion 3 -> the dispatcher rejects
  // pre-V3 trees with 'tree-version-too-low' before this handler runs.
  HANDLERS.set(handlerKey(106, 9), {
    handler: (obj, args, ctx, explicitTypeArgs, extra) => {
      ctx.addCost(5)
      if (obj.kind !== 'Global') {
        throw new EvalError(
          `SGlobal.some expects a Global obj; got '${obj.kind}'`,
          'method-not-implemented' // reuse per error taxonomy option 1
        )
      }
      if (args.length !== 1) {
        throw new EvalError(
          `SGlobal.some expects 1 arg; got ${args.length}`,
          'method-not-implemented'
        )
      }
      const explicitT = explicitTypeArgs['T']
      if (!explicitT) {
        throw new EvalError('SGlobal.some requires explicit type arg T', 'method-call-type-mismatch')
      }
      const rangeTpe = extra ? resolveMethodRangeType(extra.mc, ctx.treeVersion ?? 0) : undefined
      const elem = rangeTpe?.tag === 'SOption' ? rangeTpe.elem : explicitT
      return { kind: 'Option', elem, value: args[0]! }
    },
    runtimeDescriptor: 'option-result',
    minVersion: 3,
  })

  // SGlobal.none (PropertyCall, typeId=106, methodId=10) — v6 P4.
  // Source (JVM): sigma/ast/methods.scala:1994-1999 — FixedCost(JitCost(5)),
  // V3-gated (isV3OrLaterErgoTreeVersion). `none[T](): Option[T]`.
  // Pattern A self-cost 5 (charged before obj check). Returns None with
  // elem = the wire explicit type arg T. minVersion 3 → the dispatcher rejects
  // pre-V3 trees with 'tree-version-too-low' before this handler runs.
  HANDLERS.set(handlerKey(106, 10), {
    handler: (obj, args, ctx, explicitTypeArgs) => {
      ctx.addCost(5)
      if (obj.kind !== 'Global') {
        throw new EvalError(
          `SGlobal.none expects a Global obj; got '${obj.kind}'`,
          'method-not-implemented' // reuse per error taxonomy option 1
        )
      }
      if (args.length !== 0) {
        throw new EvalError(
          `SGlobal.none expects 0 args; got ${args.length}`,
          'method-not-implemented'
        )
      }
      const elem = explicitTypeArgs['T']
      if (!elem) {
        throw new EvalError('SGlobal.none requires explicit type arg T', 'method-call-type-mismatch')
      }
      return { kind: 'Option', elem, value: null }
    },
    runtimeDescriptor: 'option-result',
    minVersion: 3,
  })

  // SGlobal.serialize (MethodCall, typeId=106, methodId=3) — v6 P5a.
  // Source: JVM sigma/ast/methods.scala:1957-1984. DynamicCost = StartWriter(10)
  // + per-primitive write costs from DataSerializer walk. T derived from the
  // runtime value via sValueType (NOT exprTpe — SAny-incomplete static type would
  // fork). Output = raw data bytes (no type prefix). V3-gated.
  HANDLERS.set(handlerKey(106, 3), { handler: evalGlobalSerialize, minVersion: 3 })

  // SGlobal.deserializeTo (MethodCall, typeId=106, methodId=4) — v6 P5a.
  // Source: JVM sigma/ast/methods.scala:1906-1955. PerItemCost(100,32,32) on
  // input byte-count. Parses Coll[Byte] as a data value of type T
  // (DataSerializer.deserialize path, NOT ErgoTree body). Trailing bytes ignored.
  // The byte reader enforces MaxTreeDepth(110) as it reads the data. V3-gated.
  HANDLERS.set(handlerKey(106, 4), { handler: evalGlobalDeserializeTo, minVersion: 3 })

  // SGlobal.fromBigEndianBytes (MethodCall, typeId=106, methodId=5) — v6 P5b-1.
  // Source: JVM sigma/ast/methods.scala:1925-1932. FixedCost(JitCost(10)).
  // Decodes a big-endian Coll[Byte] into a value of type T (inverse of P1 toBytes).
  // BigInt/UBI arms added in P5b-1 T5. V3-gated.
  HANDLERS.set(handlerKey(106, 5), {
    handler: evalGlobalFromBigEndianBytes, runtimeDescriptor: 'type-argument', minVersion: 3,
  })

  // SGlobal.encodeNbits (MethodCall, typeId=106, methodId=6) — v6 P5b-2.
  // Source: JVM sigma/ast/methods.scala:1939. FixedCost(JitCost(25)). V3-gated.
  // Encodes a BigInt into Bitcoin compact ("nBits") form → Long.
  HANDLERS.set(handlerKey(106, 6), { handler: evalGlobalEncodeNbits, minVersion: 3 })

  // SGlobal.decodeNbits (MethodCall, typeId=106, methodId=7) — v6 P5b-2.
  // Source: JVM sigma/ast/methods.scala:1944. FixedCost(JitCost(50)). V3-gated.
  // Decodes a Bitcoin compact ("nBits") Long → BigInt (signed-256 checked).
  HANDLERS.set(handlerKey(106, 7), { handler: evalGlobalDecodeNbits, minVersion: 3 })

  // SGlobal.powHit (MethodCall, typeId=106, methodId=8) — v6 P5c.
  // Source: JVM sigma/ast/methods.scala:1884-1902. Bespoke FixedCost. V3-gated.
  // Computes Autolykos V2 hit = blake2b256-based hash for (k, msg, nonce, h, N).
  // Returns SUnsignedBigInt. Cost charged from raw k BEFORE require guards.
  HANDLERS.set(handlerKey(106, 8), { handler: evalGlobalPowHit, minVersion: 3 })

  // SGroupElement.getEncoded (MethodCall, typeId=7, methodId=2) — phase 2h-f
  // Source: ergotree-interpreter/src/eval/sgroup_elem.rs:15-26 — GET_ENCODED_EVAL_FN
  // Pattern A Fixed(250). Returns 33-byte SEC1-compressed point as Coll[Byte].
  // No args; no type-variable resolution needed (monomorphic on SGroupElement).
  HANDLERS.set(handlerKey(7, 2), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(250) // sigma-rust line 16
    if (obj.kind !== 'GroupElement') {
      throw new EvalError(
        `SGroupElement.getEncoded expects a GroupElement obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    // `CGroupElement.getEncoded`
    // (`core/shared/src/main/scala/sigma/data/CGroupElement.scala:16-18`) is
    // `Colls.fromArray(GroupElementSerializer.toBytes(wrappedValue))` on an
    // `Array[Byte]` — the specialised `fromArray` branch
    // (`core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`).
    return byteColl(obj.value, true)
  } })

  // SGroupElement.negate (MethodCall, typeId=7, methodId=5) — v5 method
  // Source: sigma-rust NEGATE_EVAL_FN (eval/sgroup_elem.rs, branch
  // ergo-node-integration — the clean reference; cross-checked vs the JVM).
  // Cost FixedCost(45): sigma/ast/methods.scala:670 (Negate_CostKind), charged
  // BEFORE the op (mirrors sigma-rust line 29). Value = additive inverse −P
  // (same x, flipped y-parity → flips the SEC1 prefix byte); decode → negate →
  // encode mirrors multiply-group.ts / exponentiate.ts. Identity (0x00-lead /
  // 33 zero bytes) → identity, via the Ergo identity convention baked into
  // crypto/secp256k1.ts decodePoint/encodePoint.
  HANDLERS.set(handlerKey(7, 5), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(45) // methods.scala:670 Negate_CostKind = FixedCost(JitCost(45))
    if (obj.kind !== 'GroupElement') {
      throw new EvalError(
        `SGroupElement.negate expects a GroupElement obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    return { kind: 'GroupElement', value: encodePoint(pointNegate(decodePoint(obj.value))) }
  } })

  // SGroupElement.expUnsigned (MethodCall, typeId=7, methodId=6) — v6 P7a.
  // Source (JVM): methods.scala:656-660 — ExponentiateUnsignedMethod,
  // Exponentiate.costKind = FixedCost(JitCost(900)) (trees.scala:1042-1046),
  // v6-gated via the inline isV3OrLaterErgoTreeVersion in SGroupElementMethods.
  // CGroupElement.expUnsigned (CGroupElement.scala:25-26) is the IDENTICAL
  // CryptoFacade.exponentiatePoint call as exp — only the scalar source
  // differs (UBI ∈ [0, 2²⁵⁶)). Routes through the shared expPoint
  // (identity-base guard + mod-n reduction + Ergo identity encoding).
  HANDLERS.set(handlerKey(7, 6), {
    handler: (obj, args, ctx, _explicitTypeArgs) => {
      ctx.addCost(900) // Exponentiate.costKind — charged before operand guards
      if (obj.kind !== 'GroupElement') {
        throw new EvalError(
          `SGroupElement.expUnsigned expects a GroupElement obj; got '${obj.kind}'`,
          'method-not-implemented' // reuse per error taxonomy option 1
        )
      }
      // arity 1 exact — JVM eval-rejects extra args via reflection arity (JavaImpl.scala:136-138)
      const k = args[0]
      if (args.length !== 1 || k === undefined || k.kind !== 'UnsignedBigInt') {
        throw new EvalError(
          `SGroupElement.expUnsigned expects an UnsignedBigInt exponent; got '${k?.kind}'`,
          'method-not-implemented' // reuse per error taxonomy option 1
        )
      }
      return { kind: 'GroupElement', value: expPoint(obj.value, k.value) }
    },
    minVersion: 3,
  })

  // SBox.getReg (MethodCall, typeId=99, methodId=19) — v6 P7a.
  // Source (JVM): methods.scala:1338-1347 getRegMethodV6 — (SBox, SInt) →
  // Option[T], ExtractRegisterAs.costKind = FixedCost(JitCost(50))
  // (transformers.scala:497-500), v6Methods-only. Eval = CBox.getReg
  // (CBox.scala:32-44) over the fixed 10-slot register array:
  //   i<0 or i>9 → None · absent → None · defined+exact type → Some ·
  //   defined+mismatch → THROW (JVM InvalidType) = 'register-type-mismatch'.
  // The id-7 sibling ("getRegV5") deserializes at every JVM version but ALWAYS
  // eval-throws (no reflection binding) — ergots parity = unregistered here →
  // 'method-not-implemented'. Spec §2 (docs/specs/...p7a-per-type-methods).
  HANDLERS.set(handlerKey(99, 19), {
    handler: (obj, args, ctx, explicitTypeArgs) => {
      ctx.addCost(50) // ExtractRegisterAs.costKind — charged before guards
      if (obj.kind !== 'Box') {
        throw new EvalError(
          `SBox.getReg expects a Box obj; got '${obj.kind}'`,
          'method-call-type-mismatch'
        )
      }
      // arity 1 exact — JVM eval-rejects extra args via reflection arity (JavaImpl.scala:136-138)
      const idx = args[0]
      if (args.length !== 1 || idx === undefined || idx.kind !== 'Int') {
        throw new EvalError(
          `SBox.getReg expects an Int register index; got '${idx?.kind}'`,
          'method-call-type-mismatch'
        )
      }
      const elem = explicitTypeArgs['T']
      if (elem === undefined) {
        // Unreachable from the wire (the parser enforces the registered type
        // arg); defensive against hand-built MIR.
        throw new EvalError(
          'SBox.getReg: missing explicit type arg T',
          'method-not-implemented'
        )
      }
      const i = idx.value
      const entry = readBoxRegister(obj.value, i)
      if (entry === undefined) return { kind: 'Option', elem, value: null }
      if (!sTypeEquals(entry.tpe, elem)) {
        throw new EvalError(
          `SBox.getReg: register R${i} type mismatch (expected ${elem.tag}, got ${entry.tpe.tag})`,
          'register-type-mismatch'
        )
      }
      return { kind: 'Option', elem, value: entry.value }
    },
    runtimeDescriptor: 'option-elem',
    minVersion: 3,
  })

  // SColl.indices (MethodCall, typeId=12, methodId=14)
  // Source: ergotree-interpreter/src/eval/scoll.rs:171-193 — INDICES_EVAL_FN
  // Pattern B cost: addPerItemCost(20, 2, 16, n) AFTER Coll extraction.
  // Returns Coll[Int] = 0..n-1. Overflow guard at n > 2^31-1 (mirrors sigma-rust
  // i32::try_from(i)? throw).
  HANDLERS.set(handlerKey(12, 14), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SColl.indices expects a Coll obj; got '${obj.kind}'`,
        'method-not-implemented' // reuse per error taxonomy option 1
      )
    }
    const n = obj.items.length
    if (n > 0x7fffffff) {
      throw new EvalError(
        `SColl.indices: length ${n} exceeds i32 range`,
        'method-not-implemented' // symmetry with sigma-rust's TryFromIntError throw
      )
    }
    ctx.addPerItemCost(20, 2, 16, n) // Pattern B; source: scoll.rs:179
    // `CollOverArray.indices` (CollsOverArrays.scala:68) calls
    // `builder.fromArray(toArray.indices.toArray)` over `Array[Int]`, picking
    // the Int-specialised subclass; `PairOfCols.indices` (:408) returns the
    // shorter side's `indices` — again specialised Coll[Int].
    return collIndices(obj)
  } })

  // SColl.zip (MethodCall, typeId=12, methodId=29)
  // Source: ergotree-interpreter/src/eval/scoll.rs:138-169 — ZIP_EVAL_FN
  // Pattern B cost: addPerItemCost(10, 1, 10, n) where n = obj len (NOT min).
  // Truncates to the shorter Coll (Rust Iterator::zip semantics).
  HANDLERS.set(handlerKey(12, 29), { handler: (obj, args, ctx, _explicitTypeArgs) => {
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SColl.zip expects a Coll obj; got '${obj.kind}'`,
        'method-not-implemented'
      )
    }
    const n = obj.items.length
    ctx.addPerItemCost(10, 1, 10, n) // Pattern B; source: scoll.rs:147
    if (args.length !== 1) {
      throw new EvalError(
        `SColl.zip expects 1 arg; got ${args.length}`,
        'method-not-implemented'
      )
    }
    const arg = args[0]!
    if (arg.kind !== 'Coll') {
      throw new EvalError(
        `SColl.zip expects arg to be a Coll; got '${arg.kind}'`,
        'method-not-implemented'
      )
    }
    // `CollOverArray.zip` (CollsOverArrays.scala:42) and `PairOfCols.zip`
    // (:396) both call `builder.pairColl(this, ys)`: equal lengths give a
    // `PairOfCols` of the two operands as they are; otherwise the longer side
    // is cut with its own `slice` (:183-203), which keeps each side's class.
    return collZip(obj, arg)
  } })

  // SColl.flatMap (MethodCall, typeId=12, methodId=15). V0+.
  // JVM: data/shared/src/main/scala/sigma/ast/methods.scala:982-1011 (`flatMap_eval`).
  // Charges `PerItemCost(60, 10, 8)` on output length after building the flattened
  // result; per-element argument checking runs inside the closure (`values.scala:1074`).
  HANDLERS.set(handlerKey(12, 15), {
    handler: (obj, args, ctx, explicitTypeArgs, extra) => {
      if (extra === undefined) {
        throw new EvalError('SColl.flatMap requires extra={mc, env}; got undefined (programming error)', 'method-not-implemented')
      }
      return evalSCollFlatMap(obj, args, ctx, explicitTypeArgs, extra.mc, extra.env)
    },
  })

  // SColl.patch (MethodCall, typeId=12, methodId=19). V0+.
  // JVM: data/shared/src/main/scala/sigma/ast/methods.scala:1024-1030 (patch_eval);
  // the body is `CollOverArray.patch` (CollsOverArrays.scala:94-98) and
  // `PairOfCols.patch` (:423-428). Pattern A cost: addPerItemCost(30, 2, 10,
  // nItems), charged BEFORE the body; nItems = xs.length + patch.length
  // (methods.scala:1027). `from` and `replaced` each clamp to >= 0 as Scala's
  // `Array.patch` does: `[1,2,3].patch(-1, [9], 1) = [9, 2, 3]`. The module
  // (coll/ops.ts `patch`) builds the result — a specialised receiver casts the
  // patch's array, a plain receiver stores each patch item, a pair receiver
  // unzips the patch and patches each side — and the receiver's class decides
  // the result's class (`builder.fromArray(res)` from inside the receiver).
  HANDLERS.set(handlerKey(12, 19), { handler: (obj, args, ctx, _explicitTypeArgs) => {
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SColl.patch expects a Coll obj; got '${obj.kind}'`,
        'method-call-type-mismatch'
      )
    }
    // Defensive patch-length read: the arg-kind check below rejects before any
    // body cost is observed on a non-Coll patch.
    const patchArg0 = args[1]
    const patchLen = patchArg0 !== undefined && patchArg0.kind === 'Coll' ? patchArg0.items.length : 0
    const nItems = obj.items.length + patchLen
    ctx.addPerItemCost(30, 2, 10, nItems) // Pattern A; methods.scala:1024-1030
    if (args.length !== 3) {
      throw new EvalError(
        `SColl.patch expects 3 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    const [fromArg, patchArg, replacedArg] = args as [SValue, SValue, SValue]
    if (fromArg.kind !== 'Int') {
      throw new EvalError(
        `SColl.patch expects 'from' to be Int; got '${fromArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    if (replacedArg.kind !== 'Int') {
      throw new EvalError(
        `SColl.patch expects 'replaced' to be Int; got '${replacedArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    if (patchArg.kind !== 'Coll') {
      throw new EvalError(
        `SColl.patch expects 'patch' to be a Coll; got '${patchArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    return collPatch(obj, fromArg.value, patchArg, replacedArg.value)
  } })

  // SColl.updated (MethodCall, typeId=12, methodId=20).
  // Source: `data/shared/src/main/scala/sigma/ast/methods.scala:1033-1050`
  // (`UpdatedMethod` + `updated_eval`) at sigma-state 6.0.7:
  //     val costKind = m.costKind.asInstanceOf[PerItemCost]
  //     E.addSeqCost(costKind, coll.length, m.opDesc) { () =>
  //       coll.updated(index, elem)
  //     }
  // Cost `PerItemCost(baseCost = 20, perChunkCost = 1, chunkSize = 10)`
  // (:1035) on `coll.length`. `addSeqCost` charges the cost before invoking
  // the operation (`CErgoTreeEvaluator.scala:370-392`:
  // `coster.add(costKind.cost(nItems))` runs before `block()`).
  //
  // A negative index on the JVM throws `IndexOutOfBoundsException` from
  // `Array.updated` (`Array.copy` + `dest(index) = elem`); the handler
  // mirrors it with `'coll-update-index-out-of-range'`. The item's store
  // against the receiver's array class is applied by the module's
  // `updated`, which gives the result its class.
  HANDLERS.set(handlerKey(12, 20), { handler: (obj, args, ctx, _explicitTypeArgs) => {
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SColl.updated expects a Coll obj; got '${obj.kind}'`,
        'method-call-type-mismatch'
      )
    }
    const n = obj.items.length
    ctx.addPerItemCost(20, 1, 10, n)
    if (args.length !== 2) {
      throw new EvalError(
        `SColl.updated expects 2 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    const [indexArg, valueArg] = args as [SValue, SValue]
    if (indexArg.kind !== 'Int') {
      throw new EvalError(
        `SColl.updated expects 'index' to be Int; got '${indexArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    if (indexArg.value < 0 || indexArg.value >= n) {
      throw new EvalError(
        `SColl.updated: index ${indexArg.value} out of bounds for Coll of length ${n}`,
        'coll-update-index-out-of-range'
      )
    }
    return collUpdated(obj, indexArg.value, valueArg)
  } })

  // SColl.updateMany (MethodCall, typeId=12, methodId=21).
  // Source: `data/shared/src/main/scala/sigma/ast/methods.scala:1052-1070`
  // (`UpdateManyMethod` + `updateMany_eval`) at sigma-state 6.0.7:
  //     val costKind = mc.method.costKind.asInstanceOf[PerItemCost]
  //     E.addSeqCost(costKind, coll.length, mc.method.opDesc) { () =>
  //       coll.updateMany(indexes, values)
  //     }
  // Cost `PerItemCost(baseCost = 20, perChunkCost = 2, chunkSize = 10)`
  // (:1055) on `coll.length`. `addSeqCost` charges the cost before the
  // operation. Sequential writes: last write wins on a repeated index.
  //
  // A negative index on the JVM throws `IndexOutOfBoundsException`
  // (`CollsOverArrays.scala:112`); the handler mirrors it with
  // `'coll-update-index-out-of-range'`. Each value's store against the
  // receiver's array class is applied by the module's `updateMany`.
  HANDLERS.set(handlerKey(12, 21), { handler: (obj, args, ctx, _explicitTypeArgs) => {
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SColl.updateMany expects a Coll obj; got '${obj.kind}'`,
        'method-call-type-mismatch'
      )
    }
    if (args.length !== 2) {
      throw new EvalError(
        `SColl.updateMany expects 2 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    const [indexesArg, valuesArg] = args as [SValue, SValue]
    if (indexesArg.kind !== 'Coll') {
      throw new EvalError(
        `SColl.updateMany expects 'indexes' to be a Coll; got '${indexesArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    if (valuesArg.kind !== 'Coll') {
      throw new EvalError(
        `SColl.updateMany expects 'values' to be a Coll; got '${valuesArg.kind}'`,
        'method-call-type-mismatch'
      )
    }
    const n = obj.items.length
    ctx.addPerItemCost(20, 2, 10, n)
    if (indexesArg.items.length !== valuesArg.items.length) {
      throw new EvalError(
        `SColl.updateMany: indexes/values length mismatch ` +
          `(${indexesArg.items.length} vs ${valuesArg.items.length})`,
        'coll-update-many-length-mismatch'
      )
    }
    const indexNumbers: number[] = new Array(indexesArg.items.length)
    for (let k = 0; k < indexesArg.items.length; k++) {
      const idx = indexesArg.items[k]!
      if (idx.kind !== 'Int') {
        throw new EvalError(
          `SColl.updateMany expects each index to be Int; got '${idx.kind}'`,
          'method-call-type-mismatch'
        )
      }
      if (idx.value < 0 || idx.value >= n) {
        throw new EvalError(
          `SColl.updateMany: index ${idx.value} out of bounds for Coll of length ${n}`,
          'coll-update-index-out-of-range'
        )
      }
      indexNumbers[k] = idx.value
    }
    return collUpdateMany(obj, indexNumbers, valuesArg)
  } })

  // SOption.isDefined (PropertyCall, typeId=36, methodId=2) — JVM SOptionMethods.IsDefinedMethod
  // Source: sigma/ast/methods.scala:750-756, OptionIsDefined.costKind = FixedCost(JitCost(10)), V0+.
  HANDLERS.set(handlerKey(36, 2), { handler: (obj, args, ctx) => {
    ctx.addCost(10)
    if (obj.kind !== 'Option') {
      throw new EvalError(
        `SOption.isDefined expects an Option obj; got '${obj.kind}'`,
        'option-input-not-option'
      )
    }
    if (args.length !== 0) {
      throw new EvalError(
        `SOption.isDefined expects 0 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    return { kind: 'Boolean', value: obj.value !== null }
  } })

  // SOption.get (PropertyCall, typeId=36, methodId=3) — JVM SOptionMethods.GetMethod
  // Source: sigma/ast/methods.scala:758-763, OptionGet.costKind = FixedCost(JitCost(15)), V0+.
  HANDLERS.set(handlerKey(36, 3), { handler: (obj, args, ctx) => {
    ctx.addCost(15)
    if (obj.kind !== 'Option') {
      throw new EvalError(
        `SOption.get expects an Option obj; got '${obj.kind}'`,
        'option-input-not-option'
      )
    }
    if (args.length !== 0) {
      throw new EvalError(
        `SOption.get expects 0 args; got ${args.length}`,
        'method-call-type-mismatch'
      )
    }
    if (obj.value === null) {
      throw new EvalError('SOption.get: called on None', 'option-empty')
    }
    return obj.value
  } })

  // SOption.map (MethodCall, typeId=36, methodId=7) — campaign iter-29
  // Source: ergotree-interpreter/src/eval/soption.rs:13-60 — map_eval
  // Fixed cost 20 (Pattern A, charged first inside the handler). Some(t)→Some(lambda(t)),
  // None→None. Lambda HOF — forwards extra.env for env-extend during body eval
  // (like flatMap). Handler body in ./soption-map.ts. V0+ (no version gate).
  HANDLERS.set(handlerKey(36, 7), {
    handler: (obj, args, ctx, _explicitTypeArgs, extra) => {
      if (extra === undefined) {
        throw new EvalError(
          `SOption.map requires extra={mc, env}; got undefined (programming error)`,
          'method-not-implemented'
        )
      }
      return evalSOptionMap(obj, args, ctx, extra.env)
    },
  })

  // SOption.filter (MethodCall, typeId=36, methodId=8) — JVM SOptionMethods.FilterMethod
  // Source: sigma/ast/methods.scala:784-791, FixedCost(JitCost(20)), V0+.
  HANDLERS.set(handlerKey(36, 8), {
    handler: (obj, args, ctx, _explicitTypeArgs, extra) => {
      if (extra === undefined) {
        throw new EvalError(
          `SOption.filter requires extra={mc, env}; got undefined (programming error)`,
          'method-not-implemented'
        )
      }
      return evalSOptionFilter(obj, args, ctx, extra.env)
    },
  })

  // SGroupElement.exp (MethodCall, typeId=7, methodId=3) — JVM SGroupElementMethods.ExponentiateMethod
  // Source: sigma/ast/methods.scala:647-654, Exponentiate.costKind = FixedCost(JitCost(900)), V0+.
  HANDLERS.set(handlerKey(7, 3), { handler: (obj, args, ctx) => {
    ctx.addCost(900)
    if (obj.kind !== 'GroupElement') {
      throw new EvalError(
        `SGroupElement.exp expects a GroupElement obj; got '${obj.kind}'`,
        'group-op-input-not-group-element'
      )
    }
    const k = args[0]
    if (args.length !== 1 || k === undefined || k.kind !== 'BigInt') {
      throw new EvalError(
        `SGroupElement.exp expects a BigInt exponent; got '${k?.kind}'`,
        'predef-input-not-bigint'
      )
    }
    return { kind: 'GroupElement', value: expPoint(obj.value, k.value) }
  } })

  // SGroupElement.multiply (MethodCall, typeId=7, methodId=4) — JVM SGroupElementMethods.MultiplyMethod
  // Source: sigma/ast/methods.scala:662-667, MultiplyGroup.costKind = FixedCost(JitCost(40)), V0+.
  HANDLERS.set(handlerKey(7, 4), { handler: (obj, args, ctx) => {
    ctx.addCost(40)
    if (obj.kind !== 'GroupElement') {
      throw new EvalError(
        `SGroupElement.multiply expects a GroupElement obj; got '${obj.kind}'`,
        'group-op-input-not-group-element'
      )
    }
    const other = args[0]
    if (args.length !== 1 || other === undefined || other.kind !== 'GroupElement') {
      throw new EvalError(
        `SGroupElement.multiply expects a GroupElement argument; got '${other?.kind}'`,
        'group-op-input-not-group-element'
      )
    }
    return {
      kind: 'GroupElement',
      value: encodePoint(pointAdd(decodePoint(obj.value), decodePoint(other.value))),
    }
  } })

  // SContext.INPUTS (PropertyCall, typeId=101, methodId=4) — JVM SContextMethods.inputsMethod
  // Source: sigma/ast/methods.scala:1742, Inputs.costKind = FixedCost(JitCost(10)), V0+.
  HANDLERS.set(handlerKey(101, 4), { handler: (obj, args, ctx) => {
    ctx.addCost(10)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.INPUTS expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    if (args.length !== 0) throw new EvalError('SContext.INPUTS requires zero arguments', 'method-call-type-mismatch')
    if (ctx.inputs === undefined) {
      throw new EvalError('SContext.INPUTS: ctx.inputs is undefined', 'context-field-missing')
    }
    return dataInputsCollOf(ctx.inputs)
  } })

  // SContext.OUTPUTS (PropertyCall, typeId=101, methodId=5) — JVM SContextMethods.outputsMethod
  // Source: sigma/ast/methods.scala:1743, Outputs.costKind = FixedCost(JitCost(10)), V0+.
  HANDLERS.set(handlerKey(101, 5), { handler: (obj, args, ctx) => {
    ctx.addCost(10)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.OUTPUTS expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    if (args.length !== 0) throw new EvalError('SContext.OUTPUTS requires zero arguments', 'method-call-type-mismatch')
    if (ctx.outputs === undefined) {
      throw new EvalError('SContext.OUTPUTS: ctx.outputs is undefined', 'context-field-missing')
    }
    return dataInputsCollOf(ctx.outputs)
  } })

  // SContext.HEIGHT (PropertyCall, typeId=101, methodId=6) — JVM SContextMethods.heightMethod
  // Source: sigma/ast/methods.scala:1744, Height.costKind = FixedCost(JitCost(26)), V0+.
  HANDLERS.set(handlerKey(101, 6), { handler: (obj, args, ctx) => {
    ctx.addCost(26)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.HEIGHT expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    if (args.length !== 0) throw new EvalError('SContext.HEIGHT requires zero arguments', 'method-call-type-mismatch')
    if (ctx.height === undefined) {
      throw new EvalError('SContext.HEIGHT: ctx.height is undefined', 'context-field-missing')
    }
    return { kind: 'Int', value: ctx.height | 0 }
  } })

  // SContext.SELF (PropertyCall, typeId=101, methodId=7) — JVM SContextMethods.selfMethod
  // Source: sigma/ast/methods.scala:1745, Self.costKind = FixedCost(JitCost(10)), V0+.
  HANDLERS.set(handlerKey(101, 7), { handler: (obj, args, ctx) => {
    ctx.addCost(10)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.SELF expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    if (args.length !== 0) throw new EvalError('SContext.SELF requires zero arguments', 'method-call-type-mismatch')
    if (ctx.selfBox === undefined) {
      throw new EvalError('SContext.SELF: ctx.selfBox is undefined', 'context-field-missing')
    }
    return { kind: 'Box', value: ctx.selfBox }
  } })

  // SCollection.apply (MethodCall, typeId=12, methodId=10) — JVM SCollectionMethods.ApplyMethod
  // Source: sigma/ast/methods.scala:940-948, ByIndex.costKind = FixedCost(JitCost(30)), V0+.
  HANDLERS.set(handlerKey(12, 10), { handler: (obj, args, ctx) => {
    ctx.addCost(30)
    if (obj.kind !== 'Coll') {
      throw new EvalError(
        `SCollection.apply expects a Coll obj; got '${obj.kind}'`,
        'coll-input-not-coll'
      )
    }
    const idxArg = args[0]
    if (args.length !== 1 || idxArg === undefined || idxArg.kind !== 'Int') {
      throw new EvalError(
        `SCollection.apply expects an Int index; got '${idxArg?.kind}'`,
        'coll-by-index-index-not-int'
      )
    }
    const idx = idxArg.value
    if (idx < 0 || idx >= obj.items.length) {
      throw new EvalError(
        `SCollection.apply: index ${idx} out of bounds for collection size ${obj.items.length}`,
        'coll-by-index-out-of-range'
      )
    }
    return obj.items[idx]!
  } })

  // ---------- SAvlTree Tier-1 (pure accessors) — phase 2h-b ----------
  // All 7 are Pattern A cost 15. Source: ergotree-interpreter/src/eval/savltree.rs:29-75.
  // Handler bodies live in ./savltree.ts; they expect `(obj, args, ctx)` —
  // explicitTypeArgs is unused. Wrapping closures drop it so the function
  // signature stays compatible with `MethodHandler`.
  HANDLERS.set(handlerKey(100, 1), { handler: (obj, args, ctx) => evalSAvlTreeDigest(obj, args, ctx) })
  HANDLERS.set(handlerKey(100, 2), { handler: (obj, args, ctx) => evalSAvlTreeEnabledOperations(obj, args, ctx) })
  HANDLERS.set(handlerKey(100, 3), { handler: (obj, args, ctx) => evalSAvlTreeKeyLength(obj, args, ctx) })
  HANDLERS.set(handlerKey(100, 4), { handler: (obj, args, ctx) => evalSAvlTreeValueLengthOpt(obj, args, ctx) })
  HANDLERS.set(handlerKey(100, 5), { handler: (obj, args, ctx) => evalSAvlTreeIsInsertAllowed(obj, args, ctx) })
  HANDLERS.set(handlerKey(100, 6), { handler: (obj, args, ctx) => evalSAvlTreeIsUpdateAllowed(obj, args, ctx) })
  HANDLERS.set(handlerKey(100, 7), { handler: (obj, args, ctx) => evalSAvlTreeIsRemoveAllowed(obj, args, ctx) })

  // ---------- SAvlTree.updateOperations (100:8) — phase 2h-d Task 3 ----------
  // Pattern A Fixed(45); V0+. Pure projection over AvlTreeData.treeFlags.
  // Source: ergotree-interpreter/src/eval/savltree.rs:77-88 — UPDATE_OPERATIONS_EVAL_FN.
  // Handler body lives in ./savltree.ts; signature is (ctx, obj, args) so the
  // wrapper here flips argument order to match `MethodHandler` shape.
  HANDLERS.set(handlerKey(100, 8), { handler: (obj, args, ctx) => evalSAvlTreeUpdateOperations(ctx, obj, args) })

  // ---------- SAvlTree.updateDigest (100:15) — phase 2h-d Task 7 ----------
  // Pattern A Fixed(40); V0+. Pure projection over AvlTreeData.digest.
  // Accepts ANY digest length (JVM CAvlTree.scala:31-34 no-require; F4 epilogue).
  // Source: ergotree-interpreter/src/eval/savltree.rs:90-102 — UPDATE_DIGEST_EVAL_FN.
  // Handler body lives in ./savltree.ts; signature is (ctx, obj, args) so the
  // wrapper here flips argument order to match `MethodHandler` shape.
  HANDLERS.set(handlerKey(100, 15), { handler: (obj, args, ctx) => evalSAvlTreeUpdateDigest(ctx, obj, args) })

  // ---------- SAvlTree Tier-2 (verification ops) — phase 2h-b Phase F ----------
  // No per-handler cost (Tier-2 sigma-rust EvalFns do not add_jit_cost; the
  // dispatcher's Pattern-A cost 4 + inline Const arms cover the cost surface).
  // Source: ergotree-interpreter/src/eval/savltree.rs:104-150 (get),
  //                                              152-212 (getMany),
  //                                              214-277 (insert),
  //                                              279-337 (remove),
  //                                              339-381 (contains),
  //                                              383-439 (update).
  // Handler bodies live in ./savltree.ts; they expect `(ctx, obj, args)` —
  // the wrapper here flips argument order to match `MethodHandler` shape
  // and drops explicitTypeArgs (Tier-2 has none).
  HANDLERS.set(handlerKey(100, 9), { handler: (obj, args, ctx) => evalSAvlTreeContains(ctx, obj, args) })
  HANDLERS.set(handlerKey(100, 10), { handler: (obj, args, ctx) => evalSAvlTreeGet(ctx, obj, args) })
  HANDLERS.set(handlerKey(100, 11), { handler: (obj, args, ctx) => evalSAvlTreeGetMany(ctx, obj, args) })
  HANDLERS.set(handlerKey(100, 12), { handler: (obj, args, ctx) => evalSAvlTreeInsert(ctx, obj, args) })
  HANDLERS.set(handlerKey(100, 13), { handler: (obj, args, ctx) => evalSAvlTreeUpdate(ctx, obj, args) })
  HANDLERS.set(handlerKey(100, 14), { handler: (obj, args, ctx) => evalSAvlTreeRemove(ctx, obj, args) })

  // ---------- SAvlTree.insertOrUpdate (100:16) — phase 2h-d Task 11 ----------
  // V3-gated batch-InsertOrUpdate. `minVersion: 3` on the HANDLERS entry causes
  // the dispatcher to throw 'tree-version-too-low' BEFORE invoking the handler
  // when (ctx.treeVersion ?? 0) < 3, mirroring sigma-rust's
  // MethodDesc.min_version: ErgoTreeVersion::V3 (types/savltree.rs:377-403).
  // Pre-check requires BOTH insert_allowed AND update_allowed set, else Option
  // None. Per-op fail is always graceful break under V3+ (no V<3 throw path
  // because the dispatcher already rejected V<3 trees).
  // Source: ergotree-interpreter/src/eval/savltree.rs:441-498 — INSERT_OR_UPDATE_EVAL_FN.
  HANDLERS.set(handlerKey(100, 16), {
    handler: (obj, args, ctx) => evalSAvlTreeInsertOrUpdate(ctx, obj, args),
    minVersion: 3,  // V3 gate — sigma-rust MethodDesc.min_version: ErgoTreeVersion::V3
  })

  // ---------- SContext.headers (typeId=101, methodId=2) — phase 2h-c.1 ----------
  // Pattern A cost 15 (charged before obj check). Returns Coll[Header] from ctx.headers ?? [].
  // Source: ergotree-interpreter/src/eval/scontext.rs:57-68 — HEADERS_EVAL_FN.
  HANDLERS.set(handlerKey(101, 2), { handler: (obj, _args, ctx) => {
    ctx.addCost(15)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.headers expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    return headersCollOf(ctx.headers ?? [])
  } })

  // SContext.lastBlockUtxoRootHash (PropertyCall, typeId=101, methodId=9)
  // Source: JVM ErgoLikeContext.lastBlockUtxoRoot (canonical).
  // Pattern A cost 15 (charged before obj check). F5 batch 2 (2026-06-08):
  // reads the INDEPENDENT ctx.lastBlockUtxoRootHash field directly; it is NO
  // LONGER derived from ctx.headers[0].stateRoot (that was the sigma-rust quirk
  // at scontext.rs:83-99, which the JVM does not share — it models the
  // last-block UTXO root as its own ErgoLikeContext field, decoupled from the
  // headers array; the runner-contract dummy context pins it to AvlTreeData.dummy
  // with headers EMPTY, a state header-derivation cannot represent). Absent ⇒
  // 'context-field-missing'.
  HANDLERS.set(handlerKey(101, 9), { handler: (obj, _args, ctx, _explicitTypeArgs) => {
    ctx.addCost(15)
    if (obj.kind !== 'Context') {
      throw new EvalError(
        `SContext.lastBlockUtxoRootHash expects a Context obj; got '${obj.kind}'`,
        'context-obj-not-context'
      )
    }
    if (ctx.lastBlockUtxoRootHash === undefined) {
      throw new EvalError(
        'SContext.lastBlockUtxoRootHash: ctx.lastBlockUtxoRootHash is undefined',
        'context-field-missing'
      )
    }
    return { kind: 'AvlTree', value: ctx.lastBlockUtxoRootHash }
  } })

  // SContext.getVarFromInput (MethodCall, typeId=101, methodId=12) — v6 P7a.
  // Source (JVM): methods.scala:1755-1765 — (SContext, SShort, SByte) →
  // Option[T], GetVar.costKind = FixedCost(JitCost(10))
  // (transformers.scala:585-590), v6Methods-only (:1773-1775).
  // CContext.getVarFromInput (CContext.scala:76-83) resolves the stored type
  // of a present variable. Missing input, missing variable or type mismatch
  // returns None.
  // ctx.inputExtensions absent = empty (the dataInputs convention).
  HANDLERS.set(handlerKey(101, 12), {
    handler: (obj, args, ctx, explicitTypeArgs) => {
      ctx.addCost(10) // GetVar.costKind — charged before operand guards
      if (obj.kind !== 'Context') {
        throw new EvalError(
          `SContext.getVarFromInput expects a Context obj; got '${obj.kind}'`,
          'context-obj-not-context'
        )
      }
      // arity 2 exact — JVM eval-rejects wrong arity via reflection (JavaImpl.scala:136-138)
      const inputIdx = args[0]
      if (args.length !== 2 || inputIdx === undefined || inputIdx.kind !== 'Short') {
        throw new EvalError(
          `SContext.getVarFromInput expects a Short input index; got '${inputIdx?.kind}'`,
          'method-call-type-mismatch'
        )
      }
      const varId = args[1]
      if (varId === undefined || varId.kind !== 'Byte') {
        throw new EvalError(
          `SContext.getVarFromInput expects a Byte var id; got '${varId?.kind}'`,
          'method-call-type-mismatch'
        )
      }
      const elem = explicitTypeArgs['T']
      if (elem === undefined) {
        // Unreachable from the wire (parser enforces the registered type arg);
        // defensive against hand-built MIR.
        throw new EvalError(
          'SContext.getVarFromInput: missing explicit type arg T',
          'method-not-implemented'
        )
      }
      // inputs.lift(idx): negative or beyond-length bracket access → undefined.
      // JVM matches extension keys by BYTE IDENTITY (Map[Byte] built from
      // getByte, ContextExtension.scala:19/58): wire key 0xFF ≡ script Byte
      // -1. Our values Map is keyed by the unsigned wire byte (0-255), so
      // normalize the signed Byte SValue into that domain.
      const entry = ctx.inputExtensions?.[inputIdx.value]?.values.get(varId.value & 0xff)
      if (entry === undefined) return { kind: 'Option', elem, value: null }
      assertRuntimeType(entry.tpe)
      if (!sTypeEquals(entry.tpe, elem)) {
        return { kind: 'Option', elem, value: null }
      }
      return { kind: 'Option', elem, value: entry.value }
    },
    runtimeDescriptor: 'option-elem',
    minVersion: 3,
  })

  // ---------- SHeader (15 property accessors) — phase 2h-c.1 ----------
  // All Pattern A Fixed(10). Source: ergotree-interpreter/src/eval/sheader.rs:16-113.
  // Handler bodies live in ./sheader.ts.
  HANDLERS.set(handlerKey(104, 1), { handler: (obj, args, ctx) => evalSHeaderId(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 2), { handler: (obj, args, ctx) => evalSHeaderVersion(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 3), { handler: (obj, args, ctx) => evalSHeaderParentId(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 4), { handler: (obj, args, ctx) => evalSHeaderAdProofsRoot(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 5), { handler: (obj, args, ctx) => evalSHeaderStateRoot(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 6), { handler: (obj, args, ctx) => evalSHeaderTransactionsRoot(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 7), { handler: (obj, args, ctx) => evalSHeaderTimestamp(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 8), { handler: (obj, args, ctx) => evalSHeaderNBits(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 9), { handler: (obj, args, ctx) => evalSHeaderHeight(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 10), { handler: (obj, args, ctx) => evalSHeaderExtensionRoot(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 11), { handler: (obj, args, ctx) => evalSHeaderMinerPk(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 12), { handler: (obj, args, ctx) => evalSHeaderPowOnetimePk(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 13), { handler: (obj, args, ctx) => evalSHeaderPowNonce(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 14), { handler: (obj, args, ctx) => evalSHeaderPowDistance(obj, args, ctx) })
  HANDLERS.set(handlerKey(104, 15), { handler: (obj, args, ctx) => evalSHeaderVotes(obj, args, ctx) })

  // SHeader.checkPow (MethodCall, typeId=104, methodId=16) — phase 2h-c.2
  // Pattern A Fixed(700). V3-gated (sigma-rust MethodDesc.min_version: ErgoTreeVersion::V3).
  // Source: ergotree-interpreter/src/eval/sheader.rs:115-124.
  HANDLERS.set(handlerKey(104, 16), {
    handler: (obj, args, ctx) => evalSHeaderCheckPow(obj, args, ctx),
    minVersion: 3,  // V3 gate — sigma-rust MethodDesc.min_version: ErgoTreeVersion::V3
  })

  // SBigInt.toUnsigned (6:14) — v6 P2c bridge. FixedCost(5) (methods.scala:543), Pattern A
  // (after the dispatcher's +4). Receiver BigInt; rejects negative (CBigInt.toUnsigned →
  // CUnsignedBigInt ctor). minVersion 3 (BigInt.getMethods gates ToUnsigned on isV3OrLater,
  // methods.scala:559-565).
  HANDLERS.set(handlerKey(6, 14), { minVersion: 3, handler: (obj, _args, ctx) => {
    ctx.addCost(5)
    if (obj.kind !== 'BigInt') {
      throw new EvalError(`BigInt.toUnsigned: expected BigInt operand, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    if (obj.value < 0n) {
      throw new EvalError(`BigInt.toUnsigned: negative value ${obj.value}`, 'unsigned-bigint-out-of-range')
    }
    return { kind: 'UnsignedBigInt', value: obj.value }
  } })

  // SUnsignedBigInt.toSigned (9:19) — v6 P2c bridge. FixedCost(10) (methods.scala:607). Receiver
  // UBI; rejects value >= 2^255 (toSignedBigIntValueExact, bitLength > 255 — the "leftmost bit
  // set" case). minVersion 3 (UBI is v6-only).
  HANDLERS.set(handlerKey(9, 19), { minVersion: 3, handler: (obj, _args, ctx) => {
    ctx.addCost(10)
    if (obj.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.toSigned: expected UnsignedBigInt operand, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    if (obj.value >= (1n << 255n)) {
      throw new EvalError(`UnsignedBigInt.toSigned: value ${obj.value} exceeds signed-256 range`, 'bigint-result-out-of-range')
    }
    return { kind: 'BigInt', value: obj.value }
  } })

  // SUnsignedBigInt.mod (9:18) — v6 P2d-1. FixedCost(20) (methods.scala:601), Pattern A.
  // a mod m (Euclidean). m==0 ⇒ arith-divide-by-zero (umod). Source: CUnsignedBigInt.scala:47.
  HANDLERS.set(handlerKey(9, 18), { minVersion: 3, handler: (obj, args, ctx) => {
    ctx.addCost(20)
    if (obj.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.mod: expected UnsignedBigInt receiver, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    const m = args[0]
    if (m?.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.mod: expected UnsignedBigInt modulus, got '${m?.kind}'`, 'numeric-method-bad-operand')
    }
    return { kind: 'UnsignedBigInt', value: umod(obj.value, m.value) }
  } })

  // SUnsignedBigInt.plusMod (9:15) — v6 P2d-1. FixedCost(30) (methods.scala:583), Pattern A.
  // (a + that) mod m. Source: CUnsignedBigInt.scala:61-65.
  HANDLERS.set(handlerKey(9, 15), { minVersion: 3, handler: (obj, args, ctx) => {
    ctx.addCost(30)
    if (obj.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.plusMod: expected UnsignedBigInt receiver, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    const that = args[0], m = args[1]
    if (that?.kind !== 'UnsignedBigInt' || m?.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.plusMod: expected UnsignedBigInt arguments`, 'numeric-method-bad-operand')
    }
    return { kind: 'UnsignedBigInt', value: umod(obj.value + that.value, m.value) }
  } })

  // SUnsignedBigInt.subtractMod (9:16) — v6 P2d-1. FixedCost(30) (methods.scala:589), Pattern A.
  // (a − that) mod m; intermediate may be < 0 (umod is Euclidean). Source: CUnsignedBigInt.scala:67-71.
  HANDLERS.set(handlerKey(9, 16), { minVersion: 3, handler: (obj, args, ctx) => {
    ctx.addCost(30)
    if (obj.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.subtractMod: expected UnsignedBigInt receiver, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    const that = args[0], m = args[1]
    if (that?.kind !== 'UnsignedBigInt' || m?.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.subtractMod: expected UnsignedBigInt arguments`, 'numeric-method-bad-operand')
    }
    return { kind: 'UnsignedBigInt', value: umod(obj.value - that.value, m.value) }
  } })

  // SUnsignedBigInt.multiplyMod (9:17) — v6 P2d-1. FixedCost(40) (methods.scala:595), Pattern A.
  // (a · that) mod m. Source: CUnsignedBigInt.scala:73-77.
  HANDLERS.set(handlerKey(9, 17), { minVersion: 3, handler: (obj, args, ctx) => {
    ctx.addCost(40)
    if (obj.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.multiplyMod: expected UnsignedBigInt receiver, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    const that = args[0], m = args[1]
    if (that?.kind !== 'UnsignedBigInt' || m?.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.multiplyMod: expected UnsignedBigInt arguments`, 'numeric-method-bad-operand')
    }
    return { kind: 'UnsignedBigInt', value: umod(obj.value * that.value, m.value) }
  } })

  // SBigInt.toUnsignedMod (6:15) — v6 P2d-1. FixedCost(15) (methods.scala:551-553), Pattern A.
  // Receiver is a SIGNED BigInt (may be < 0); aSigned mod m → UBI (umod is Euclidean).
  // Source: CBigInt.scala:77-79. minVersion 3 (BigInt.getMethods gates on isV3OrLater).
  HANDLERS.set(handlerKey(6, 15), { minVersion: 3, handler: (obj, args, ctx) => {
    ctx.addCost(15)
    if (obj.kind !== 'BigInt') {
      throw new EvalError(`BigInt.toUnsignedMod: expected BigInt receiver, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    const m = args[0]
    if (m?.kind !== 'UnsignedBigInt') {
      throw new EvalError(`BigInt.toUnsignedMod: expected UnsignedBigInt modulus, got '${m?.kind}'`, 'numeric-method-bad-operand')
    }
    return { kind: 'UnsignedBigInt', value: umod(obj.value, m.value) }
  } })

  // SUnsignedBigInt.modInverse (9:14) — v6 P2d-2. FixedCost(150) (methods.scala:574), Pattern A.
  // Modular multiplicative inverse via hand-rolled extended Euclidean (umodInverse). m==0 ⇒
  // arith-divide-by-zero (via umod); gcd(a,m)!=1 ⇒ unsigned-bigint-not-invertible. Source: CUnsignedBigInt.scala:57-59.
  HANDLERS.set(handlerKey(9, 14), { minVersion: 3, handler: (obj, args, ctx) => {
    ctx.addCost(150)
    if (obj.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.modInverse: expected UnsignedBigInt receiver, got '${obj.kind}'`, 'numeric-method-bad-operand')
    }
    const m = args[0]
    if (m?.kind !== 'UnsignedBigInt') {
      throw new EvalError(`UnsignedBigInt.modInverse: expected UnsignedBigInt modulus, got '${m?.kind}'`, 'numeric-method-bad-operand')
    }
    return { kind: 'UnsignedBigInt', value: umodInverse(obj.value, m.value) }
  } })

  // SColl v6 methods (typeId 12, methodIds 30-33) — phase v6 P3. minVersion:3.
  // Source: sigma/ast/methods.scala SCollectionMethods v6Methods (:1211-1216).
  HANDLERS.set(handlerKey(12, 30), { handler: (obj, args, ctx) => evalCollReverse(obj, args, ctx), minVersion: 3 })
  HANDLERS.set(handlerKey(12, 31), { handler: (obj, args, ctx) => evalCollStartsWith(obj, args, ctx), minVersion: 3 })
  HANDLERS.set(handlerKey(12, 32), { handler: (obj, args, ctx) => evalCollEndsWith(obj, args, ctx), minVersion: 3 })
  HANDLERS.set(handlerKey(12, 33), { handler: (obj, args, ctx) => evalCollGet(obj, args, ctx), minVersion: 3 })

  // v6 numeric methods (toBytes/toBits/bitwise/shift) — all gate on treeVersion >= 3.
  for (const { typeId, methodId, handler } of numericV6Handlers()) {
    HANDLERS.set(handlerKey(typeId, methodId), { handler, minVersion: 3 })
  }
}

registerHandlers()

/**
 * Convert an ErgoBox[] to a Coll[Box] SValue. JVM `CContext.dataInputs` is
 * built by `dataBoxes.toArray.map(_.toTestBox).toColl`
 * (`interpreter/shared/src/main/scala/org/ergoplatform/ErgoLikeContext.scala:149`).
 * `.toColl` is `ArrayOps[T: RType].toColl = Colls.fromArray(arr)` at
 * `core/shared/src/main/scala/sigma/Extensions.scala:16-19`, which calls
 * `fromArray` under an ERASED reference parameter — the generic `fromArray`
 * branch in
 * `core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`, no
 * pair routing. Shape `'array'`, plain, over `Box`.
 */
function dataInputsCollOf(boxes: ErgoBox[]): SValue {
  return fromArray(SBOX, boxes.map((b) => ({ kind: 'Box', value: b })), false)
}

// ---------- SContext.headers helper ----------

/**
 * Convert a Header[] to a Coll[Header] SValue. JVM `CContext.headers`
 * (`interpreter/shared/src/main/scala/sigmastate/eval/CContext.scala:20`)
 * is `Coll[Header]`, passed to the constructor at
 * `interpreter/shared/src/main/scala/org/ergoplatform/ErgoLikeContext.scala:170`.
 * It is built by chain code with `.toColl` on an `Array[Header]`
 * (`core/shared/src/main/scala/sigma/Extensions.scala:16-19`,
 * `ArrayOps[T: RType].toColl = Colls.fromArray(arr)`) at an ERASED reference
 * parameter — the generic `fromArray` branch in
 * `core/shared/src/main/scala/sigma/data/CollsOverArrays.scala:226-233`.
 * Shape `'array'`, plain, over `Header`.
 */
function headersCollOf(headers: Header[]): SValue {
  return fromArray(SHEADER, headers.map((h) => ({ kind: 'Header', value: h })), false)
}

