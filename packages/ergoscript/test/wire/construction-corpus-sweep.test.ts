/**
 * The construction corpus sweep (spec docs/specs/2026-09-30-jvm-node-construction-design.md; Review
 * Focus 1 and 5 of its plan). Every tree, box and expression in the committed fixtures keeps the parse
 * status it had in the recorded baseline, and every method call keeps the static type the parse hook
 * records for it under the 199-pair JVM v6.0.7 method-signature catalog.
 *
 * Candidates: a hex string under
 * - a tree key: `ergoTreeBytes`, `tree_bytes_hex`, `ergo_tree_hex`, `ergo_tree_bytes_hex`,
 *   `node_hex_check`, `exprBytes`, and, holding no hex today, `tree`, `ergoTree`, `ergo_tree`,
 *   `treeBytes`, `propositionBytes`;
 * - `bytes_hex` or `expected_bytes_hex` of an object whose `kind` is `ErgoTree` (a tree) or `Box`
 *   (a box, read as `parseSValue(SBox)` at the nearest enclosing `version.ergoTree`, else 3);
 * - `expr_hex` (an expression, read with `parseExpr` at version 0).
 * A tree's status is recorded twice: parsed leniently and under the box rules (`checkType`).
 *
 * A status a later change intentionally alters is a finding, listed in `CHANGED` with the JVM's
 * verdict that justifies it. Every other status must equal the baseline.
 *
 * Regenerate the baseline when a corpus-wide typing change justifies a new snapshot:
 * ERGOTS_WRITE_SWEEP_BASELINE=1 npm test -w @ergots/ergoscript -- construction-corpus-sweep
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { ByteReader } from '@ergots/scorex'
import { blake2b } from '@noble/hashes/blake2.js'
import { parseTree } from '../../src/wire/ergo-tree'
import { parseExpr } from '../../src/wire/parse'
import { parseSValue } from '../../src/wire/parse-svalue'
import { exprTpe, recordedCallType } from '../../src/mir/expr-tpe'
import { childrenOf } from '../../src/eval/_substitute-deserialize'
import { isUnparsedTree, NOTYPE_JVM, SANY_JVM } from '../../src/mir/types'
import type { ErgoTree, Expr, SType } from '../../src/mir/types'

const BASELINE = join(__dirname, 'construction-corpus-sweep.baseline.json')
const REPO = join(__dirname, '../../../..')
const ROOTS = [join(__dirname, '../fixtures'), join(__dirname, '../../../transaction/test/fixtures')]
const TREE_KEYS = new Set([
  'ergoTreeBytes', 'tree_bytes_hex', 'ergo_tree_hex', 'ergo_tree_bytes_hex', 'node_hex_check', 'exprBytes',
  'tree', 'ergoTree', 'ergo_tree', 'treeBytes', 'propositionBytes',
])
const KIND_KEYS = new Set(['bytes_hex', 'expected_bytes_hex'])
const EXPR_KEYS = new Set(['expr_hex'])
const HEX = /^(?:[0-9a-fA-F]{2})+$/

type Kind = 'tree' | 'box' | 'expr'
interface Candidate { kind: Kind; key: string; hex: string; version: number; source: string }
interface Status { lenient?: string; box?: string; expr?: string; calls?: string[] }

const toBytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)))
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

function jsonFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...jsonFiles(p))
    else if (name.endsWith('.json')) out.push(p)
  }
  return out
}

/** Every candidate in the fixtures, in walk order, with the fixture path it was found at. */
function candidates(): Candidate[] {
  const found: Candidate[] = []
  const visit = (v: unknown, file: string, path: string, version: number): void => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => visit(x, file, `${path}/${i}`, version))
      return
    }
    if (v === null || typeof v !== 'object') return
    const o = v as Record<string, unknown>
    const ver = (o.version as { ergoTree?: unknown } | undefined)?.ergoTree
    const here = typeof ver === 'number' ? ver : version
    for (const [key, x] of Object.entries(o)) {
      const at = `${path}/${key}`
      if (typeof x === 'string' && HEX.test(x)) {
        const source = `${relative(REPO, file)}#${at}`
        if (TREE_KEYS.has(key)) found.push({ kind: 'tree', key, hex: x.toLowerCase(), version: here, source })
        else if (EXPR_KEYS.has(key)) found.push({ kind: 'expr', key, hex: x.toLowerCase(), version: 0, source })
        else if (KIND_KEYS.has(key) && o.kind === 'ErgoTree') found.push({ kind: 'tree', key: `${key}[ErgoTree]`, hex: x.toLowerCase(), version: here, source })
        else if (KIND_KEYS.has(key) && o.kind === 'Box') found.push({ kind: 'box', key: `${key}[Box]`, hex: x.toLowerCase(), version: here, source })
      } else {
        visit(x, file, at, here)
      }
    }
  }
  for (const root of ROOTS) {
    for (const file of jsonFiles(root)) visit(JSON.parse(readFileSync(file, 'utf8')), file, '', 3)
  }
  return found
}

function describeError(err: unknown): string {
  const one = (e: unknown): string =>
    e instanceof Error ? `${e.constructor.name}:${(e as { code?: string }).code ?? ''}` : String(e)
  const cause = err instanceof Error ? err.cause : undefined
  return cause === undefined ? one(err) : `${one(err)}<-${one(cause)}`
}

/** A type as a string; the JVM's SAny, its NoType and ergots' own SAny are told apart. */
function typeString(t: SType): string {
  if (t === SANY_JVM) return 'SAny(jvm)'
  if (t === NOTYPE_JVM) return 'NoType'
  switch (t.tag) {
    case 'SAny':
      return 'SAny(own)'
    case 'SColl':
      return `Coll[${typeString(t.elem)}]`
    case 'SOption':
      return `Option[${typeString(t.elem)}]`
    case 'STuple':
      return `(${t.items.map(typeString).join(',')})`
    case 'SFunc':
      return `(${t.args.map(typeString).join(',')})=>${typeString(t.result)}`
    case 'STypeVar':
      return `'${t.name}`
    default:
      return t.tag
  }
}

/** Each MethodCall and PropertyCall of `root`, in pre-order: the type it was built with. */
function callTypes(root: Expr, version: number): string[] {
  const out: string[] = []
  const walk = (e: Expr): void => {
    if (e.tag === 'MethodCall' || e.tag === 'PropertyCall') {
      try {
        out.push(typeString(recordedCallType(e) ?? exprTpe(e, version)))
      } catch (err) {
        out.push(`throws ${describeError(err)}`)
      }
    }
    for (const child of childrenOf(e)) walk(child)
  }
  walk(root)
  return out
}

function treeStatus(b: Uint8Array, checkType: boolean): { status: string; tree?: ErgoTree } {
  let t: ErgoTree
  try {
    t = parseTree(b, { checkType })
  } catch (err) {
    return { status: describeError(err) }
  }
  return isUnparsedTree(t) ? { status: `degraded ${describeError(t.error)}`, tree: t } : { status: 'parsed', tree: t }
}

function statusOf(c: Candidate): Status {
  const b = toBytes(c.hex)
  if (c.kind === 'tree') {
    const lenient = treeStatus(b, false)
    const box = treeStatus(b, true)
    const s: Status = { lenient: lenient.status, box: box.status }
    const t = lenient.tree
    if (t !== undefined && !isUnparsedTree(t)) {
      const calls = callTypes(t.body, t.header.version)
      if (calls.length > 0) s.calls = calls
    }
    return s
  }
  if (c.kind === 'box') {
    try {
      parseSValue({ tag: 'SBox' }, c.version, new ByteReader(b), new Map())
      return { box: 'parsed' }
    } catch (err) {
      return { box: describeError(err) }
    }
  }
  try {
    const e = parseExpr(new ByteReader(b), [], [], new Map(), c.version)
    const s: Status = { expr: 'parsed' }
    const calls = callTypes(e, c.version)
    if (calls.length > 0) s.calls = calls
    return s
  } catch (err) {
    return { expr: describeError(err) }
  }
}

/** A candidate's key: its kind and a digest of its bytes (and version, for a box or expression). */
function keyOf(c: Candidate): string {
  const salt = c.kind === 'tree' ? '' : `@${c.version}`
  return `${c.kind}${salt}:${toHex(blake2b(toBytes(c.hex), { dkLen: 16 }))}`
}

/**
 * Statuses intentionally altered relative to `construction-corpus-sweep.baseline.json`: each entry
 * records a finding with the JVM verdict that justifies it. Empty at the current snapshot.
 */
const CHANGED: Record<string, { source: string; before: Status; after: Status; why: string }> = {}

describe('the construction corpus sweep', () => {
  it('every candidate keeps its parse status, and every call the type it was built with', () => {
    const found = candidates()
    const current = new Map<string, { status: Status; source: string }>()
    const perKey: Record<string, number> = {}
    for (const c of found) {
      perKey[c.key] = (perKey[c.key] ?? 0) + 1
      const k = keyOf(c)
      if (!current.has(k)) current.set(k, { status: statusOf(c), source: c.source })
    }
    if (process.env.ERGOTS_WRITE_SWEEP_BASELINE === '1') {
      // One entry per line, so a later change reads as a one-line diff.
      const lines = [...current.keys()].sort().map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(current.get(k)!.status)}`)
      writeFileSync(BASELINE, `{\n "recordedAt": "77a32533",\n "candidatesPerKey": ${JSON.stringify(perKey)},\n "entries": {\n${lines.join(',\n')}\n }\n}\n`)
    }
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as {
      candidatesPerKey: Record<string, number>
      entries: Record<string, Status>
    }
    // Every baseline candidate is still in the corpus, under the same keys.
    for (const [key, n] of Object.entries(baseline.candidatesPerKey)) {
      expect(perKey[key] ?? 0, `candidates under ${key}`).toBeGreaterThanOrEqual(n)
    }
    const diffs: string[] = []
    for (const [k, want] of Object.entries(baseline.entries)) {
      const got = current.get(k)
      if (got === undefined) {
        diffs.push(`${k}: no longer in the corpus`)
        continue
      }
      const changed = CHANGED[k]
      if (changed !== undefined && JSON.stringify(changed.before) !== JSON.stringify(want)) {
        diffs.push(`${k}: listed as changed from ${JSON.stringify(changed.before)}, but the baseline holds ${JSON.stringify(want)}`)
      }
      const expected = changed === undefined ? want : changed.after
      if (JSON.stringify(got.status) !== JSON.stringify(expected)) {
        diffs.push(`${k} (${got.source}): before ${JSON.stringify(want)}, now ${JSON.stringify(got.status)}`)
      }
    }
    for (const k of Object.keys(CHANGED)) {
      if (baseline.entries[k] === undefined) diffs.push(`${k}: listed as changed, but not in the baseline`)
    }
    expect(diffs).toEqual([])
  }, 300_000)
})
