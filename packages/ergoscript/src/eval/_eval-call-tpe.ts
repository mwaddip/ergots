/**
 * Eval-only static type recovery for `MapCollection`, `Coll.map` (`12:3`), and
 * `Coll.flatMap` (`12:15`).
 *
 * Looks up JVM method signatures in `METHOD_SIGNATURES` (`mir/method-signatures.ts`)
 * so `Map`, `12:3`, and `12:15` specialise against the JVM static type and reject
 * incompatible mappers via `stypeToRType(OV)` (`transformers.scala:40-46`,
 * `methods.scala:862-866, 1004-1007`, `SMethod.scala:177-199`).
 */

import { NOTYPE_JVM, SANY_JVM, type Expr, type SType } from '../mir/types'
import { exprTpe, recordedValUseSource } from '../mir/expr-tpe'
import { isJvmNumeric, isOwnSAny, numericTypeIndex } from '../mir/jvm-types'
import { hasSAny, hasTypeVar } from '../mir/stype-helpers'
import { methodSignature, specializeMethodRange, type MethodSignature } from '../mir/method-signatures'

export const MAP_SIGNATURE: MethodSignature = methodSignature(12, 3)!
export const FLAT_MAP_SIGNATURE: MethodSignature = methodSignature(12, 15)!

const staticMemoBeforeV3 = new WeakMap<Expr, SType>()
const staticMemoFromV3 = new WeakMap<Expr, SType>()

/** Look up `(typeId, methodId)` in `METHOD_SIGNATURES`. */
export function evalMethodSignature(typeId: number, methodId: number): MethodSignature | undefined {
  return methodSignature(typeId, methodId)
}

interface StaticTypeFrame {
  expr: Expr
  base: SType | undefined
  expanded: boolean
}

type StaticTypePlan =
  | { kind: 'resolved'; tpe: SType }
  | { kind: 'children'; children: readonly Expr[] }

/**
 * Iteratively resolve `e`'s JVM static type for eval-time method specialisation,
 * mirroring `MethodCall.tpe` (`values.scala:1355-1358`),
 * `MethodCallSerializer.scala:84-96`, and parse-order `ValDefTypeStore`
 * resolution (`ValDefTypeStore.scala:9-12`, `ValUseSerializer.scala:19`).
 *
 * Uses an explicit post-order work stack and memoizes per `(Expr, tv >= 3)` in
 * a `WeakMap` (matching `exprTpe`) so both shared `ValUse` / `Tuple` DAGs and
 * arbitrarily long flat `BlockValue` alias or `Append` chains stay linear in
 * time and O(1) in JS call-stack depth (a `DeserializeContext` script has no
 * 4,096-byte cap, `Interpreter.scala:99-107`, so flat alias chains are not
 * bounded by `MaxTreeDepth`).
 * For `ValUse` nodes parsed from wire bytes, follows the parse-order binding
 * recorded by `recordValUseFromStore` (`ValDef` rhs or `FuncValue` arg type),
 * matching JVM flat parse-order scoping rather than runtime lexical `Env`.
 * Covers every recursive `Expr` form in `exprTpe` (`BinOp` Arith/Bit,
 * `Negation`, `BitInversion`, `ValDef`, `ValUse`, `MethodCall`/`PropertyCall`,
 * `OptionGet*`, `ByIndex`, `Filter`/`Slice`/`Append`, `Map`, `Fold`, `Apply`,
 * `SelectField`, `Tuple`, `If`, `BlockValue`, `FuncValue`). When a receiver or
 * argument still carries ergots' own `SAny` placeholder (such as an unrecorded
 * API-built `ValUse` or a non-JVM method pair) and specialisation leaves a type
 * variable unbound, returns a fresh own `SAny` so callers fall back instead of
 * treating an unknown operand as a JVM type conflict (`SMethod.scala:177-199`).
 */
export function evalStaticExprType(e: Expr, tv: number): SType {
  const memo = tv >= 3 ? staticMemoFromV3 : staticMemoBeforeV3
  const hit = memo.get(e)
  if (hit !== undefined) return hit

  const stack: StaticTypeFrame[] = [{ expr: e, base: undefined, expanded: false }]
  const active = new Set<Expr>()

  while (stack.length > 0) {
    const frame = stack.pop()!
    const node = frame.expr

    if (frame.expanded) {
      active.delete(node)
      if (memo.has(node)) continue
      const resolved = resolveExpandedExprType(node, frame.base!, tv, memo)
      memo.set(node, resolved)
      continue
    }

    if (memo.has(node) || active.has(node)) continue
    const base = exprTpe(node, tv)
    if (!hasSAny(base) && !hasTypeVar(base)) {
      memo.set(node, base)
      continue
    }

    const plan = planStaticExprChildren(node, base, tv)
    if (plan.kind === 'resolved') {
      memo.set(node, plan.tpe)
      continue
    }

    active.add(node)
    stack.push({ expr: node, base, expanded: true })
    const children = plan.children
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!
      if (!memo.has(child) && !active.has(child)) {
        stack.push({ expr: child, base: undefined, expanded: false })
      }
    }
  }

  return memo.get(e)!
}

function planStaticExprChildren(e: Expr, base: SType, tv: number): StaticTypePlan {
  switch (e.tag) {
    case 'ValDef':
      return { kind: 'children', children: [e.rhs] }
    case 'ValUse': {
      const src = recordedValUseSource(e)
      if (src === undefined) return { kind: 'resolved', tpe: base }
      if (src.kind === 'type') return { kind: 'resolved', tpe: src.tpe }
      return { kind: 'children', children: [src.expr] }
    }
    case 'MethodCall':
    case 'PropertyCall': {
      const sig = evalMethodSignature(e.typeId, e.methodId)
      if (sig === undefined) return { kind: 'resolved', tpe: base }
      if (e.tag === 'PropertyCall' && (sig.explicitTypeArgs?.length ?? 0) > 0) {
        return { kind: 'resolved', tpe: base }
      }
      return {
        kind: 'children',
        children: e.tag === 'MethodCall' ? [e.obj, ...e.args] : [e.obj],
      }
    }
    case 'BinOp': {
      if (e.op.kind === 'Bit') return { kind: 'children', children: [e.left] }
      if (e.op.kind === 'Arith') {
        return { kind: 'children', children: tv >= 3 ? [e.left] : [e.left, e.right] }
      }
      return { kind: 'resolved', tpe: base }
    }
    case 'Negation':
    case 'BitInversion':
    case 'OptionGet':
    case 'OptionGetOrElse':
    case 'ByIndex':
    case 'Filter':
    case 'Slice':
    case 'Append':
    case 'SelectField':
      return { kind: 'children', children: [e.input] }
    case 'Map':
      return { kind: 'children', children: [e.mapper] }
    case 'Fold':
      return { kind: 'children', children: [e.zero] }
    case 'Apply':
      return { kind: 'children', children: [e.func] }
    case 'Tuple':
      return { kind: 'children', children: e.items }
    case 'If':
      return { kind: 'children', children: [e.trueBranch] }
    case 'BlockValue':
      return { kind: 'children', children: [e.result] }
    case 'FuncValue':
      return { kind: 'children', children: [e.body] }
    default:
      return { kind: 'resolved', tpe: base }
  }
}

function resolveExpandedExprType(e: Expr, base: SType, tv: number, memo: WeakMap<Expr, SType>): SType {
  const childTpe = (c: Expr): SType => memo.get(c) ?? exprTpe(c, tv)
  switch (e.tag) {
    case 'ValDef':
      return childTpe(e.rhs)
    case 'ValUse': {
      const src = recordedValUseSource(e)
      if (src === undefined) return base
      return src.kind === 'type' ? src.tpe : childTpe(src.expr)
    }
    case 'MethodCall':
    case 'PropertyCall': {
      const sig = evalMethodSignature(e.typeId, e.methodId)
      if (sig === undefined) return base
      const rec = childTpe(e.obj)
      const argTpes = e.tag === 'MethodCall' ? e.args.map(childTpe) : []
      const range = specializeMethodRange(sig, rec, argTpes, e.explicitTypeArgs)
      if ((hasSAny(rec) || argTpes.some(hasSAny)) && hasTypeVar(range)) {
        return { tag: 'SAny' }
      }
      return range
    }
    case 'BinOp': {
      if (e.op.kind === 'Bit') {
        // JVM BitOp.tpe = left.tpe (`trees.scala:915`), no pre-v3 upcast.
        return childTpe(e.left)
      }
      if (e.op.kind === 'Arith') {
        // Mirror `arithTpe` (`mir/expr-tpe.ts:239-250`, `trees.scala:704-708`,
        // `SigmaBuilder.scala:750-765`): left type at v>=3, widened numeric below v3.
        const lt = childTpe(e.left)
        if (tv >= 3) return lt
        const rt = childTpe(e.right)
        if (isOwnSAny(lt) || !isJvmNumeric(lt)) return lt
        if (isOwnSAny(rt)) return rt
        if (isJvmNumeric(rt) && lt.tag !== rt.tag) {
          return numericTypeIndex(rt) > numericTypeIndex(lt) ? rt : lt
        }
        return lt
      }
      return base
    }
    case 'Negation':
    case 'BitInversion':
      // JVM Negation.tpe (`trees.scala:884`) and BitInversion.tpe (`trees.scala:902`).
      return childTpe(e.input)
    case 'OptionGet':
    case 'OptionGetOrElse': {
      const inner = childTpe(e.input)
      return inner.tag === 'SOption' ? inner.elem : base
    }
    case 'ByIndex': {
      const inner = childTpe(e.input)
      if (inner.tag === 'SColl') return inner.elem
      if (inner.tag === 'STuple') return SANY_JVM
      return base
    }
    case 'Filter':
    case 'Slice':
    case 'Append':
      return childTpe(e.input)
    case 'Map': {
      const fn = childTpe(e.mapper)
      return fn.tag === 'SFunc' ? { tag: 'SColl', elem: fn.result } : base
    }
    case 'Fold':
      return childTpe(e.zero)
    case 'Apply': {
      // Apply.tpe (values.scala:1247-1251): SFunc -> result, SColl -> elem, else NoType.
      // STuple is not SCollectionType (SType.scala:838) and types as NOTYPE_JVM.
      const fn = childTpe(e.func)
      if (fn.tag === 'SFunc') return fn.result
      if (fn.tag === 'SColl') return fn.elem
      if (isOwnSAny(fn)) return fn
      return NOTYPE_JVM
    }
    case 'SelectField': {
      const inner = childTpe(e.input)
      if (inner.tag === 'STuple') {
        const item = inner.items[e.fieldIndex - 1]
        if (item !== undefined) return item
      }
      return base
    }
    case 'Tuple':
      return { tag: 'STuple', items: e.items.map(childTpe) }
    case 'If':
      return childTpe(e.trueBranch)
    case 'BlockValue':
      return childTpe(e.result)
    case 'FuncValue':
      return {
        tag: 'SFunc',
        args: e.args.map((a) => a.tpe),
        result: childTpe(e.body),
        tpeParams: [],
      }
    default:
      return base
  }
}

/**
 * True iff `mapperTpe` carries no ergots-own `SAny` placeholder in its
 * parameter position(s) (or at top level for non-`SFunc`), so `IV` unification
 * in `Coll.map` / `Coll.flatMap` runs only against known parameter types.
 */
export function canSpecializeMapper(mapperTpe: SType): boolean {
  if (mapperTpe.tag === 'SFunc') {
    return !mapperTpe.args.some(hasSAny)
  }
  return !hasSAny(mapperTpe)
}
