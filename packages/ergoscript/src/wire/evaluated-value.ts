import type { ByteReader } from '@ergots/scorex'
import type { EvaluatedValueEntry, Expr, SType, SValue } from '../mir/types'
import { exprTpe } from '../mir/expr-tpe'
import { arrayClassOf, fromArray, storeIntoArray, tupleColl } from '../eval/_coll'
import { EvalError } from '../eval/eval-context'
import { GROUP_GENERATOR_BYTES } from '../eval/_group-generator'
import { parseExpr } from './parse'

type EvaluatedExpr = Extract<Expr, { tag: 'Const' | 'GlobalVars' | 'Tuple' | 'Collection' }>

function isEvaluatedExpr(expr: Expr): expr is EvaluatedExpr {
  return expr.tag === 'Const' || expr.tag === 'Tuple' || expr.tag === 'Collection' ||
    (expr.tag === 'GlobalVars' && expr.kind === 'GroupGenerator')
}

/** Read the complete node before the JVM's EvaluatedValue cast (ErgoBoxCandidate.scala:231). */
export function parseEvaluatedValue(
  r: ByteReader,
  treeVersion: number,
  valDefTypes: Map<number, SType>,
): EvaluatedValueEntry | undefined {
  const expr = parseExpr(r, [], [], valDefTypes, treeVersion)
  if (!isEvaluatedExpr(expr)) return undefined
  if (expr.tag === 'Const') return { tpe: expr.tpe, value: expr.value }
  let tpe: SType | undefined
  let value: SValue | undefined
  return {
    expr,
    get tpe() {
      return tpe ??= exprTpe(expr, treeVersion)
    },
    get value() {
      return value ??= evaluatedValue(expr)
    },
  }
}

/** The lazy value of the node (values.scala:818-822,879-885). */
function evaluatedValue(expr: EvaluatedExpr): SValue {
  switch (expr.tag) {
    case 'Const':
      return expr.value
    case 'GlobalVars':
      return { kind: 'GroupElement', value: new Uint8Array(GROUP_GENERATOR_BYTES) }
    case 'Tuple':
      return tupleColl(evaluatedItems(expr.items))
    case 'Collection': {
      if (expr.kind === 'BoolConstants') {
        return fromArray({ tag: 'SBoolean' }, expr.items.map(value => ({ kind: 'Boolean', value })), false)
      }
      const values = evaluatedItems(expr.items)
      const array = arrayClassOf(expr.elemTpe)
      return fromArray(expr.elemTpe, values.map(item => storeIntoArray(array, item)), false)
    }
  }
}

function evaluatedItems(items: Expr[]): SValue[] {
  // CollectionUtil.scala:188-193 asserts every item before mapping the values.
  if (!items.every(isEvaluatedExpr)) {
    throw new EvalError('an item is outside EvaluatedValue', 'evaluated-value-item-not-evaluated')
  }
  return items.map(evaluatedValue)
}
