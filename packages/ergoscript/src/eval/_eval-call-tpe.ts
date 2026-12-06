/**
 * Eval-only static type recovery for `MapCollection`, `Coll.map` (`12:3`), and
 * `Coll.flatMap` (`12:15`).
 *
 * Supplies JVM method signatures absent from `METHOD_SIGNATURES` (closed-range
 * accessors across `SGroupElement`, `SSigmaProp`, `SCollection`, `SOption`,
 * `SBox`, `SAvlTree`, `SContext`, `SHeader`, `SPreHeader`, `SGlobal`, numeric
 * conversions, plus polymorphic `SCollection`/`SOption` methods) so `Map`,
 * `12:3`, and `12:15` specialise against the JVM static type and reject
 * incompatible mappers via `stypeToRType(OV)` (`transformers.scala:40-46`,
 * `methods.scala:862-866, 1004-1007`, `SMethod.scala:177-199`).
 */

import { NOTYPE_JVM, SANY_JVM, type Expr, type SType, type STypeVar } from '../mir/types'
import { exprTpe, recordedValUseSource } from '../mir/expr-tpe'
import { isJvmNumeric, isOwnSAny, numericTypeIndex } from '../mir/jvm-types'
import { hasSAny, hasTypeVar } from '../mir/stype-helpers'
import { methodSignature, specializeMethodRange, type MethodSignature } from '../mir/method-signatures'

const SBOOL: SType = { tag: 'SBoolean' }
const SBYTE: SType = { tag: 'SByte' }
const SSHORT: SType = { tag: 'SShort' }
const SINT: SType = { tag: 'SInt' }
const SLONG: SType = { tag: 'SLong' }
const SBIGINT: SType = { tag: 'SBigInt' }
const SGE: SType = { tag: 'SGroupElement' }
const SBOX: SType = { tag: 'SBox' }
const SAVL: SType = { tag: 'SAvlTree' }
const SHEADER: SType = { tag: 'SHeader' }
const SPREHEADER: SType = { tag: 'SPreHeader' }
const SCONTEXT: SType = { tag: 'SContext' }
const SGLOBAL: SType = { tag: 'SGlobal' }
const SCOLL_BYTE: SType = { tag: 'SColl', elem: SBYTE }
const SCOLL_INT: SType = { tag: 'SColl', elem: SINT }
const SCOLL_BOX: SType = { tag: 'SColl', elem: SBOX }
const SCOLL_HEADER: SType = { tag: 'SColl', elem: SHEADER }
const SCOLL_TOKENS: SType = {
  tag: 'SColl',
  elem: { tag: 'STuple', items: [SCOLL_BYTE, SLONG] },
}
const SCOLL_BYTE_PAIRS: SType = {
  tag: 'SColl',
  elem: { tag: 'STuple', items: [SCOLL_BYTE, SCOLL_BYTE] },
}
const SCOLL_BYTES: SType = { tag: 'SColl', elem: SCOLL_BYTE }
const SOPTION_AVL: SType = { tag: 'SOption', elem: SAVL }
const SOPTION_BYTES: SType = { tag: 'SOption', elem: SCOLL_BYTE }
const IV_VAR: STypeVar = { name: 'IV' }
const OV_VAR: STypeVar = { name: 'OV' }
const T_VAR: STypeVar = { name: 'T' }
const R_VAR: STypeVar = { name: 'R' }
const IV_TPE: SType = { tag: 'STypeVar', name: 'IV' }
const OV_TPE: SType = { tag: 'STypeVar', name: 'OV' }
const T_TPE: SType = { tag: 'STypeVar', name: 'T' }
const R_TPE: SType = { tag: 'STypeVar', name: 'R' }
const SCOLL_IV: SType = { tag: 'SColl', elem: IV_TPE }
const SCOLL_OV: SType = { tag: 'SColl', elem: OV_TPE }
const SOPTION_T: SType = { tag: 'SOption', elem: T_TPE }
const SOPTION_R: SType = { tag: 'SOption', elem: R_TPE }

function numericCastSignatures(): Array<[string, MethodSignature]> {
  const numericTypes: Array<[number, SType]> = [
    [2, SBYTE], [3, SSHORT], [4, SINT], [5, SLONG], [6, SBIGINT],
    [9, { tag: 'SUnsignedBigInt' }],
  ]
  const out: Array<[string, MethodSignature]> = []
  for (const [typeId, recv] of numericTypes) {
    out.push([`${typeId}:1`, { tDom: [recv], tRange: SBYTE }])
    out.push([`${typeId}:2`, { tDom: [recv], tRange: SSHORT }])
    out.push([`${typeId}:3`, { tDom: [recv], tRange: SINT }])
    out.push([`${typeId}:4`, { tDom: [recv], tRange: SLONG }])
    out.push([`${typeId}:5`, { tDom: [recv], tRange: SBIGINT }])
  }
  return out
}

export const MAP_SIGNATURE: MethodSignature = {
  tDom: [
    SCOLL_IV,
    { tag: 'SFunc', args: [IV_TPE], result: OV_TPE, tpeParams: [] },
  ],
  tRange: SCOLL_OV,
  tpeParams: [IV_VAR, OV_VAR],
}

export const FLAT_MAP_SIGNATURE: MethodSignature = {
  tDom: [
    SCOLL_IV,
    { tag: 'SFunc', args: [IV_TPE], result: SCOLL_OV, tpeParams: [] },
  ],
  tRange: SCOLL_OV,
  tpeParams: [IV_VAR, OV_VAR],
}

function boxRegisterSignatures(): Array<[string, MethodSignature]> {
  // SBox.getRegV5 (99:7) and SBox.R0..R9 (99:9..18): all return SOption(STypeVar("T"))
  // with no explicit type arguments in sigma-state 6.0.7 (methods.scala:1270-1286, 1329-1330).
  const out: Array<[string, MethodSignature]> = [
    ['99:7', { tDom: [SBOX, SINT], tRange: SOPTION_T, tpeParams: [T_VAR] }],
  ]
  for (let id = 9; id <= 18; id++) {
    out.push([`99:${id}`, { tDom: [SBOX], tRange: SOPTION_T, tpeParams: [T_VAR] }])
  }
  return out
}

const EVAL_ONLY_SIGNATURES: ReadonlyMap<string, MethodSignature> = new Map<string, MethodSignature>([
  ...numericCastSignatures(),
  ...boxRegisterSignatures(),
  // SGroupElement (methods.scala:647-674)
  ['7:3', { tDom: [SGE, SBIGINT], tRange: SGE }],
  ['7:4', { tDom: [SGE, SGE], tRange: SGE }],
  ['7:5', { tDom: [SGE], tRange: SGE }],
  // SSigmaProp (methods.scala:703-707)
  ['8:1', { tDom: [{ tag: 'SSigmaProp' }], tRange: SCOLL_BYTE }],
  ['8:2', { tDom: [{ tag: 'SSigmaProp' }], tRange: SBOOL }],
  // SCollection (methods.scala:821-1106)
  ['12:1', { tDom: [SCOLL_IV], tRange: SINT, tpeParams: [IV_VAR] }],
  ['12:2', { tDom: [SCOLL_IV, SINT, IV_TPE], tRange: IV_TPE, tpeParams: [IV_VAR] }],
  ['12:3', MAP_SIGNATURE],
  ['12:4', { tDom: [SCOLL_IV, { tag: 'SFunc', args: [IV_TPE], result: SBOOL, tpeParams: [] }], tRange: SBOOL, tpeParams: [IV_VAR] }],
  ['12:5', {
    tDom: [SCOLL_IV, OV_TPE, { tag: 'SFunc', args: [OV_TPE, IV_TPE], result: OV_TPE, tpeParams: [] }],
    tRange: OV_TPE,
    tpeParams: [IV_VAR, OV_VAR],
  }],
  ['12:6', { tDom: [SCOLL_IV, { tag: 'SFunc', args: [IV_TPE], result: SBOOL, tpeParams: [] }], tRange: SBOOL, tpeParams: [IV_VAR] }],
  ['12:7', { tDom: [SCOLL_IV, SINT, SINT], tRange: SCOLL_IV, tpeParams: [IV_VAR] }],
  ['12:8', { tDom: [SCOLL_IV, { tag: 'SFunc', args: [IV_TPE], result: SBOOL, tpeParams: [] }], tRange: SCOLL_IV, tpeParams: [IV_VAR] }],
  ['12:9', { tDom: [SCOLL_IV, SCOLL_IV], tRange: SCOLL_IV, tpeParams: [IV_VAR] }],
  ['12:10', { tDom: [SCOLL_IV, SINT], tRange: IV_TPE, tpeParams: [IV_VAR] }],
  ['12:15', FLAT_MAP_SIGNATURE],
  ['12:20', { tDom: [SCOLL_IV, SINT, IV_TPE], tRange: SCOLL_IV, tpeParams: [IV_VAR] }],
  ['12:21', { tDom: [SCOLL_IV, SCOLL_INT, SCOLL_IV], tRange: SCOLL_IV, tpeParams: [IV_VAR] }],
  ['12:26', { tDom: [SCOLL_IV, IV_TPE, SINT], tRange: SINT, tpeParams: [IV_VAR] }],
  ['12:29', { tDom: [SCOLL_IV, SCOLL_OV], tRange: { tag: 'SColl', elem: { tag: 'STuple', items: [IV_TPE, OV_TPE] } }, tpeParams: [IV_VAR, OV_VAR] }],
  // SOption (methods.scala:750-785)
  ['36:2', { tDom: [SOPTION_T], tRange: SBOOL, tpeParams: [T_VAR] }],
  ['36:3', { tDom: [SOPTION_T], tRange: T_TPE, tpeParams: [T_VAR] }],
  ['36:4', { tDom: [SOPTION_T, T_TPE], tRange: T_TPE, tpeParams: [T_VAR] }],
  ['36:7', { tDom: [SOPTION_T, { tag: 'SFunc', args: [T_TPE], result: R_TPE, tpeParams: [] }], tRange: SOPTION_R, tpeParams: [T_VAR, R_VAR] }],
  ['36:8', { tDom: [SOPTION_T, { tag: 'SFunc', args: [T_TPE], result: SBOOL, tpeParams: [] }], tRange: SOPTION_T, tpeParams: [T_VAR] }],
  // SBox (methods.scala:1297-1350)
  ['99:1', { tDom: [SBOX], tRange: SLONG }],
  ['99:2', { tDom: [SBOX], tRange: SCOLL_BYTE }],
  ['99:3', { tDom: [SBOX], tRange: SCOLL_BYTE }],
  ['99:4', { tDom: [SBOX], tRange: SCOLL_BYTE }],
  ['99:5', { tDom: [SBOX], tRange: SCOLL_BYTE }],
  ['99:6', { tDom: [SBOX], tRange: { tag: 'STuple', items: [SINT, SCOLL_BYTE] } }],
  ['99:8', { tDom: [SBOX], tRange: SCOLL_TOKENS }],
  // SAvlTree (methods.scala:1391-1660)
  ['100:1', { tDom: [SAVL], tRange: SCOLL_BYTE }],
  ['100:2', { tDom: [SAVL], tRange: SBYTE }],
  ['100:3', { tDom: [SAVL], tRange: SINT }],
  ['100:4', { tDom: [SAVL], tRange: { tag: 'SOption', elem: SINT } }],
  ['100:5', { tDom: [SAVL], tRange: SBOOL }],
  ['100:6', { tDom: [SAVL], tRange: SBOOL }],
  ['100:7', { tDom: [SAVL], tRange: SBOOL }],
  ['100:8', { tDom: [SAVL, SBYTE], tRange: SAVL }],
  ['100:9', { tDom: [SAVL, SCOLL_BYTE, SCOLL_BYTE], tRange: SBOOL }],
  ['100:10', { tDom: [SAVL, SCOLL_BYTE, SCOLL_BYTE], tRange: SOPTION_BYTES }],
  ['100:11', { tDom: [SAVL, SCOLL_BYTES, SCOLL_BYTE], tRange: { tag: 'SColl', elem: SOPTION_BYTES } }],
  ['100:12', { tDom: [SAVL, SCOLL_BYTE_PAIRS, SCOLL_BYTE], tRange: SOPTION_AVL }],
  ['100:13', { tDom: [SAVL, SCOLL_BYTE_PAIRS, SCOLL_BYTE], tRange: SOPTION_AVL }],
  ['100:14', { tDom: [SAVL, SCOLL_BYTES, SCOLL_BYTE], tRange: SOPTION_AVL }],
  ['100:15', { tDom: [SAVL, SCOLL_BYTE], tRange: SAVL }],
  // SContext (methods.scala:1736-1745)
  ['101:1', { tDom: [SCONTEXT], tRange: SCOLL_BOX }],
  ['101:2', { tDom: [SCONTEXT], tRange: SCOLL_HEADER }],
  ['101:3', { tDom: [SCONTEXT], tRange: SPREHEADER }],
  ['101:4', { tDom: [SCONTEXT], tRange: SCOLL_BOX }],
  ['101:5', { tDom: [SCONTEXT], tRange: SCOLL_BOX }],
  ['101:6', { tDom: [SCONTEXT], tRange: SINT }],
  ['101:7', { tDom: [SCONTEXT], tRange: SBOX }],
  ['101:8', { tDom: [SCONTEXT], tRange: SINT }],
  ['101:9', { tDom: [SCONTEXT], tRange: SAVL }],
  ['101:10', { tDom: [SCONTEXT], tRange: SCOLL_BYTE }],
  ['101:11', { tDom: [SCONTEXT, SBYTE], tRange: SOPTION_T, tpeParams: [T_VAR] }],
  // SHeader (methods.scala:1797-1812)
  ['104:1', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  ['104:2', { tDom: [SHEADER], tRange: SBYTE }],
  ['104:3', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  ['104:4', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  ['104:5', { tDom: [SHEADER], tRange: SAVL }],
  ['104:6', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  ['104:7', { tDom: [SHEADER], tRange: SLONG }],
  ['104:8', { tDom: [SHEADER], tRange: SLONG }],
  ['104:9', { tDom: [SHEADER], tRange: SINT }],
  ['104:10', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  ['104:11', { tDom: [SHEADER], tRange: SGE }],
  ['104:12', { tDom: [SHEADER], tRange: SGE }],
  ['104:13', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  ['104:14', { tDom: [SHEADER], tRange: SBIGINT }],
  ['104:15', { tDom: [SHEADER], tRange: SCOLL_BYTE }],
  // SPreHeader (methods.scala:1840-1846)
  ['105:1', { tDom: [SPREHEADER], tRange: SBYTE }],
  ['105:2', { tDom: [SPREHEADER], tRange: SCOLL_BYTE }],
  ['105:3', { tDom: [SPREHEADER], tRange: SLONG }],
  ['105:4', { tDom: [SPREHEADER], tRange: SLONG }],
  ['105:5', { tDom: [SPREHEADER], tRange: SINT }],
  ['105:6', { tDom: [SPREHEADER], tRange: SGE }],
  ['105:7', { tDom: [SPREHEADER], tRange: SCOLL_BYTE }],
  // SGlobal (methods.scala:1871-1882)
  ['106:1', { tDom: [SGLOBAL], tRange: SGE }],
  ['106:2', { tDom: [SGLOBAL, SCOLL_BYTE, SCOLL_BYTE], tRange: SCOLL_BYTE }],
])

const staticMemoBeforeV3 = new WeakMap<Expr, SType>()
const staticMemoFromV3 = new WeakMap<Expr, SType>()

/** Look up `(typeId, methodId)` across `EVAL_ONLY_SIGNATURES` and `METHOD_SIGNATURES`. */
export function evalMethodSignature(typeId: number, methodId: number): MethodSignature | undefined {
  return EVAL_ONLY_SIGNATURES.get(`${typeId}:${methodId}`) ?? methodSignature(typeId, methodId)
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
