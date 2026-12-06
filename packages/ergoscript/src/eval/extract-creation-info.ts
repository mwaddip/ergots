/**
 * ExtractCreationInfo arm — Box → Tuple[Int, Coll[Byte]] where the
 * Coll[Byte] is a 34-byte concat: 32-byte txId + BE u16 of box index.
 *
 * The JVM evaluates the box, charges 16, then reads R3 through
 * CBox.getReg (`transformers.scala:519-523`, `CBox.scala:46-53`).
 */

import type { ExtractCreationInfo, SValue } from '../mir/types'
import type { Env } from './env'
import type { EvalContext } from './eval-context'
import { EvalError } from './eval-context'
import { evalExpr } from './eval'
import { readBoxRegister } from './extract-register-as'

const EXTRACT_CREATION_INFO_COST = 16

export function evalExtractCreationInfo(
  e: ExtractCreationInfo,
  env: Env,
  ctx: EvalContext
): SValue {
  const input = evalExpr(e.input, env, ctx)
  if (input.kind !== 'Box') {
    throw new EvalError(
      `ExtractCreationInfo: input must be Box, got '${input.kind}'`,
      'extract-input-not-box'
    )
  }
  ctx.addCost(EXTRACT_CREATION_INFO_COST)
  return readBoxRegister(input.value, 3)!.value
}
