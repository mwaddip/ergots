/**
 * SGlobal.deserializeTo (MethodCall, 106:4) — v6 P5a eval handler.
 *
 * JVM source: sigma/ast/methods.scala:1906-1955 — `PerItemCost(100, 32, 32)`
 * on input byte-count (`deserializeCostKind`); V3-gated; delegates to
 * `DataSerializer.deserialize(tpe, reader)` (data-value path, NOT ErgoTree body).
 *
 * The JVM resolves the result RType before charging by byte count, then reads
 * the bytes (`methods.scala:1948-1954`).
 *
 * Faithfulness pins:
 *   - Trailing bytes are intentionally NOT checked (JVM does not check
 *     `r.isExhausted()` after deserialize — `CSigmaDslBuilder.scala:277-282`).
 *   - MaxTreeDepth(110) is DATA-DRIVEN, not type-structural. `CoreByteReader.level_=`
 *     throws when the recursion level exceeds 110, and `CoreDataSerializer.deserialize`
 *     increments the level once per ACTUAL recursive call — so the JVM only descends
 *     into elements that are PRESENT. A value of a deeply-nested TYPE whose DATA is
 *     empty/shallow (e.g. `deserializeTo[Coll[Coll[…]]]` of an empty outer coll) is
 *     ACCEPTED. We mirror this with the shared reader-level depth counter
 *     (`ByteReader.enterDepth`/`exitDepth`, default cap 110): a FRESH `ByteReader`
 *     defaults to `maxTreeDepth = 110` exactly like the JVM's fresh reader, and
 *     `parseSValue` (and, for an SSigmaProp value, `parseSigmaBoolean`) bumps that
 *     one counter per recursive call rather than pre-checking the type's depth.
 */

import { ByteReader } from '@ergots/scorex'
import { parseSValue } from '../wire/parse-svalue'
import { knownActivatedVersion } from './_activated-version'
import { collByteToUint8Array } from './_byte-coll'
import { assertRuntimeType } from './_coll'
import { EvalError, type EvalContext } from './eval-context'
import type { Env } from './env'
import { exprTpe } from '../mir/expr-tpe'
import { ExprTpeError } from '../mir/expr-tpe-error'
import type { MethodCall, SType, SValue } from '../mir/types'

export function evalGlobalDeserializeTo(
  obj: SValue,
  args: SValue[],
  ctx: EvalContext,
  explicitTypeArgs: Record<string, SType>,
  extra?: { mc: MethodCall; env: Env },
): SValue {
  // Defensive guards: check arity before attempting bytes extraction.
  if (obj.kind !== 'Global') {
    throw new EvalError(
      `SGlobal.deserializeTo expects a Global obj; got '${obj.kind}'`,
      'global-deserialize-failed',
    )
  }
  if (args.length !== 1) {
    throw new EvalError(
      `SGlobal.deserializeTo expects 1 arg; got ${args.length}`,
      'global-deserialize-failed',
    )
  }

  const arg = args[0]!
  if (arg.kind !== 'Coll') {
    throw new EvalError('Global.deserializeTo expects Coll[Byte]', 'predef-input-not-byte-array')
  }

  const explicitT = explicitTypeArgs['T']
  if (!explicitT) {
    throw new EvalError('SGlobal.deserializeTo requires explicit type arg T', 'global-deserialize-failed')
  }
  // JVM deserializeTo_eval reads `mc.tpe` (post-second-substitution, methods.scala:1950-1951,
  // values.scala:1355-1357): e.g. Global.deserializeTo[SFunc([Int], Int, [T])] strips T from
  // root SFunc.tpeParams so stypeToRType passes and addPerItemCost runs before DataSerializer rejects.
  let tpe: SType = explicitT
  if (extra !== undefined) {
    try {
      tpe = exprTpe(extra.mc, ctx.treeVersion ?? 0)
    } catch (err) {
      if (!(err instanceof ExprTpeError)) throw err
    }
  }
  assertRuntimeType(tpe)
  ctx.addPerItemCost(100, 32, 32, arg.items.length)
  const bytes = collByteToUint8Array(arg, 'Global.deserializeTo')

  try {
    // Trailing bytes are intentionally NOT checked — the JVM ignores them
    // (CSigmaDslBuilder.scala:277-282 reads exactly what the type needs).
    //
    // A FRESH ByteReader defaults to maxTreeDepth = 110, exactly mirroring the
    // JVM's fresh `SigmaByteReader` in `CSigmaDslBuilder.deserializeTo`
    // (`CSigmaDslBuilder.scala:279`, default `SigmaSerializer.MaxTreeDepth`).
    // The reader's shared `level` counter (bumped by parseSValue, and by
    // parseSigmaBoolean for an SSigmaProp value) enforces MaxTreeDepth
    // data-driven; an over-deep value raises ReaderError 'max-tree-depth-exceeded'
    // which is caught below and surfaced as 'global-deserialize-failed'.
    //
    // The activated script version is set on the reader so that a Box bytes
    // argument whose tree is above the context's activated version is refused
    // at `deserializeErgoTree` (`ErgoTreeSerializer.scala:150-154`), as the
    // JVM refuses it under the `VersionContext.withVersions` the reduction
    // enters (`Interpreter.scala:207`). A context that knows no activated
    // version parses outside any version context.
    const r = new ByteReader(bytes)
    r.activatedVersion = knownActivatedVersion(ctx)
    return parseSValue(tpe, ctx.treeVersion ?? 0, r, new Map())
  } catch (e) {
    throw new EvalError(
      `Global.deserializeTo failed: ${(e as Error).message}`,
      'global-deserialize-failed',
      { cause: e },
    )
  }
}
