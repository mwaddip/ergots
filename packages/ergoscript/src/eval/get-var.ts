/**
 * GetVar arm: context-extension lookup by varId. Leaf arm (no
 * children); reads `ctx.extension.values[varId]`.
 *
 * The JVM resolves the requested RType (`transformers.scala:579-582`), charges
 * 10, then looks up the variable (`CContext.scala:61-75`).
 *
 * Type-mismatch throws (`CContext.scala:71`, NOT None), surfaced as typed code
 * `'get-var-type-mismatch'`. Parallels `'register-type-mismatch'` for ExtractRegisterAs.
 *
 * Defensive `'context-field-missing'` guards against `ctx.extension` being
 * undefined.
 */

import type { GetVar, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { sTypeEquals } from '../mir/stype-helpers'
import { assertRuntimeType } from './_coll'

// Cost source: JVM GetVar.costKind = FixedCost(10) (`transformers.scala:589`).
const GET_VAR_COST = 10

export function evalGetVar(e: GetVar, _env: Env, ctx: EvalContext): SValue {
  assertRuntimeType(e.varTpe)
  ctx.addCost(GET_VAR_COST)
  if (ctx.extension === undefined) {
    throw new EvalError(
      `GetVar: ctx.extension is missing`,
      'context-field-missing'
    )
  }
  const entry = ctx.extension.values.get(e.varId)
  if (entry === undefined) {
    // Absent → Option(None). Mirrors sigma-rust: None => Ok(Value::Opt(None)).
    return { kind: 'Option', elem: e.varTpe, value: null }
  }
  if (!sTypeEquals(entry.tpe, e.varTpe)) {
    // Type-mismatch THROWS (not None). Mirrors sigma-rust:
    //   Some(v) => Err(TryExtractFromError(...))
    // Parallels 'register-type-mismatch' in ExtractRegisterAs.
    throw new EvalError(
      `GetVar: varId ${e.varId} type mismatch (expected ${e.varTpe.tag}, got ${entry.tpe.tag})`,
      'get-var-type-mismatch'
    )
  }
  // Type matches → Option(Some(value)).
  // Mirrors sigma-rust: Some(v) if v.tpe == self.var_tpe => Ok((Some(v.v.clone())).into())
  return { kind: 'Option', elem: e.varTpe, value: entry.value }
}
