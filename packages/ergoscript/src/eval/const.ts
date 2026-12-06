/**
 * Const arm — return the literal value, charge cost.
 *
 * Sigma-rust ref: `ergotree-interpreter/src/eval/expr.rs:21-24`
 *
 *     Expr::Const(c) => {
 *         ctx.add_jit_cost(5)?;          // Constant = Fixed(5)
 *         Ok(Value::from(c.v.clone()))
 *     }
 *
 * Our `SValue` already mirrors sigma-rust's `Value` shape, so the "wrap"
 * step is a no-op — we simply hand back `e.value`. Cost is the only side
 * effect the arm has on the context.
 *
 * `Const` always charges 5 JitCost (`ConstantNode.eval`, `values.scala:380`),
 * including for a root `Const(SSigmaProp, _)` under `evaluate` / `evaluateWith`.
 * The flat 50 JitCost (5 block cost) fast path for a non-deserialize
 * `SigmaPropConstant` root applies only in `reduceWith` (`evaluate.ts:tryTrivialReduce`,
 * mirroring `Interpreter.fullReduction`, `Interpreter.scala:210-217`), leaving
 * `evalConst` at 5 for nested constants and `CErgoTreeEvaluator.eval` calls.
 */

import type { Const, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'

export function evalConst(e: Const, _env: Env, ctx: EvalContext): SValue {
  ctx.addCost(5)
  return e.value
}
