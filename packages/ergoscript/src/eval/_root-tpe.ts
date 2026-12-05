/**
 * Full JVM `methods.scala` static return-type recovery for `reduceWith`'s
 * `toValidScriptType` (`Interpreter.scala:148-156, 598-602`).
 *
 * `exprTpe` falls back to ergots' own unresolved `SAny` for methods absent from
 * `METHOD_SIGNATURES`. After `DeserializeRegister` substitutes an untyped
 * default, `toValidScriptTypeJITC` must know the substituted root's exact JVM
 * type (`SBoolean` -> wrap in `BoolToSigmaProp`, `SSigmaProp` -> pass through,
 * anything else -> reject before evaluation) so `If(false, DR(..., default), ...)`
 * cannot accept both `Boolean` and `SigmaProp` results where the JVM accepts
 * only one (`trees.scala:32-51, 1351`).
 */

import type { Expr, MethodCall, PropertyCall, SType, STypeVar } from '../mir/types'
import { exprTpe, recordedArithUpcast } from '../mir/expr-tpe'
import { ExprTpeError } from '../mir/expr-tpe-error'
import { isOwnSAny } from '../mir/jvm-types'
import { methodSignature, type MethodSignature } from '../mir/method-signatures'
import { hasTypeVar } from '../mir/stype-helpers'
import { applySubst, unifyTypeLists, type STypeSubst } from '../mir/type-unify'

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
const SCOLL_BOX: SType = { tag: 'SColl', elem: SBOX }
const SCOLL_HEADER: SType = { tag: 'SColl', elem: SHEADER }
const SCOLL_TOKENS: SType = { tag: 'SColl', elem: { tag: 'STuple', items: [SCOLL_BYTE, SLONG] } }
const SCOLL_BYTE_PAIRS: SType = { tag: 'SColl', elem: { tag: 'STuple', items: [SCOLL_BYTE, SCOLL_BYTE] } }
const SCOLL_BYTES: SType = { tag: 'SColl', elem: SCOLL_BYTE }
const SOPTION_AVL: SType = { tag: 'SOption', elem: SAVL }
const SOPTION_BYTES: SType = { tag: 'SOption', elem: SCOLL_BYTE }

const IV_VAR: STypeVar = { name: 'IV' }
const OV_VAR: STypeVar = { name: 'OV' }
const T_VAR: STypeVar = { name: 'T' }
const IV_TPE: SType = { tag: 'STypeVar', name: 'IV' }
const OV_TPE: SType = { tag: 'STypeVar', name: 'OV' }
const T_TPE: SType = { tag: 'STypeVar', name: 'T' }
const SCOLL_IV: SType = { tag: 'SColl', elem: IV_TPE }
const SCOLL_OV: SType = { tag: 'SColl', elem: OV_TPE }
const SOPTION_T: SType = { tag: 'SOption', elem: T_TPE }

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

function boxRegisterSignatures(): Array<[string, MethodSignature]> {
  // SBox.getRegV5 (99:7) and SBox.R0..R9 (99:9..18): all return SOption(STypeVar("T"))
  // in sigma-state 6.0.7 (methods.scala:1334-1370).
  const out: Array<[string, MethodSignature]> = [
    ['99:7', { tDom: [SBOX, SINT], tRange: SOPTION_T, tpeParams: [T_VAR] }],
  ]
  for (let id = 9; id <= 18; id++) {
    out.push([`99:${id}`, { tDom: [SBOX], tRange: SOPTION_T, tpeParams: [T_VAR] }])
  }
  return out
}

const EXTRA_JVM_SIGNATURES: ReadonlyMap<string, MethodSignature> = new Map<string, MethodSignature>([
  ...numericCastSignatures(),
  ...boxRegisterSignatures(),
  // SGroupElement (methods.scala:647-674)
  ['7:3', { tDom: [SGE, SBIGINT], tRange: SGE }],
  ['7:4', { tDom: [SGE, SGE], tRange: SGE }],
  ['7:5', { tDom: [SGE], tRange: SGE }],
  // SSigmaProp (methods.scala:703-707)
  ['8:1', { tDom: [{ tag: 'SSigmaProp' }], tRange: SCOLL_BYTE }],
  ['8:2', { tDom: [{ tag: 'SSigmaProp' }], tRange: SBOOL }],
  // SCollection (methods.scala:821-1075)
  ['12:1', { tDom: [SCOLL_IV], tRange: SINT, tpeParams: [IV_VAR] }],
  ['12:2', { tDom: [SCOLL_IV, SINT, IV_TPE], tRange: IV_TPE, tpeParams: [IV_VAR] }],
  ['12:3', { tDom: [SCOLL_IV, { tag: 'SFunc', args: [IV_TPE], result: OV_TPE, tpeParams: [] }], tRange: SCOLL_OV, tpeParams: [IV_VAR, OV_VAR] }],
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
  ['12:26', { tDom: [SCOLL_IV, IV_TPE, SINT], tRange: SINT, tpeParams: [IV_VAR] }],
  // SOption (methods.scala:750-770)
  ['36:2', { tDom: [SOPTION_T], tRange: SBOOL, tpeParams: [T_VAR] }],
  ['36:4', { tDom: [SOPTION_T, T_TPE], tRange: T_TPE, tpeParams: [T_VAR] }],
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
  // SContext (methods.scala:1736-1753)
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
  // SHeader (methods.scala:1797-1816)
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

/** True iff `t` contains ergots' own unresolved `SAny` placeholder (residual 1) at any depth. */
function hasOwnSAny(t: SType): boolean {
  if (isOwnSAny(t)) return true
  switch (t.tag) {
    case 'SColl':
    case 'SOption':
      return hasOwnSAny(t.elem)
    case 'STuple':
      return t.items.some(hasOwnSAny)
    case 'SFunc':
      return t.args.some(hasOwnSAny) || hasOwnSAny(t.result)
    default:
      return false
  }
}

const EMPTY_VAL_SCOPE: ReadonlyMap<number, SType> = new Map()

/**
 * Parse-time JVM static types for `MethodCall`, `PropertyCall`, and `ValUse` nodes
 * whose `exprTpe` carried ergots' own `SAny` before `substituteDeserialize` ran.
 *
 * JVM `MethodCall.tpe` is a constructor `val` fixed from `SMethod.specializeFor` at
 * parse (`values.scala:1355`, `MethodCallSerializer.scala:96`, `SMethod.scala:193-199`)
 * and preserved unchanged across Kiama's `dup`; `ValUse.tpe` is likewise a constructor
 * field set from the `ValDef`'s parse-time type (`ValDefSerializer.scala:48`,
 * `ValUseSerializer.scala:19`). Recording these types before substitution and copying
 * call entries through `mapChildren` keeps `rootStaticType` from re-unifying over
 * substituted children.
 */
const preSubstTypes = new WeakMap<Expr, SType>()

/** Copy a call's recorded pre-substitution JVM type to its rebuilt copy (`mapChildren`). */
export function copyPreSubstType<C extends MethodCall | PropertyCall>(before: C, rebuilt: C): void {
  const t = preSubstTypes.get(before)
  if (t !== undefined) preSubstTypes.set(rebuilt, t)
}

/** Read `exprTpe` without throwing `ExprTpeError` during the pre-substitution walk (`values.scala:1355`). */
function safeExprTpe(exp: Expr, tv: number): SType | null {
  try {
    return exprTpe(exp, tv)
  } catch (err) {
    if (err instanceof ExprTpeError) return null
    throw err
  }
}

/**
 * Specialize a `MethodCall` or `PropertyCall` return type via JVM `SMethod.specializeFor`
 * (`SMethod.scala:193-199`, `MethodCallSerializer.scala:96`). If an operand still carries
 * ergots' own unresolved `SAny` and unification leaves a free `STypeVar`, return `base`
 * instead of leaking a type variable into `toValidScriptType`.
 */
function computeCallStaticType(
  exp: MethodCall | PropertyCall,
  valScope: ReadonlyMap<number, SType>,
  base: SType,
  resolveChild: (child: Expr, scope: ReadonlyMap<number, SType>) => SType,
): SType {
  const sig = EXTRA_JVM_SIGNATURES.get(`${exp.typeId}:${exp.methodId}`)
    ?? methodSignature(exp.typeId, exp.methodId)
  if (sig === undefined) return base
  const explicitSubst: STypeSubst = new Map(Object.entries(exp.explicitTypeArgs))
  const tDom = sig.tDom.map((t) => applySubst(t, explicitSubst))
  const tRange = applySubst(sig.tRange, explicitSubst)
  const rec = resolveChild(exp.obj, valScope)
  const argTpes = exp.tag === 'MethodCall'
    ? exp.args.map((a) => resolveChild(a, valScope))
    : []
  const unified = unifyTypeLists(tDom, [rec, ...argTpes])
  const resolved = unified === null ? tRange : applySubst(tRange, unified)
  if ((hasOwnSAny(rec) || argTpes.some(hasOwnSAny)) && hasTypeVar(resolved)) {
    return base
  }
  return resolved
}

/** Resolve a child's pre-substitution JVM type without surfacing `ExprTpeError` on dead subtrees. */
function safeResolveForRecord(exp: Expr, tv: number, valScope: ReadonlyMap<number, SType>): SType {
  try {
    return rootStaticType(exp, tv, valScope)
  } catch (err) {
    if (err instanceof ExprTpeError) return { tag: 'SAny' }
    throw err
  }
}

/**
 * Walk `root` before `substituteDeserialize` and record the parse-time JVM static type
 * of every `MethodCall`, `PropertyCall`, and `ValUse` whose `exprTpe` contains ergots'
 * own `SAny`. Swallows `ExprTpeError` so malformed dead subtrees still surface only at
 * the JVM's own rebuild or evaluation site.
 */
export function recordPreSubstTypes(
  root: Expr,
  tv: number,
  valScope: ReadonlyMap<number, SType> = EMPTY_VAL_SCOPE,
): void {
  const visit = (exp: Expr, scope: ReadonlyMap<number, SType>): void => {
    switch (exp.tag) {
      case 'Const':
      case 'ConstPlaceholder':
      case 'Context':
      case 'Global':
      case 'GlobalVars':
      case 'LastBlockUtxoRootHash':
      case 'GetVar':
      case 'TaggedVariable':
      case 'DeserializeContext':
        return
      case 'ValUse': {
        if (hasOwnSAny(exp.tpe)) {
          const bound = scope.get(exp.valId)
          if (bound !== undefined) preSubstTypes.set(exp, bound)
        }
        return
      }
      case 'And':
      case 'Or':
      case 'LogicalNot':
      case 'Negation':
      case 'BitInversion':
      case 'OptionGet':
      case 'OptionIsDefined':
      case 'ExtractAmount':
      case 'ExtractBytes':
      case 'ExtractBytesWithNoRef':
      case 'ExtractScriptBytes':
      case 'ExtractCreationInfo':
      case 'ExtractId':
      case 'ExtractRegisterAs':
      case 'SizeOf':
      case 'BoolToSigmaProp':
      case 'CreateProveDlog':
      case 'SigmaPropBytes':
      case 'SigmaPropIsProven':
      case 'DecodePoint':
      case 'CalcBlake2b256':
      case 'CalcSha256':
      case 'LongToByteArray':
      case 'ByteArrayToLong':
      case 'ByteArrayToBigInt':
      case 'XorOf':
      case 'SelectField':
      case 'Upcast':
      case 'Downcast':
      case 'ZkProofBlock':
      case 'ModQ':
        visit(exp.input, scope)
        return
      case 'BinOp':
      case 'Xor':
      case 'MultiplyGroup':
      case 'Exponentiate':
      case 'ModQArith':
        visit(exp.left, scope)
        visit(exp.right, scope)
        return
      case 'Append':
        visit(exp.input, scope)
        visit(exp.col2, scope)
        return
      case 'Atleast':
        visit(exp.bound, scope)
        visit(exp.input, scope)
        return
      case 'OptionGetOrElse':
        visit(exp.input, scope)
        visit(exp.default, scope)
        return
      case 'Map':
        visit(exp.input, scope)
        visit(exp.mapper, scope)
        return
      case 'Filter':
      case 'Exists':
      case 'ForAll':
        visit(exp.input, scope)
        visit(exp.condition, scope)
        return
      case 'If':
        visit(exp.condition, scope)
        visit(exp.trueBranch, scope)
        visit(exp.falseBranch, scope)
        return
      case 'Slice':
        visit(exp.input, scope)
        visit(exp.from, scope)
        visit(exp.until, scope)
        return
      case 'Fold':
        visit(exp.input, scope)
        visit(exp.zero, scope)
        visit(exp.foldOp, scope)
        return
      case 'TreeLookup':
        visit(exp.tree, scope)
        visit(exp.key, scope)
        visit(exp.proof, scope)
        return
      case 'SubstConstants':
        visit(exp.scriptBytes, scope)
        visit(exp.positions, scope)
        visit(exp.newValues, scope)
        return
      case 'CreateProveDhTuple':
        visit(exp.g, scope)
        visit(exp.h, scope)
        visit(exp.u, scope)
        visit(exp.v, scope)
        return
      case 'CreateAvlTree':
        visit(exp.flags, scope)
        visit(exp.digest, scope)
        visit(exp.keyLength, scope)
        visit(exp.valueLength, scope)
        return
      case 'Collection':
        if (exp.kind === 'BoolConstants') return
        for (const item of exp.items) visit(item, scope)
        return
      case 'Tuple':
      case 'SigmaAnd':
      case 'SigmaOr':
        for (const item of exp.items) visit(item, scope)
        return
      case 'FuncValue': {
        let next = scope
        if (exp.args.length > 0) {
          const m = new Map(scope)
          for (const arg of exp.args) m.set(arg.id, arg.tpe)
          next = m
        }
        visit(exp.body, next)
        return
      }
      case 'Apply':
        visit(exp.func, scope)
        for (const arg of exp.args) visit(arg, scope)
        return
      case 'MethodCall': {
        visit(exp.obj, scope)
        for (const arg of exp.args) visit(arg, scope)
        const base = safeExprTpe(exp, tv)
        if (base !== null && hasOwnSAny(base)) {
          const resolved = computeCallStaticType(exp, scope, base, (c, s) => safeResolveForRecord(c, tv, s))
          preSubstTypes.set(exp, resolved)
        }
        return
      }
      case 'PropertyCall': {
        visit(exp.obj, scope)
        const base = safeExprTpe(exp, tv)
        if (base !== null && hasOwnSAny(base)) {
          const resolved = computeCallStaticType(exp, scope, base, (c, s) => safeResolveForRecord(c, tv, s))
          preSubstTypes.set(exp, resolved)
        }
        return
      }
      case 'BlockValue': {
        let next = scope
        if (exp.items.length > 0) {
          const m = new Map(scope)
          for (const item of exp.items) {
            if (item.tag === 'ValDef') {
              visit(item.rhs, m)
              m.set(item.id, safeResolveForRecord(item.rhs, tv, m))
            } else {
              visit(item, m)
            }
          }
          next = m
        }
        visit(exp.result, next)
        return
      }
      case 'ValDef':
        visit(exp.rhs, scope)
        return
      case 'ByIndex':
        visit(exp.input, scope)
        visit(exp.index, scope)
        if (exp.default !== null) visit(exp.default, scope)
        return
      case 'DeserializeRegister':
        if (exp.default !== null) visit(exp.default, scope)
        return
      default: {
        const _exhaustive: never = exp
        return _exhaustive
      }
    }
  }
  visit(root, valScope)
}

/**
 * Resolve `exp`'s JVM static type for `toValidScriptType`, returning parse-time
 * recorded types for `MethodCall`, `PropertyCall`, and `ValUse` nodes and
 * consulting `EXTRA_JVM_SIGNATURES` + `METHOD_SIGNATURES` for newly decoded
 * scripts whose `exprTpe` carries ergots' own `SAny`.
 * Preserves unbound `STypeVar`s (as `SMethod.specializeFor` does) instead of
 * collapsing them to own `SAny`.
 */
export function rootStaticType(
  exp: Expr,
  tv: number,
  valScope: ReadonlyMap<number, SType> = EMPTY_VAL_SCOPE,
): SType {
  const base = exprTpe(exp, tv)
  if (!hasOwnSAny(base)) return base
  switch (exp.tag) {
    case 'ValUse': {
      const pre = preSubstTypes.get(exp)
      if (pre !== undefined) return pre
      const bound = valScope.get(exp.valId)
      return bound !== undefined ? bound : base
    }
    case 'MethodCall':
    case 'PropertyCall': {
      const pre = preSubstTypes.get(exp)
      if (pre !== undefined) return pre
      return computeCallStaticType(exp, valScope, base, (c, s) => rootStaticType(c, tv, s))
    }
    case 'BinOp': {
      if (exp.op.kind === 'Arith') {
        if (tv < 3) {
          const rec = recordedArithUpcast(exp)
          if (rec?.side === 'left') return rec.target
        }
        return rootStaticType(exp.left, tv, valScope)
      }
      return base
    }
    case 'If':
      return rootStaticType(exp.trueBranch, tv, valScope)
    case 'BlockValue': {
      let scope = valScope
      if (exp.items.length > 0) {
        const next = new Map(valScope)
        for (const item of exp.items) {
          if (item.tag === 'ValDef') {
            next.set(item.id, rootStaticType(item.rhs, tv, next))
          }
        }
        scope = next
      }
      return rootStaticType(exp.result, tv, scope)
    }
    case 'Apply': {
      const fn = rootStaticType(exp.func, tv, valScope)
      return fn.tag === 'SFunc' ? fn.result : base
    }
    case 'FuncValue': {
      let scope = valScope
      if (exp.args.length > 0) {
        const next = new Map(valScope)
        for (const arg of exp.args) next.set(arg.id, arg.tpe)
        scope = next
      }
      return {
        tag: 'SFunc',
        args: exp.args.map((a) => a.tpe),
        result: rootStaticType(exp.body, tv, scope),
        tpeParams: [],
      }
    }
    case 'OptionGet':
    case 'OptionGetOrElse': {
      const inner = rootStaticType(exp.input, tv, valScope)
      return inner.tag === 'SOption' ? inner.elem : base
    }
    case 'ByIndex': {
      const inner = rootStaticType(exp.input, tv, valScope)
      return inner.tag === 'SColl' ? inner.elem : base
    }
    case 'SelectField': {
      const inner = rootStaticType(exp.input, tv, valScope)
      if (inner.tag === 'STuple') {
        const item = inner.items[exp.fieldIndex - 1]
        if (item !== undefined) return item
      }
      return base
    }
    case 'Tuple':
      return { tag: 'STuple', items: exp.items.map((it) => rootStaticType(it, tv, valScope)) }
    case 'Filter':
    case 'Slice':
    case 'Append':
      return rootStaticType(exp.input, tv, valScope)
    case 'Map': {
      const fn = rootStaticType(exp.mapper, tv, valScope)
      return fn.tag === 'SFunc' ? { tag: 'SColl', elem: fn.result } : base
    }
    case 'Fold':
      return rootStaticType(exp.zero, tv, valScope)
    default:
      return base
  }
}
