/**
 * The SType of an Expr, as the JVM's `tpe` reads it (sigma-state 6.0.6; spec
 * docs/specs/2026-09-30-jvm-node-construction-design.md §1; facts/ergoscript-wire.md, "exprTpe as the
 * JVM's tpe read").
 *
 * `exprTpe(e, treeVersion)` is total over the Expr union: it has an arm for every variant, which
 * TypeScript checks at the `default` arm. It mirrors the JVM node's `tpe`, including where that
 * `tpe` throws (a cast of an input's type, `ExprTpeError`). The result depends on the tree version
 * only through its class, below v3 or from v3 (the builder's pre-v3 arithmetic upcast), and is
 * memoized per node and version class. A `MethodCall` or `PropertyCall` returns the type recorded
 * when it was built (`recordCallType`), when there is one.
 *
 * Nodes and the types this returns are never mutated: a result can be a node's own field, and a
 * `ValDef`'s right-hand-side type is shared with every `ValUse` of it.
 *
 * The arms without a JVM citation mirror sigma-rust's `Expr::tpe` (`ergotree-ir/src/mir/expr.rs:252-325`).
 */

import type { BinOp, ByIndex, Expr, MethodCall, PropertyCall, SType, STypeVar, ValUse } from './types'
import { NOTYPE_JVM, SANY_JVM } from './types'
import { isJvmNumeric, isOwnSAny, numericTypeIndex } from './jvm-types'
import {
  methodSignature,
  resolveMethodCallType,
  resolvePropertyCallType,
  resolveSpecializedMethodRange,
  resolveSpecializedPropertyRange,
} from './method-signatures'

import { ExprTpeError } from './expr-tpe-error'

/**
 * The type a `MethodCall` or `PropertyCall` was built with. The JVM's `MethodCall.tpe` is a `val`
 * over the method specialized when the node is built (sigma/ast/values.scala:1355), and Kiama's
 * `dup` passes that same method to a rebuilt node, so no substitution changes a call's type. The
 * parse records it when it builds the call; a rebuild copies it to the new node. Keyed by node, so
 * the `Expr` shape does not change; a node with no record is typed from its children.
 */
const callTypes = new WeakMap<Expr, SType>()
const methodRanges = new WeakMap<Expr, SType>()

/**
 * Record the type the call `e` was built with; `exprTpe` of `e` returns it from then on.
 *
 * Ordering: record a call's type before any ancestor's type is read. `exprTpe` checks the record
 * first for the call itself only; an ancestor's memo entry keeps the type it saw, so an ancestor read
 * before the record keeps the unrecorded type. The parse records a call in its own construction hook,
 * before any ancestor is built (`checkBuild`), and a rewrite copies the record to a rebuilt call inside
 * `mapChildren`, before the rebuilt node is returned to its parent.
 */
export function recordCallType(e: MethodCall | PropertyCall, t: SType): void {
  callTypes.set(e, t)
}

/** The type recorded for `e` by `recordCallType`, if any. */
export function recordedCallType(e: Expr): SType | undefined {
  return callTypes.get(e)
}

/** Record `method.stype.tRange` (before `MethodCall.tpe`'s second explicit substitution). */
export function recordMethodRange(e: MethodCall | PropertyCall, t: SType): void {
  methodRanges.set(e, t)
}

/** The pre-second-substitution method range recorded for `e`, if any. */
export function recordedMethodRange(e: Expr): SType | undefined {
  return methodRanges.get(e)
}

/**
 * Specialized `method.stype.tRange` for `e` before `MethodCall.tpe`'s second explicit
 * substitution, matching `SMethod.extraDescriptors` (`SMethod.scala:108-115`).
 */
export function methodRangeTpe(e: MethodCall | PropertyCall, treeVersion: number): SType {
  const recorded = methodRanges.get(e)
  if (recorded !== undefined) return recorded
  const sig = methodSignature(e.typeId, e.methodId)
  if (sig === undefined) return { tag: 'SAny' }
  if (e.tag === 'MethodCall') {
    const argTypes = e.args.map((arg) => exprTpe(arg, treeVersion))
    const receiver = exprTpe(e.obj, treeVersion)
    return resolveSpecializedMethodRange(sig, receiver, argTypes, e.explicitTypeArgs)
  }
  const receiver = (sig.explicitTypeArgs?.length ?? 0) > 0 ? undefined : exprTpe(e.obj, treeVersion)
  return resolveSpecializedPropertyRange(sig, receiver, e.explicitTypeArgs)
}

/**
 * Parse-order definition linked to a `ValUse` node, mirroring JVM `ValDefTypeStore`
 * (`ValDefTypeStore.scala:9-12`, `ValDefSerializer.scala:48`, `FuncValueSerializer.scala:41`,
 * `ValUseSerializer.scala:19`). The store is flat and updated in parse order, independent
 * of runtime lexical `Env` scoping. Keyed by `ValUse` node so the `Expr` shape does not
 * change; `ValUse` has no children so `mapChildren` returns the same node across rebuilds.
 */
export type ValUseBinding =
  | { kind: 'expr'; expr: Expr }
  | { kind: 'type'; tpe: SType }

const valStoreBindings = new WeakMap<Map<number, SType>, Map<number, ValUseBinding>>()
const valUseSources = new WeakMap<ValUse, ValUseBinding>()

/** Record a parse-order binding in the parallel table attached to `store` (`ValDef` / `FuncValue`). */
export function recordValStoreBinding(
  store: Map<number, SType>,
  id: number,
  binding: ValUseBinding,
): void {
  let table = valStoreBindings.get(store)
  if (table === undefined) {
    table = new Map()
    valStoreBindings.set(store, table)
  }
  table.set(id, binding)
}

/** Link `node` to the latest parse-order binding for `node.valId` in `store` (`ValUseSerializer.scala:19`). */
export function recordValUseFromStore(node: ValUse, store: Map<number, SType>): void {
  const binding = valStoreBindings.get(store)?.get(node.valId)
  if (binding !== undefined) valUseSources.set(node, binding)
}

/** The parse-order binding recorded for `ValUse` `e`, if any. */
export function recordedValUseSource(e: ValUse): ValUseBinding | undefined {
  return valUseSources.get(e)
}

/**
 * Whether the JVM's parse put an `Upcast` over a pre-v3 `ByIndex` index. `ByIndexSerializer` upcasts the index to Int
 * as it reads it (`index.upcastTo(SInt)`, ByIndexSerializer.scala:29-33, syntax.scala:168-177): unless the index is an
 * Int, the tree holds an actual `Upcast` node, evaluated and charged with the index, and Kiama's `dup` keeps that node
 * through a substitution rebuild (Rewriter.scala:236-320), re-running its constructor's check over a rewritten index
 * (`checkBuild`'s `'rebuild'` site). So the decision is fixed when the node is parsed and survives a rewrite of the index
 * beneath it, as a call's type does (`callTypes`). ergots inserts no node. It records the decision on the ByIndex, keyed
 * by node so the `Expr` shape does not change:
 *   - `'upcast'`: the index is statically Byte or Short, so the JVM's `Upcast` is there;
 *   - `'int'`: the index is statically Int, so it is not;
 *   - `'unknown'`: the index types as ergots' own SAny (residual 1), so ergots cannot tell, and the arm decides by the
 *     value's kind.
 * A node with no record was built through the API, which no JVM path does, or parsed from v3, which inserts nothing:
 * the arm decides from `exprTpe` of its index (`indexUpcastOf`).
 */
export type IndexUpcast = 'upcast' | 'int' | 'unknown'

const indexUpcasts = new WeakMap<Expr, IndexUpcast>()

/**
 * The decision for an index typed `t` (`upcastTo`, syntax.scala:168-177): an `Upcast` unless it is an Int. A type the
 * parse does not accept as an index (wider than Int, not numeric) gives `'int'`: an Int value only.
 */
export function indexUpcastOf(t: SType): IndexUpcast {
  if (isOwnSAny(t)) return 'unknown'
  return t.tag === 'SByte' || t.tag === 'SShort' ? 'upcast' : 'int'
}

/** Record the decision the parse made for the pre-v3 `ByIndex` `e`; a rebuild copies it (`mapChildren`). */
export function recordIndexUpcast(e: ByIndex, d: IndexUpcast): void {
  indexUpcasts.set(e, d)
}

/** The decision recorded for `e` by `recordIndexUpcast`, if any. */
export function recordedIndexUpcast(e: Expr): IndexUpcast | undefined {
  return indexUpcasts.get(e)
}

/**
 * Which operand of a pre-v3 relation the JVM's builder wrapped in an `Upcast`. Before v3 the parse builds EQ and NEQ
 * through `equalityOp`, and LT, LE, GT and GE through `comparisonOp`, and both run `applyUpcast`: when the operand types
 * are two different numeric types, the narrower operand is wrapped in an `Upcast` to the wider type
 * (SigmaBuilder.scala:674-704; `upcastTo`, syntax.scala:168-177; a no-op from v3, SigmaBuilder.scala:757-763). Kiama's
 * `dup` rebuilds that `Upcast` over a rewritten operand and re-runs its constructor's check,
 * `require(input.tpe.isInstanceOf[SNumericType])` (trees.scala:398), which reads the operand's type. The relation's own
 * constructor reads nothing. ergots inserts no node. The parse records the wrapped operand on the relation, keyed by
 * node so the `Expr` shape does not change, a rebuild copies it (`mapChildren`), and `checkBuild`'s `'rebuild'` site
 * reads that operand:
 *   - `'left'`, `'right'`: that operand, the narrower of two different numeric types;
 *   - `'unknown'`: an operand types as ergots' own SAny (residual 1), so ergots cannot tell whether the builder wrapped
 *     either operand, and a rebuild reads neither.
 * No record: the builder wrapped neither operand (the types are equal, or not both numeric), the tree is v3 or later, or
 * the node was built through the API. Pre-v3 arithmetic records its `Upcast` separately (`recordArithUpcast`), because
 * `ArithOp`'s `val opType` (trees.scala:708) reads both operands' types without re-running the `Upcast`'s `require`
 * (trees.scala:397).
 */
export type RelationUpcast = 'left' | 'right' | 'unknown'

const relationUpcasts = new WeakMap<Expr, RelationUpcast>()

/**
 * `applyUpcast`'s choice for a relation whose operands type as `lt` and `rt`, before v3 (SigmaBuilder.scala:674-683):
 * the narrower of two different numeric types (`numericTypeIndex`), `'unknown'` where either types as ergots' own SAny,
 * or none.
 */
export function relationUpcastOf(lt: SType, rt: SType): RelationUpcast | undefined {
  if (isOwnSAny(lt) || isOwnSAny(rt)) return 'unknown'
  if (!isJvmNumeric(lt) || !isJvmNumeric(rt) || lt.tag === rt.tag) return undefined
  return numericTypeIndex(lt) < numericTypeIndex(rt) ? 'left' : 'right'
}

/** Record the operand the builder wrapped in the pre-v3 relation `e`; a rebuild copies it (`mapChildren`). */
export function recordRelationUpcast(e: BinOp, d: RelationUpcast): void {
  relationUpcasts.set(e, d)
}

/** The operand recorded for `e` by `recordRelationUpcast`, if any. */
export function recordedRelationUpcast(e: Expr): RelationUpcast | undefined {
  return relationUpcasts.get(e)
}

/**
 * Which operand of a pre-v3 arithmetic node the JVM's builder wrapped in an `Upcast`, and to what target type
 * (`DeserializationSigmaBuilder.arithOp` → `applyUpcast`, SigmaBuilder.scala:674-683, 707-712, 750-763).
 * Unlike relations, a parsed pre-v3 `Arith` records `'none'` explicitly when the builder inserted no `Upcast`
 * (equal numeric types, or non-numeric operand) so a subsequent substitution of a wider default cannot be mistaken
 * for an unrecorded API-built node and trigger widening at eval.
 *   - `{ side: 'left', target }`: left operand was wrapped in `Upcast(left, target)` (so `ArithOp.tpe` is `target`);
 *   - `{ side: 'right', target }`: right operand was wrapped in `Upcast(right, target)` (`ArithOp.tpe` stays `left.tpe`);
 *   - `{ side: 'none' }`: builder inserted no `Upcast`;
 *   - `{ side: 'unknown' }`: an operand typed as ergots' own `SAny` (residual 1), so the upcast choice is unknown.
 */
export type ArithUpcast =
  | { side: 'left' | 'right'; target: SType }
  | { side: 'none' | 'unknown' }

const arithUpcasts = new WeakMap<Expr, ArithUpcast>()

/**
 * `applyUpcast`'s choice for a pre-v3 arithmetic node whose operands type as `lt` and `rt` (SigmaBuilder.scala:674-683).
 */
export function arithUpcastOf(lt: SType, rt: SType): ArithUpcast {
  if (!isOwnSAny(lt) && !isJvmNumeric(lt)) return { side: 'none' }
  if (!isOwnSAny(rt) && !isJvmNumeric(rt)) return { side: 'none' }
  if (isOwnSAny(lt) || isOwnSAny(rt)) return { side: 'unknown' }
  // Below tree v3, type code 9 (`SUnsignedBigInt`) is rejected at parse
  // (`TypeSerializer.scala:264-270`) and `containersV5` has no method returning
  // it (`methods.scala:171-187`), so `applyUpcast` never upcasts UBI below v3.
  if (lt.tag === 'SUnsignedBigInt' || rt.tag === 'SUnsignedBigInt') return { side: 'none' }
  if (lt.tag === rt.tag) return { side: 'none' }
  return numericTypeIndex(lt) < numericTypeIndex(rt)
    ? { side: 'left', target: rt }
    : { side: 'right', target: lt }
}

/** Record the pre-v3 builder upcast decision for arithmetic node `e`; a rebuild copies it (`mapChildren`). */
export function recordArithUpcast(e: BinOp, d: ArithUpcast): void {
  arithUpcasts.set(e, d)
}

/** The pre-v3 builder upcast decision recorded for `e` by `recordArithUpcast`, if any. */
export function recordedArithUpcast(e: Expr): ArithUpcast | undefined {
  return arithUpcasts.get(e)
}

/** A type read's outcome. Only an `ExprTpeError`, the JVM's verdict on the node, is kept. */
type Memo = { ok: SType } | { err: ExprTpeError }
/** Memo per version class: below v3 (the builder's upcast) and from v3 (`isV3OrLaterErgoTreeVersion`). */
const memoBeforeV3 = new WeakMap<Expr, Memo>()
const memoFromV3 = new WeakMap<Expr, Memo>()

/**
 * The JVM's `tpe` of `e` in a tree of version `treeVersion`. Memoized per node and version class; a
 * failure (an `ExprTpeError`) rethrows the same error object. Any other throw, such as an engine
 * error, is not kept.
 */
export function exprTpe(e: Expr, treeVersion: number): SType {
  if (e.tag === 'MethodCall' || e.tag === 'PropertyCall') {
    const recorded = callTypes.get(e)
    if (recorded !== undefined) return recorded
  }
  // The class test is arithTpe's, `>= 3` (isV3OrLaterErgoTreeVersion, VersionContext.scala:29).
  const memo = treeVersion >= 3 ? memoFromV3 : memoBeforeV3
  const hit = memo.get(e)
  if (hit !== undefined) {
    if ('ok' in hit) return hit.ok
    throw hit.err
  }
  let t: SType
  try {
    t = computeTpe(e, treeVersion)
  } catch (err) {
    if (err instanceof ExprTpeError) memo.set(e, { err })
    throw err
  }
  memo.set(e, { ok: t })
  return t
}

/**
 * exprTpe mirrors the JVM node's `tpe`, including where that `tpe` throws. Some nodes cast their
 * input's type while the JVM builds or types them (`ByIndex`, `OptionGet`, `SelectField`, `Map`'s
 * mapper, `OptionGetOrElse`, `Filter`, `Slice`, `Append`): the JVM's `SAny` and its `NoType`
 * (`SANY_JVM`, `NOTYPE_JVM`) fail the cast with a `ClassCastException`, a hard reject. The error for
 * that, with the arm's own code.
 */
function classCast(node: string, t: SType, code: string): ExprTpeError {
  const what = t === SANY_JVM ? "the JVM's SAny" : "the JVM's NoType"
  return new ExprTpeError(`${node}: its input types as ${what}, which the JVM cannot cast (ClassCastException)`, code)
}

/**
 * The type of an arithmetic node (`ArithOp`, sigma/ast/trees.scala:704-708). From v3 it is the left
 * operand's (`tpe = left.tpe`), and the right operand is not read. Before v3 the parse builds it
 * through `DeserializationSigmaBuilder.arithOp`, whose `applyUpcast` reads both operand types and,
 * when both are numeric and differ, upcasts each to the wider (SigmaBuilder.scala:674-683, 707-712,
 * 750-765; `SNumericType.max`, core/.../sigma/ast/SType.scala:379-380), so the node's type is the
 * wider one. The rewrite itself is residual 11: the bytes are written back as read.
 *
 * ergots' own SAny stands for a type ergots cannot compute (residual 1), numeric or not. An own-SAny
 * left operand leaves the type unknown. An own-SAny right operand leaves it unknown when the left
 * one is numeric, since the JVM's could be the wider; when the left one is not numeric, no upcast
 * can happen, and the type is the left one's.
 */
function arithTpe(e: BinOp, v: number): SType {
  if (v < 3) {
    const rec = arithUpcasts.get(e)
    if (rec !== undefined) {
      if (rec.side === 'left') return rec.target
      if (rec.side === 'right' || rec.side === 'none') return exprTpe(e.left, v)
      // rec.side === 'unknown': fall through to live operand inference below.
    }
  }
  const lt = exprTpe(e.left, v)
  if (v >= 3) return lt
  const rt = exprTpe(e.right, v)
  if (isOwnSAny(lt)) return lt
  if (!isJvmNumeric(lt)) return lt
  if (isOwnSAny(rt)) return rt
  if (isJvmNumeric(rt) && lt.tag !== rt.tag) {
    return numericTypeIndex(rt) > numericTypeIndex(lt) ? rt : lt
  }
  return lt
}

/**
 * `Filter`, `Slice` and `Append` cast their input's type to `SCollection`: `Filter` wherever its
 * type is read (`def tpe`, sigma/ast/transformers.scala:121), `Slice` and `Append` when they are built
 * (`val tpe = input.tpe`, :89, :62). An `STuple` is an `SCollection` (core/.../sigma/ast/SType.scala:838)
 * and passes, as does ergots' own SAny (residual 1); the node's type is the input's.
 */
function collectionCastTpe(input: Expr, v: number, node: string, prefix: string): SType {
  const it = exprTpe(input, v)
  if (it === SANY_JVM || it === NOTYPE_JVM) throw classCast(node, it, `${prefix}-input-class-cast`)
  if (it.tag === 'SColl' || it.tag === 'STuple' || isOwnSAny(it)) return it
  throw new ExprTpeError(
    `${node}.input has tpe ${it.tag}, which the JVM cannot cast to SCollection (ClassCastException)`,
    `${prefix}-input-not-scoll`
  )
}

/**
 * The arms. Each reads a child's type through `exprTpe(child, v)`. `v` matters only through its
 * class, `v >= 3` (the arithmetic arm); an arm that needs a finer split needs its own memo class.
 */
function computeTpe(e: Expr, v: number): SType {
  switch (e.tag) {
    case 'Const':
      return e.tpe
    case 'ConstPlaceholder':
      return e.tpe
    case 'BlockValue':
      // BlockValue's type is the type of its result expression
      // (sigma-rust `mir/block.rs::BlockValue::tpe`).
      return exprTpe(e.result, v)
    case 'ValDef':
      // ValDef's type is the type of its rhs
      // (sigma-rust `mir/val_def.rs::ValDef::tpe`).
      return exprTpe(e.rhs, v)
    case 'ValUse':
      return e.tpe
    case 'If':
      // sigma-rust `mir/if_op.rs::If::tpe` (line 27): the type of an If is
      // the type of its true branch. Well-typed trees have matching branch
      // types; sigma-rust does not enforce this at the IR layer.
      return exprTpe(e.trueBranch, v)
    case 'FuncValue': {
      // sigma-rust `mir/func_value.rs::FuncValue::new` (lines 62-75):
      // FuncValue's type is an `SFunc { t_dom = args.map(_.tpe), t_range = body.tpe, tpe_params = [] }`.
      // We mirror that.
      const args = e.args.map((a) => a.tpe)
      const result = exprTpe(e.body, v)
      const tpeParams: STypeVar[] = []
      return { tag: 'SFunc', args, result, tpeParams }
    }
    case 'Apply': {
      // JVM Apply.tpe (sigma/ast/values.scala:1247-1251), a lazy val that never throws: SFunc → its
      // range; a collection (SCollectionType) → its element type; anything else → NoType,
      // NOTYPE_JVM (mir/types.ts): the JVM's SAny or NoType, an STuple (it extends the SCollection
      // trait but is not an SCollectionType, SType.scala:766, 838), and any other type. ergots' own
      // SAny (caller-built calls outside the 199-pair catalog) stays itself.
      const ft = exprTpe(e.func, v)
      if (ft.tag === 'SFunc') return ft.result
      if (ft.tag === 'SColl') return ft.elem
      if (isOwnSAny(ft)) return ft
      return NOTYPE_JVM
    }
    case 'ByIndex': {
      // JVM ByIndex.tpe = input.tpe.elemType, a val (sigma/ast/transformers.scala:254): built with
      // the node, it casts the input's type to SCollection. A tuple is one: STuple extends
      // SCollection[SAny] with elemType = SAny (core/.../sigma/ast/SType.scala:838-841), so ByIndex
      // over a tuple types as the JVM's SAny, SANY_JVM (mir/types.ts), which rule 1001 fails. The
      // JVM's SAny and NoType fail the cast.
      //
      // ergots' own SAny (caller-built calls outside the 199-pair catalog) passes through as itself.
      // Every casting arm below does the same.
      const it = exprTpe(e.input, v)
      if (it === SANY_JVM || it === NOTYPE_JVM) {
        throw classCast('ByIndex', it, 'by-index-input-class-cast')
      }
      if (it.tag === 'SAny') {
        return it
      }
      if (it.tag === 'STuple') {
        return SANY_JVM
      }
      if (it.tag !== 'SColl') {
        throw new ExprTpeError(
          `ByIndex.input has tpe ${it.tag}, expected SColl`,
          'by-index-input-not-scoll'
        )
      }
      return it.elem
    }
    case 'GlobalVars':
      // sigma-rust `mir/global_vars.rs::GlobalVars::tpe` (line 32-41): each
      // kind has a fixed nullary type. The switch is exhaustive over the six
      // declared kinds; TypeScript can verify exhaustiveness when this is the
      // tail expression of the arm.
      switch (e.kind) {
        case 'Height':
          return { tag: 'SInt' }
        case 'Inputs':
          return { tag: 'SColl', elem: { tag: 'SBox' } }
        case 'Outputs':
          return { tag: 'SColl', elem: { tag: 'SBox' } }
        case 'SelfBox':
          return { tag: 'SBox' }
        case 'MinerPubKey':
          return { tag: 'SColl', elem: { tag: 'SByte' } }
        case 'GroupGenerator':
          return { tag: 'SGroupElement' }
      }
    case 'OptionGet': {
      // JVM OptionGet.tpe = input.tpe.elemType (sigma/ast/transformers.scala:601), read by the val
      // opType while the node is built (:600): a cast of the input's type to SOption. The JVM's SAny
      // and NoType fail it; ergots' own SAny passes through (the ByIndex arm).
      const it = exprTpe(e.input, v)
      if (it === SANY_JVM || it === NOTYPE_JVM) {
        throw classCast('OptionGet', it, 'option-get-input-class-cast')
      }
      if (it.tag === 'SAny') {
        return it
      }
      if (it.tag !== 'SOption') {
        throw new ExprTpeError(
          `OptionGet.input has tpe ${it.tag}, expected SOption`,
          'option-get-input-not-soption'
        )
      }
      return it.elem
    }
    case 'PropertyCall': {
      // A recorded type (recordCallType) is returned by exprTpe before this arm runs.
      //
      // Resolve from the complete JVM method catalog. A pair outside that
      // catalog can only be caller-built MIR because the wire parser runs
      // SMethod.fromIds first; it retains ergots' unresolved SAny behavior.
      const sig = methodSignature(e.typeId, e.methodId)
      if (sig === undefined) return { tag: 'SAny' }
      // PropertyCallSerializer.scala:36-50 at sigma-state v6.0.7 reads obj.tpe
      // only for a method without explicit type arguments.
      const receiver = (sig.explicitTypeArgs?.length ?? 0) > 0
        ? undefined
        : exprTpe(e.obj, v)
      return resolvePropertyCallType(sig, receiver, e.explicitTypeArgs)
    }
    case 'SelectField': {
      // JVM SelectField.tpe = input.tpe.items(fieldIndex - 1), a val (sigma/ast/transformers.scala:294):
      // built with the node, it casts the input's type to STuple (1-based index), then indexes it. The
      // JVM's SAny and NoType fail the cast. The index is the JVM's signed Byte
      // (SelectFieldSerializer.scala:22), so 128 and more are negative there: items(fieldIndex - 1)
      // throws IndexOutOfBoundsException for them, for 0, and past the arity. For a known type the
      // cast comes first, then the index.
      const it = exprTpe(e.input, v)
      if (it === SANY_JVM || it === NOTYPE_JVM) {
        throw classCast('SelectField', it, 'select-field-input-class-cast')
      }
      const inByteRange = e.fieldIndex >= 1 && e.fieldIndex <= 127
      if (isOwnSAny(it)) {
        // ergots' own SAny (residual 1) passes through for an index of 1 to 127 (the ByIndex arm). An
        // index of 0, or 128 and more, the JVM rejects whatever the real type: a ClassCastException for
        // a non-tuple, an IndexOutOfBoundsException for any tuple (a local sigma-state 6.0.6 probe:
        // CONTEXT.dataInputs gives the first, SELF.creationInfo the second). Inside a decoded script
        // that class matters, since the substitution swallows a class cast (Rewriter.scala:180-191),
        // and ergots cannot know the real type (residual 1).
        if (!inByteRange) {
          throw new ExprTpeError(
            `SelectField.fieldIndex ${e.fieldIndex} is out of range for any tuple (the JVM's signed Byte index)`,
            'select-field-out-of-range'
          )
        }
        return it
      }
      if (it.tag !== 'STuple') {
        throw new ExprTpeError(
          `SelectField.input has tpe ${it.tag}, expected STuple`,
          'select-field-input-not-stuple'
        )
      }
      if (!inByteRange || e.fieldIndex > it.items.length) {
        throw new ExprTpeError(
          `SelectField.fieldIndex ${e.fieldIndex} out of range for tuple of arity ${it.items.length}`,
          'select-field-out-of-range'
        )
      }
      return it.items[e.fieldIndex - 1]!
    }
    case 'Upcast':
      // sigma-rust `mir/upcast.rs::Upcast::tpe` (line 51-53): the type is the
      // target type stored on the node. (Our TS shape names this field `tpe`.)
      return e.tpe
    case 'BinOp':
      // sigma-rust `mir/bin_op.rs::BinOp::tpe` (line 234-241): Relation and
      // Logical kinds always return SBoolean; Arith and Bit kinds inherit
      // the type of the left operand. JVM ArithOp.tpe = left.tpe, with no cast and no
      // require (sigma/ast/trees.scala:707-708), so it passes the JVM's SAny through; before v3 the
      // builder's upcast widens it (arithTpe).
      switch (e.op.kind) {
        case 'Relation':
        case 'Logical':
          return { tag: 'SBoolean' }
        case 'Arith':
          return arithTpe(e, v)
        case 'Bit':
          // JVM BitOp.tpe = left.tpe (sigma/ast/trees.scala:915). mkBitOr and its siblings build
          // BitOp with no applyUpcast (SigmaBuilder.scala:637-653), so the type is the left operand's
          // at every version. The constructor's require (:913) is checkBuild's (wire/check-build.ts).
          return exprTpe(e.left, v)
        default: {
          const _exhaust: never = e.op
          throw new ExprTpeError(
            `BinOp: unhandled op kind ${JSON.stringify(_exhaust)}`,
            'bin-op-kind-unhandled'
          )
        }
      }
    case 'ExtractAmount':
      // sigma-rust `mir/extract_amount.rs::ExtractAmount::tpe` (line 21-23):
      // always SLong (a Box's nanoErg value).
      return { tag: 'SLong' }
    case 'ExtractRegisterAs':
      // sigma-rust `mir/extract_reg_as.rs::ExtractRegisterAs::tpe` (line 53-56):
      // SOption(elemTpe). The result is always wrapped in SOption since a
      // register may be empty.
      return { tag: 'SOption', elem: e.elemTpe }
    case 'Filter':
      // sigma-rust `mir/coll_filter.rs::Filter::tpe` (line 57-60): the
      // type is `SColl(elem_tpe)` where elem_tpe is the input collection's
      // element type. Equivalent to returning the input's own type (since
      // filtering preserves the collection's shape).
      // JVM Filter.tpe: SCollection[IV] = input.tpe, a def (sigma/ast/transformers.scala:121): it
      // casts the input's type to SCollection where the node's type is read, not when it is built.
      return collectionCastTpe(e.input, v, 'Filter', 'filter')
    case 'GetVar':
      // sigma-rust `mir/get_var.rs::GetVar::tpe` (line 24-27): SOption(varTpe).
      // Context variables are always optional (extension entries may be absent).
      return { tag: 'SOption', elem: e.varTpe }
    case 'Tuple':
      // sigma-rust `mir/tuple.rs::Tuple::tpe` (line 36-40): STuple of each
      // item's tpe.
      return { tag: 'STuple', items: e.items.map((i) => exprTpe(i, v)) }
    case 'ExtractId':
      // sigma-rust `mir/extract_id.rs::ExtractId::tpe` (line 21-23):
      // SColl[SByte] (a 32-byte transaction id).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'ExtractScriptBytes':
      // sigma-rust `mir/extract_script_bytes.rs::ExtractScriptBytes::tpe`:
      // SColl[SByte] (raw ErgoTree bytes of the guarding script).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'DecodePoint':
      // sigma-rust `mir/decode_point.rs::DecodePoint::tpe`: SGroupElement
      // (parsed compressed-point bytes).
      return { tag: 'SGroupElement' }
    case 'MultiplyGroup':
      // sigma-rust `mir/multiply_group.rs::MultiplyGroup::tpe`: SGroupElement
      // (group multiplication g·h of two GroupElements). Walker halt at
      // mainnet h=1,140,116 tx#6 input 0 (ValDef rhs).
      return { tag: 'SGroupElement' }
    case 'Exponentiate':
      // sigma-rust `mir/exponentiate.rs::Exponentiate::tpe`: SGroupElement
      // (g^x: GroupElement base, BigInt exponent → GroupElement). Same class
      // as MultiplyGroup; ships with it to pre-empt the identical halt.
      return { tag: 'SGroupElement' }
    // ── exprTpe coverage completion (walker h=1,140,116 tx#6 — a complex
    // contract whose ValDef rhs's exercised many variants the lazy switch never
    // got arms for). Every result type verified against sigma-rust mir/*.rs. ──
    case 'CalcSha256':
      // mir/calc_sha256.rs::CalcSha256::tpe → SColl[SByte] (32-byte digest).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'BitInversion':
      // mir/bit_inversion.rs::BitInversion::tpe → input.post_eval_tpe()
      // (bitwise NOT preserves the numeric operand type).
      // JVM BitInversion.tpe = input.tpe (sigma/ast/trees.scala:902). The constructor's require
      // (:900) is checkBuild's (wire/check-build.ts).
      return exprTpe(e.input, v)
    case 'CreateAvlTree':
      // mir/create_avl_tree.rs::CreateAvlTree::tpe → SAvlTree.
      return { tag: 'SAvlTree' }
    case 'CreateProveDhTuple':
      // mir/create_prove_dh_tuple.rs::CreateProveDhTuple::tpe → SSigmaProp.
      return { tag: 'SSigmaProp' }
    case 'ExtractBytes':
      // mir/extract_bytes.rs::ExtractBytes::tpe → SColl[SByte] (SBox.bytes).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'SubstConstants':
      // mir/subst_const.rs::SubstConstants::tpe → SColl[SByte] (ErgoTree bytes
      // with constants substituted).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'TreeLookup':
      // mir/tree_lookup.rs::TreeLookup::tpe → SOption[SColl[SByte]].
      return { tag: 'SOption', elem: { tag: 'SColl', elem: { tag: 'SByte' } } }
    case 'XorOf':
      // mir/xor_of.rs::XorOf::tpe → SBoolean (XOR-reduction of a Coll[Boolean]).
      return { tag: 'SBoolean' }
    case 'SigmaPropIsProven':
      // mir/sigma_prop_is_proven.rs::SigmaPropIsProven::tpe → SBoolean.
      return { tag: 'SBoolean' }
    case 'Global':
      // sigma-rust mir/expr.rs:266 — Expr::Global → SGlobal.
      return { tag: 'SGlobal' }
    case 'Context':
      // sigma-rust mir/expr.rs:267 — Expr::Context → SContext.
      return { tag: 'SContext' }
    case 'LastBlockUtxoRootHash':
      // JVM values.scala:1490 — `case object LastBlockUtxoRootHash extends
      // NotReadyValueAvlTree`: tpe is SAvlTree (no sigma-rust counterpart;
      // F5 batch 4, Ask-13).
      return { tag: 'SAvlTree' }
    case 'ZkProofBlock':
      // mir/zk_proof.rs::ZkProofBlock::tpe → SBoolean (body is SSigmaProp, but
      // the ZK-scope block's value type is SBoolean).
      return { tag: 'SBoolean' }
    case 'And':
      // sigma-rust `mir/and.rs::And::tpe`: SBoolean (AND-reduction of a
      // Coll[Boolean]).
      return { tag: 'SBoolean' }
    case 'Or':
      // sigma-rust `mir/or.rs::Or::tpe`: SBoolean (OR-reduction of a
      // Coll[Boolean]).
      return { tag: 'SBoolean' }
    case 'Xor':
      // sigma-rust `mir/xor.rs::Xor::tpe`: SColl[SByte] (bytewise XOR
      // of two byte collections).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'Atleast':
      // sigma-rust `mir/atleast.rs::Atleast::tpe` (lines 49-51):
      // SSigmaProp (threshold composition over Coll[SigmaProp] — used
      // by Ergo's foundation 2-of-3 multisig at h=3850 mainnet).
      return { tag: 'SSigmaProp' }
    case 'LongToByteArray':
      // sigma-rust `mir/long_to_byte_array.rs::LongToByteArray::tpe`:
      // SColl[SByte] (8 big-endian bytes of an i64).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'SizeOf':
      // sigma-rust `mir/coll_size.rs::SizeOf::tpe`: SInt.
      return { tag: 'SInt' }
    case 'Slice':
      // sigma-rust `mir/coll_slice.rs::Slice::tpe`: inherits from input.
      // JVM Slice.tpe = input.tpe, a val (sigma/ast/transformers.scala:89): built with the node, it
      // casts the input's type to SCollection.
      return collectionCastTpe(e.input, v, 'Slice', 'slice')
    case 'Collection':
      // sigma-rust `mir/collection.rs::Collection::tpe` (line 63-72): the
      // element type is SBoolean for BoolConstants, else the stored elem_tpe.
      // Result is wrapped in SColl.
      return e.kind === 'BoolConstants'
        ? { tag: 'SColl', elem: { tag: 'SBoolean' } }
        : { tag: 'SColl', elem: e.elemTpe }
    case 'LogicalNot':
      // sigma-rust `mir/logical_not.rs::LogicalNot::tpe`: SBoolean.
      return { tag: 'SBoolean' }
    case 'CalcBlake2b256':
      // sigma-rust `mir/calc_blake2b256.rs::CalcBlake2b256::tpe`: SColl[SByte]
      // (32 bytes of hash output).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'SigmaPropBytes':
      // sigma-rust `mir/sigma_prop_bytes.rs::SigmaPropBytes::tpe`:
      // SColl[SByte] (serialized sigma-protocol proposition bytes).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'MethodCall': {
      // A recorded type (recordCallType) is returned by exprTpe before this arm runs.
      //
      // MethodCallSerializer.scala:77-97 at sigma-state v6.0.7 reads argument
      // types before the receiver, specializes the method, and MethodCall.tpe
      // applies the explicit substitution a second time (values.scala:1355-1357).
      const sig = methodSignature(e.typeId, e.methodId)
      if (sig === undefined) return { tag: 'SAny' }
      const argTypes = e.args.map((arg) => exprTpe(arg, v))
      const receiver = exprTpe(e.obj, v)
      return resolveMethodCallType(sig, receiver, argTypes, e.explicitTypeArgs)
    }
    case 'Downcast':
      // sigma-rust `mir/downcast.rs::Downcast::tpe`: target type stored on
      // the node. Symmetric to Upcast.
      return e.tpe
    case 'Append':
      // sigma-rust `mir/coll_append.rs::Append::tpe` (line 55-60): the
      // type of the input collection (Append::new validates input.tpe ===
      // col2.tpe; later modifications are unchecked). Same shape as Filter
      // and Slice.
      // JVM Append.tpe = input.tpe, a val (sigma/ast/transformers.scala:62): built with the node, it
      // casts the input's type to SCollection; col2's type is not read.
      return collectionCastTpe(e.input, v, 'Append', 'append')
    case 'Fold':
      // sigma-rust `mir/coll_fold.rs::Fold::tpe` (line 60-62): the type of
      // the `zero` accumulator. The fold reduces a Coll[T] using a
      // (B, T) => B function starting from `zero: B`, so the result type
      // is whatever `zero` is.
      return exprTpe(e.zero, v)
    case 'Map': {
      // sigma-rust `mir/coll_map.rs::Map::tpe` (line 53-56): SColl wrapping
      // the mapper function's range. We project mapper.tpe (must be SFunc)
      // and wrap its result.
      // JVM MapCollection.tpe = SCollection(mapper.tpe.tRange), a val (sigma/ast/transformers.scala:38):
      // built with the node, it casts the mapper's type to SFunc. The JVM's SAny and NoType fail the
      // cast. ergots' own SAny (caller-built calls outside the 199-pair catalog) is returned rather
      // than thrown (the ByIndex arm), so downstream val-def stores accept the binding.
      const mt = exprTpe(e.mapper, v)
      if (mt === SANY_JVM || mt === NOTYPE_JVM) {
        throw classCast('Map (its mapper)', mt, 'map-mapper-class-cast')
      }
      if (mt.tag === 'SAny') {
        return mt
      }
      if (mt.tag !== 'SFunc') {
        throw new ExprTpeError(
          `Map.mapper has tpe ${mt.tag}, expected SFunc`,
          'map-mapper-not-sfunc'
        )
      }
      return { tag: 'SColl', elem: mt.result }
    }
    case 'Exists':
      // sigma-rust `mir/coll_exists.rs::Exists::tpe` (line 58-60): SBoolean
      // (predicate over a collection).
      return { tag: 'SBoolean' }
    case 'ForAll':
      // sigma-rust `mir/coll_forall.rs::ForAll::tpe` (line 58-60): SBoolean
      // (predicate over a collection).
      return { tag: 'SBoolean' }
    case 'ByteArrayToLong':
      // sigma-rust `mir/byte_array_to_long.rs::ByteArrayToLong::tpe` (line
      // 23-25): SLong (8-byte big-endian decode).
      return { tag: 'SLong' }
    case 'ByteArrayToBigInt':
      // sigma-rust `mir/byte_array_to_bigint.rs::ByteArrayToBigInt::tpe`
      // (line 23-25): SBigInt (variable-width big-endian decode).
      return { tag: 'SBigInt' }
    case 'ExtractBytesWithNoRef':
      // sigma-rust `mir/extract_bytes_with_no_ref.rs::ExtractBytesWithNoRef::tpe`
      // (line 21-23): SColl[SByte] (serialized box minus its txid + index).
      return { tag: 'SColl', elem: { tag: 'SByte' } }
    case 'CreateProveDlog':
      // sigma-rust `mir/create_provedlog.rs::CreateProveDlog::tpe` (line
      // 21-23): SSigmaProp (a ProveDlog leaf around a GroupElement).
      return { tag: 'SSigmaProp' }
    case 'OptionIsDefined':
      // sigma-rust `mir/option_is_defined.rs::OptionIsDefined::tpe` (line
      // 20-22): SBoolean (whether the option is Some).
      return { tag: 'SBoolean' }
    case 'OptionGetOrElse': {
      // sigma-rust `mir/option_get_or_else.rs::OptionGetOrElse::tpe` (line
      // 47-49): the element type of the input SOption.
      // JVM OptionGetOrElse.tpe = input.tpe.elemType (sigma/ast/transformers.scala:626), read by the
      // val opType while the node is built (:625): a cast of the input's type to SOption. The JVM's
      // SAny and NoType fail it; ergots' own SAny passes through (the ByIndex arm).
      const it = exprTpe(e.input, v)
      if (it === SANY_JVM || it === NOTYPE_JVM) {
        throw classCast('OptionGetOrElse', it, 'option-get-or-else-input-class-cast')
      }
      if (it.tag === 'SAny') {
        return it
      }
      if (it.tag !== 'SOption') {
        throw new ExprTpeError(
          `OptionGetOrElse.input has tpe ${it.tag}, expected SOption`,
          'option-get-or-else-input-not-soption'
        )
      }
      return it.elem
    }
    case 'Negation':
      // sigma-rust `mir/negation.rs::Negation::tpe` (line 20-22): the
      // input's type (negation preserves the numeric type — SByte/SShort/
      // SInt/SLong/SBigInt). Negation::try_build validates is_numeric.
      // JVM Negation.tpe = input.tpe (sigma/ast/trees.scala:884). The constructor's require (:882) is
      // checkBuild's (wire/check-build.ts).
      return exprTpe(e.input, v)
    case 'ExtractCreationInfo':
      // sigma-rust `mir/extract_creation_info.rs::ExtractCreationInfo::tpe`
      // (line 23-25): STuple(SInt, SColl[SByte]) — the (block_height,
      // tx_id_with_index) pair stored on every box.
      return {
        tag: 'STuple',
        items: [{ tag: 'SInt' }, { tag: 'SColl', elem: { tag: 'SByte' } }],
      }
    case 'BoolToSigmaProp':
      // sigma-rust `mir/bool_to_sigma.rs::BoolToSigmaProp::tpe` (line 25-27):
      // SSigmaProp (lifts an SBoolean into the sigma-protocol world; result
      // is TrueProp/FalseProp at evaluation time).
      return { tag: 'SSigmaProp' }
    case 'SigmaOr':
    case 'SigmaAnd':
      // sigma-rust `mir/sigma_or.rs::SigmaOr::tpe` (line 52-54) and
      // `mir/sigma_and.rs::SigmaAnd::tpe`: both SSigmaProp. Both validate
      // that every item is SSigmaProp (else InvalidArgumentError); the
      // result composition itself is SSigmaProp.
      return { tag: 'SSigmaProp' }
    case 'DeserializeContext':
    case 'DeserializeRegister':
      // sigma-rust `mir/deserialize_context.rs::DeserializeContext::tpe`
      // (line 28-31) and `mir/deserialize_register.rs::DeserializeRegister::tpe`
      // (line 40-43): both return the arm's static `e.tpe` field — the declared
      // result type of the deserialized script. The substitute-pre-pass
      // (eval/_substitute-deserialize.ts) validates the parsed inner Expr's
      // tpe against this declared tpe at substitute time.
      return e.tpe
    case 'ModQ':
    case 'ModQArith':
      // JVM ModQ.tpe and ModQArithOp.tpe are both SBigInt vals
      // (ast/trees.scala:957, 968).
      return { tag: 'SBigInt' }
    case 'TaggedVariable':
      // JVM TaggedVariableNode.tpe is the type the node was built with
      // (ast/values.scala:455).
      return e.tpe
    default: {
      // Unreachable for an Expr: every variant has an arm above, which TypeScript checks here. A
      // node of no known variant (a caller outside the type system) still gets a descriptive error.
      const unknownVariant: never = e
      throw new ExprTpeError(
        `exprTpe: variant '${(unknownVariant as { tag: string }).tag}' has no type arm`,
        'tpe-not-implemented'
      )
    }
  }
}
