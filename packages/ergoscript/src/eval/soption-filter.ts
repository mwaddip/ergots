/**
 * SOption.filter method handler (typeId=36, methodId=8).
 *
 * JVM `SOptionMethods.FilterMethod` (`sigma/ast/methods.scala:784-791`):
 *   `Option[T].filter(p: T => Boolean): Option[T]`
 *   Cost: `FixedCost(JitCost(20))` (Pattern A, charged FIRST before checks).
 *   `None` → `None` (predicate NOT invoked);
 *   `Some(t)` → invoke `p(t)` (with ADD_TO_ENV_COST = 5 + arg/body Value.checkType):
 *     if true → `Some(t)` (receiver returned as-is), else `None`.
 */

import type { SValue } from '../mir/types'
import { EvalError } from './eval-context'
import type { EvalContext } from './eval-context'
import type { Env } from './env'
import { evalExpr } from './eval'
import { extractFuncValue } from './_coll-helpers'
import { assertArgTypeResolved } from './_lambda'
import { assertCheckedNode, assertCheckedValue } from './_check-type'

export function evalSOptionFilter(
  obj: SValue,
  args: SValue[],
  ctx: EvalContext,
  _env: Env
): SValue {
  ctx.addCost(20)

  if (args.length !== 1) {
    throw new EvalError(
      `SOption.filter expects 1 lambda arg; got ${args.length}`,
      'lambda-not-callable'
    )
  }
  const closure = extractFuncValue(args[0]!)
  if (closure.argIds.length !== 1) {
    throw new EvalError(
      `SOption.filter: lambda must take exactly 1 arg, got ${closure.argIds.length}`,
      'lambda-not-callable'
    )
  }

  if (obj.kind !== 'Option') {
    throw new EvalError(
      `SOption.filter expects an Option obj; got '${obj.kind}'`,
      'option-input-not-option'
    )
  }

  if (obj.value === null) {
    return { kind: 'Option', elem: obj.elem, value: null }
  }

  const argId = closure.argIds[0]!
  assertArgTypeResolved(closure.argTpes[0]!)
  assertCheckedValue(closure.argTpes[0]!, obj.value, ctx.treeVersion ?? 0)
  ctx.addCost(5)
  const bodyEnv = closure.capturedEnv.extend(argId, obj.value)
  const pred = evalExpr(closure.body, bodyEnv, ctx)
  assertCheckedNode(closure.body, pred, ctx)
  if (pred.kind !== 'Boolean') {
    throw new EvalError(
      `SOption.filter: predicate must return Boolean; got '${pred.kind}'`,
      'lambda-result-type-mismatch'
    )
  }
  return pred.value ? obj : { kind: 'Option', elem: obj.elem, value: null }
}
