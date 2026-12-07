/**
 * ErgoTree outer envelope — parser and serializer.
 *
 * The envelope wraps an `Expr` body with:
 *
 *   1. one header byte (see `TreeHeader` in `mir/types.ts` for bit layout)
 *   2. if `hasSize` (bit 3): VLQ-u32 size of (constants section + body)
 *   3. if `constantSegregation` (bit 4): VLQ-u32 constant count, then each
 *      constant as `(SType, SValue)` — driven by the segregated SType so
 *      the value parser is type-aware.
 *   4. body: an Expr (root expression)
 *
 * The parse mirrors the JVM's `ErgoTreeSerializer.deserializeErgoTree` (sigma-state 6.0.6,
 * `ErgoTreeSerializer.scala:141-215`), not sigma-rust's bounded sub-reader: the tree is read
 * on the reader it arrives on, under a 4096-byte window, and its declared size is used only
 * when a soft-forkable failure degrades it to an `UnparsedErgoTree` (see `parseTreeFromReader`).
 * `serializeTree` writes the size of the constants and body it writes.
 *
 * With default `allowTrailingBytes: false`, `parseTree` rejects any byte after an unsized tree,
 * and any beyond a size-flagged tree's declared span (ERG-02). With `allowTrailingBytes: true`,
 * trailing bytes after the parsed tree are ignored, matching JVM reader deserialization. Reserved/undispatched opcodes parse-reject via `'opcode-reserved'`
 * (mirroring the JVM `CheckValidOpCode` path), and corpus trees round-trip end-to-end. The six
 * opcodes the JVM parses (TrueLeaf, FalseLeaf, TaggedVariable, ModQ, PlusModQ, MinusModQ) are
 * read here as the JVM reads them (facts/ergoscript-wire.md, "The six opcodes the JVM parses").
 *
 * Cross-reference:
 *   sigma-state v6.0.6 data/shared/src/main/scala/sigma/serialization/ErgoTreeSerializer.scala
 *   ~/projects/sigma-rust/sigma-rust/ergotree-ir/src/ergo_tree.rs (byte layout)
 */

import type { ErgoTree, ParsedErgoTree, TreeHeader, SType, SValue, Expr } from '../mir/types'
import { isUnparsedTree, NOTYPE_JVM, SANY_JVM } from '../mir/types'
import { exprTpe } from '../mir/expr-tpe'
import { ByteReader, ReaderError, readVlqU32 } from '@ergots/scorex'
import { parseSType, STypeParseError } from './parse-stype'
import { serializeSType } from './serialize-stype'
import { parseSValue, SValueParseError } from './parse-svalue'
import { serializeSValue } from './serialize-svalue'
import { parseExpr } from './parse'
import { parsedHasDeserialize, readerHasDeserialize } from './_deserialize-flags'
import { serializeExpr } from './serialize'
import { ExprParseError } from './errors'
import { SAFE_NEW_ARRAY_MAX } from './mir/_jvm-counts'
import { sTypeEquals } from '../mir/stype-helpers'
import { seedBoxTree } from './box-tree-cache'
import { BoundedByteWriter, MAX_SERIALIZED_LENGTH, WriterLimitError } from './_bounded-writer'

/**
 * Defensive cap on input length. Sigma-rust reads `tree_size_bytes` as a
 * raw `u32` without an explicit `MAX_TREE_SIZE` constant; the practical
 * upper bound comes from box-size limits at transaction validation time.
 * Largest real-world ErgoTree observed in the PR 862 corpus is ergoraffle
 * at 931 bytes. 1 MB is comfortably above that ceiling while keeping
 * memory bounded against adversarial inputs. Decision recorded in the
 * design spec (`docs/specs/2026-05-13-ergoscript-interpreter-design.md`
 * §"Tree size cap").
 */
export const MAX_TREE_SIZE = 1024 * 1024

/** SigmaConstants.MaxPropositionBytes (core/.../sigma/data/SigmaConstants.scala:40): the tree window. */
export const MAX_PROPOSITION_SIZE = 4096

const HAS_SIZE_FLAG = 0x08
const CONSTANT_SEGREGATION_FLAG = 0x10
const VERSION_MASK = 0x07

/**
 * The fields of a tree's header byte: bits 0–4. Bits 5–7 stay in `rawHeader` only; the JVM never
 * reads them (getVersion / hasSize / isConstantSegregation, sigma/ast/ErgoTree.scala:237-261).
 */
export function decodeTreeHeader(rawHeader: number): TreeHeader {
  return {
    version: (rawHeader & VERSION_MASK) as TreeHeader['version'],
    hasSize: (rawHeader & HAS_SIZE_FLAG) !== 0,
    constantSegregation: (rawHeader & CONSTANT_SEGREGATION_FLAG) !== 0,
    rawHeader,
  }
}

export class ErgoTreeParseError extends Error {
  constructor(message: string, public readonly code: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ErgoTreeParseError'
  }
}

export class ErgoTreeSerializeError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message)
    this.name = 'ErgoTreeSerializeError'
  }
}

/**
 * The soft-fork degrade set. A size-flagged (`hasSize`) tree whose constants, body or root
 * check fails is preserved verbatim as `UnparsedErgoTree` ONLY when the failure is a
 * JVM-`ValidationException`-equivalent — an UNKNOWN or version-gated construct that a
 * future soft-fork could add. The JVM's `UnparsedErgoTree` fallback catches exactly
 * `ValidationException` (`ErgoTreeSerializer.scala:196-209`); a malformed-data
 * `SerializerException` / reader-underflow escapes it and REJECTS even for a sized tree.
 *
 * This set is the VERIFIED `ValidationRule` equivalents (each → ValidationException
 * → caught, confirmed against JVM source):
 *   - `opcode-reserved` / `unknown-opcode`  ← `CheckValidOpCode` (rule 1002); the six opcodes
 *     the JVM parses (TrueLeaf, FalseLeaf, TaggedVariable, ModQ, PlusModQ, MinusModQ) are
 *     read as the JVM reads them and never raise these codes
 *     (facts/ergoscript-wire.md, "The six opcodes the JVM parses")
 *   - `soption-tree-version-too-low`         ← `CheckSerializableTypeCode` (rule 1009 — the
 *     `typeCode == OptionTypeCode` SPECIAL-CASE at `ValidationRules.scala:135`)
 *   - `register-v6-type`                     ← `CheckV6Type` (rule 1019,
 *     `org/ergoplatform/validation/ValidationRules.scala:165-205`), raised by a nested Box's
 *     registers once each register's value is read (`ErgoBoxCandidate.scala:231-232`)
 *   - `root-not-sigma-prop`                  ← `CheckDeserializedScriptIsSigmaProp` (rule 1001,
 *     `org/ergoplatform/validation/ValidationRules.scala:39-52`), raised with `checkType` only
 *   - `header-version-requires-size`         ← `CheckHeaderSizeBit` (rule 1012, `:138-151`). A
 *     tree reads its own header outside its try, so only a nested tree's header reaches this set
 *   - scorex `position-limit-exceeded`       ← `CheckPositionLimit` (rule 1014,
 *     `core/.../sigma/validation/ValidationRules.scala:186-189`), thrown by the JVM reader itself
 *   - `method-type-no-methods` / `method-unknown` ← `CheckTypeWithMethods` (rule 1010) and
 *     `CheckAndGetMethodV6` (rule 1016), the method lookup `SMethod.fromIds` (SMethod.scala:344-349)
 *     that a MethodCall or PropertyCall makes at parse (wire/jvm-method-table.ts)
 *   - `STypeParseError` `type-code-primitive-unknown` / `type-code-unknown` ← `CheckPrimitiveTypeCodeV6`
 *     (rule 1017) and `CheckTypeCodeV6` (rule 1018), a type read at the version in force there
 *     (TypeSerializer.scala:16-25, 225-233; wire/parse-stype.ts)
 *   - `data-type-not-serializable`           ← `CheckSerializableTypeCode` (rule 1009) for SFunc data,
 *     code 112 being above `LastDataType` (111; CoreDataSerializer.scala:144-146)
 *
 * `sheader-tree-version-too-low` is NOT here → it REJECTS. SHeader (typeCode 104) is neither
 * `== OptionTypeCode` nor `> LastDataType` (111), so rule 1009 does NOT throw for it; the JVM
 * falls through to a DIRECT `SerializerException` (`CoreDataSerializer.scala:146`) that ESCAPES
 * the `UnparsedErgoTree` fallback → reject. SOption is special-cased in rule 1009; SHeader is not
 * (verified vs JVM source — an early "by analogy to SOption" inclusion, caught in adversarial review).
 * Everything else REJECTS too: malformed VLQ, truncation, value overflow, type code 0
 * (`'type-prefix-invalid'`, the JVM's `InvalidTypePrefix`), a `Coll`'s element type with no RType
 * (`'coll-elem-type-no-rtype'`, a `RuntimeException`), a count above its JVM bound, and this parse's
 * own wrappers (`'soft-fork-without-size-bit'`, `'nested-tree-truncated'`), so no enclosing tree
 * degrades on them.
 */
const SOFT_FORKABLE_PARSE_CODES: ReadonlySet<string> = new Set([
  'opcode-reserved', 'unknown-opcode', 'soption-tree-version-too-low',
  'register-v6-type', // rule 1019 CheckV6Type (a nested Box's register), ErgoBoxCandidate.scala:232
  // rule 1010 CheckTypeWithMethods (core/.../sigma/validation/ValidationRules.scala:149-163): a call's
  // typeId has no methods container at the tree's version (SMethod.scala:345)
  'method-type-no-methods',
  // rule 1016 CheckAndGetMethodV6 (org/ergoplatform/validation/ValidationRules.scala:105-136): the
  // container has no method of the call's methodId at the tree's version (methods.scala:128-136)
  'method-unknown',
  // rule 1017 CheckPrimitiveTypeCodeV6 (core/.../sigma/validation/ValidationRules.scala:80-98): a
  // primitive id outside the embeddable table of the version at the read (TypeSerializer.scala:16-25)
  'type-code-primitive-unknown',
  // rule 1018 CheckTypeCodeV6 (core/.../sigma/validation/ValidationRules.scala:100-118): a type code the
  // version at the read does not know (TypeSerializer.scala:225-233)
  'type-code-unknown',
  // rule 1009 CheckSerializableTypeCode (core/.../sigma/validation/ValidationRules.scala:120-147) for
  // SFunc data, which has no data form (CoreDataSerializer.scala:144-146)
  'data-type-not-serializable',
  // rule 1020 CheckZeroWidthCollection (core/.../sigma/validation/ValidationRules.scala:199-210):
  // collection of zero-width elements (SUnit, SColl of zero-width, STuple of all zero-width)
  'zero-width-collection',
])
/** Tree-level JVM ValidationExceptions: rule 1001 (root type), rule 1012 (reachable only from a nested tree). */
const SOFT_FORKABLE_TREE_CODES: ReadonlySet<string> = new Set(['root-not-sigma-prop', 'header-version-requires-size'])
function isSoftForkableParseError(err: unknown): boolean {
  if (
    (err instanceof ExprParseError || err instanceof SValueParseError || err instanceof STypeParseError) &&
    SOFT_FORKABLE_PARSE_CODES.has(err.code)
  ) return true
  if (err instanceof ErgoTreeParseError && SOFT_FORKABLE_TREE_CODES.has(err.code)) return true
  // Rule 1014 CheckPositionLimit (core/.../sigma/validation/ValidationRules.scala:186-189) is a ValidationException.
  return err instanceof ReaderError && err.code === 'position-limit-exceeded'
}

/**
 * rule-1012 `CheckHeaderSizeBit`: reject a tree header whose version > 0 has
 * the size bit (0x08) clear. Mirrors JVM `ValidationRules.scala:138-151`
 * enforced at `ErgoTreeSerializer.scala:219` inside `deserializeHeaderAndSize`:
 *
 *     val version = ErgoTree.getVersion(header)
 *     if (version != 0 && !ErgoTree.hasSize(header)) throwValidationException(...)
 *
 * Called immediately after the header byte is decoded — BEFORE any size /
 * constants / body parsing — by both the main tree parser
 * (`parseTreeFromReader`) and the serializer-level constant-substitution path
 * (`substituteConstantsBytes`), which the JVM unifies through the same
 * `deserializeHeaderAndSize` helper (the latter via `deserializeHeaderWithTreeBytes`).
 *
 * Unconditional: the rule is `SoftForkWhenReplaced` and present in mainnet's
 * rule list, so it is always active; there is no version/activation gate beyond
 * `version != 0`. Adversarial-only — honest mainnet v>0 trees carry the size bit.
 */
function assertHeaderSizeBit(version: number, hasSize: boolean): void {
  if (version > 0 && !hasSize) {
    throw new ErgoTreeParseError(
      `tree version > 0 requires the size bit (0x08) per rule-1012; version=${version}`,
      'header-version-requires-size',
    )
  }
}

/** Trees currently open on a reader (1 = top level). ergots-only bookkeeping for boxTreeOf's miss rule. */
const openTrees = new WeakMap<ByteReader, number>()

/**
 * Rule 1001 CheckDeserializedScriptIsSigmaProp (org/ergoplatform/validation/ValidationRules.scala:39-52),
 * on the root's type as the JVM reads it under the tree's version. A throwing type read propagates
 * as its own ExprTpeError, a hard reject.
 */
function checkRootIsSigmaProp(body: Expr, treeVersion: number): void {
  const tpe = exprTpe(body, treeVersion)
  if (tpe.tag === 'SSigmaProp') return
  // The JVM's SAny (type code 97, or a tuple's element type; one object, carried through exprTpe)
  // fails, as does its NoType, an Apply of anything but a function or a collection: the JVM fails a
  // root typed SAny or NoType (isSigmaProp is isInstanceOf[SSigmaProp.type],
  // core/.../sigma/ast/package.scala:121).
  if (tpe === SANY_JVM || tpe === NOTYPE_JVM) {
    const what = tpe === SANY_JVM ? "the JVM's SAny" : "the JVM's NoType"
    throw new ErgoTreeParseError(`root types as ${what}, not SigmaProp (rule 1001)`, 'root-not-sigma-prop')
  }
  // ergots' own SAny, a fresh object its method typing makes, passes: residual 1
  // (facts/ergoscript-wire.md).
  if (tpe.tag === 'SAny') return
  throw new ErgoTreeParseError(`root types as ${tpe.tag}, not SigmaProp (rule 1001)`, 'root-not-sigma-prop')
}

/**
 * The length of the bytes each parsed tree came from, in a WeakMap keyed by the tree object (the box-tree cache is
 * one keyed by a box's tree-bytes object, box-tree-cache.ts). The JVM keeps the bytes themselves: `ErgoTree.bytes`
 * is the span the parser consumed, re-read after the parse (ErgoTreeSerializer.scala:179-181).
 */
const parsedByteLengths = new WeakMap<ParsedErgoTree, number>()

/**
 * The length of `tree`'s bytes: the JVM's `ErgoTree.bytes.length` (sigma/ast/ErgoTree.scala:123-131).
 * For an `UnparsedErgoTree` it is `tree.unparsedBytes.length`. For a parsed tree returned by a parse
 * it is the span that parse consumed, as received: a size or a constant written with an over-long
 * VLQ counts at its written length, and a segregated tree's constants are part of it. For a parsed
 * tree built any other way it is the length of its serialization.
 */
export function treeByteLength(tree: ErgoTree): number {
  if (isUnparsedTree(tree)) return tree.unparsedBytes.length
  return parsedByteLengths.get(tree) ?? serializeTree(tree).length
}

export interface ParseTreeOptions {
  /** Rule 1001: the root must type as SigmaProp. The JVM's box, address and fromBytes paths set it. */
  checkType?: boolean
  /**
   * The activated script version the tree is parsed under: the first half of the JVM's
   * `VersionContext` (`VersionContext.scala:17`). A signed byte (-128..127) or `undefined` for a
   * reader outside any version context (the JVM's default (1, 1), where nothing is compared).
   * `parseTree` sets it on the reader it makes for the parse. A tree alone has no block, so the
   * option is optional. See "The tree-version check" in `facts/ergoscript-wire.md`.
   */
  activatedVersion?: number
  /**
   * Tolerate bytes after the parsed tree (matching JVM `ErgoTreeSerializer.deserializeErgoTree`
   * on a reader, `ErgoTreeSerializer.scala:141-214`). Defaults to `false`, which rejects any byte
   * after an unsized tree and any byte beyond a size-flagged tree's declared span with
   * `ErgoTreeParseError('trailing-bytes')`.
   */
  allowTrailingBytes?: boolean
}

/**
 * JVM ErgoTreeSerializer.deserializeErgoTree (sigma-state 6.0.6, :141-215). The tree is read on
 * the arriving reader under the JVM window (start + 4096, :142-144); the header and size come
 * before the try, so their errors skip the finally (:145-146); the declared size is used only
 * on a soft-fork degrade (:196-209). A degrade's frames keep their levels on this one reader,
 * as the JVM's do (facts/ergoscript-wire.md, "Reader depth after a degrade").
 *
 * The cursor is left at the parse end for a tree that parses, and at `bodyPos + declared` for
 * one that degrades. Callers own any trailing-byte check: `parseTree` (the envelope) and
 * `parseErgoTreeBytes` (box ingest, `checkType: true`).
 */
export function parseTreeFromReader(
  r: ByteReader,
  opts: ParseTreeOptions = {},
  valDefTypes: Map<number, SType>
): ErgoTree {
  const start = r.position
  const savedLimit = r.positionLimit
  r.positionLimit = start + MAX_PROPOSITION_SIZE
  const header = decodeTreeHeader(r.readU8())
  assertHeaderSizeBit(header.version, header.hasSize)
  // getUInt().toInt (:217-237): a u32, wrapped to Int, never checked on a normal pass.
  const declared = header.hasSize ? readVlqU32(r, 'ErgoTree size') | 0 : undefined
  const bodyPos = r.position
  const depth = (openTrees.get(r) ?? 0) + 1
  openTrees.set(r, depth)
  try {
    // The JVM's tree-version check, between the size and the constants (ErgoTreeSerializer.scala:150-154).
    // `VersionContext`'s constructor (`VersionContext.scala:20`) throws when `treeVersion > activated &&
    // activated >= 2`, and its `IllegalArgumentException` is turned into the serializer's own
    // `SerializerException("Tree version (<t>) is above activated script version (<a>)")` at `:191-193`:
    // a hard reject the outer catch does not degrade a size-flagged tree on, and nothing in an enclosing
    // tree degrades on either. A reader without `activatedVersion` set, or one set to 1 or below, makes
    // no check, as in the JVM's default context. The nested tree of a Box constant is parsed on the same
    // reader, so it meets the same activated version.
    const activated = r.activatedVersion
    if (activated !== undefined && activated >= 2 && header.version > activated) {
      throw new ErgoTreeParseError(
        `tree version ${header.version} is above the activated script version ${activated}`,
        'tree-version-above-activated',
      )
    }
    const constantTypes: SType[] = []
    const constants: SValue[] = []
    if (header.constantSegregation) {
      // deserializeConstants (:245-266): getUInt().toInt; read only when > 0; safeNewArray bound.
      const n = readVlqU32(r, 'ErgoTree constants count') | 0
      if (n > 0) {
        if (n > SAFE_NEW_ARRAY_MAX) {
          throw new ErgoTreeParseError(`constant count ${n} exceeds ${SAFE_NEW_ARRAY_MAX}`, 'too-many-constants')
        }
        for (let i = 0; i < n; i++) {
          // ConstantSerializer.scala:19 under the tree's version (withVersions, :154).
          const tpe = parseSType(r, header.version)
          constantTypes.push(tpe)
          constants.push(parseSValue(tpe, header.version, r, valDefTypes))
        }
      }
    }
    // ErgoTreeSerializer.scala:160-168 scopes the flag to the body read.
    const savedHasDeserialize = readerHasDeserialize.get(r) ?? false
    readerHasDeserialize.set(r, false)
    const body = parseExpr(r, constantTypes, constants, valDefTypes ?? new Map(), header.version)
    const hasDeserialize = readerHasDeserialize.get(r) ?? false
    readerHasDeserialize.set(r, savedHasDeserialize)
    if (opts.checkType) checkRootIsSigmaProp(body, header.version)
    const tree: ParsedErgoTree = { header, constantTypes, constants, body }
    parsedHasDeserialize.set(tree, hasDeserialize)
    parsedByteLengths.set(tree, r.position - start)
    return tree
  } catch (err) {
    if (!isSoftForkableParseError(err)) {
      // A read that ran out inside a nested tree: ambiguous for a standalone re-parse, so it is
      // marked for boxTreeOf's miss rule (spec 2026-09-28 §8).
      if (depth > 1 && err instanceof ReaderError && err.code === 'truncated') {
        throw new ErgoTreeParseError('a nested tree ran out of input', 'nested-tree-truncated', { cause: err })
      }
      throw err
    }
    if (declared === undefined) {
      throw new ErgoTreeParseError(
        'soft-fork failure in a tree without the size bit (JVM SerializerException, ErgoTreeSerializer.scala:204-207)',
        'soft-fork-without-size-bit', { cause: err })
    }
    const numBytes = (bodyPos - start + declared) | 0
    if (numBytes < 0) {
      throw new ErgoTreeParseError(`degrade span ${numBytes} is negative`, 'body-size-overflow', { cause: err })
    }
    r.position = start
    if (numBytes > r.remaining) {
      // A hard reject, as the JVM's getBytes fails there (:202). In a nested tree it is marked
      // like a nested run-out: for a standalone re-parse, the bytes after this tree in its box
      // may have held the span (boxTreeOf's miss rule, spec 2026-09-28 §8).
      if (depth > 1) {
        throw new ErgoTreeParseError(
          `a nested tree's degrade span runs past the end (${numBytes} > ${r.remaining})`,
          'nested-tree-truncated', { cause: err })
      }
      throw new ErgoTreeParseError(`declared size runs past the end (${numBytes} > ${r.remaining})`, 'body-size-overflow', { cause: err })
    }
    const unparsedBytes = new Uint8Array(r.readBytes(numBytes))
    return { header, unparsedBytes, error: err instanceof Error ? err : new Error(String(err)) }
  } finally {
    openTrees.set(r, depth - 1)
    r.positionLimit = savedLimit
  }
}

/**
 * Consume exactly one ErgoTree under the box rules and return its span `[start, end)` as a
 * DETACHED copy (it survives the reader's backing buffer): `parseTreeFromReader(r,
 * { checkType: true })`, the JVM box parser's call (`ErgoBoxCandidate.scala:194`; the
 * two-argument `deserializeErgoTree` sets `checkType`, `ErgoTreeSerializer.scala:137-139`), so
 * rule 1001 applies. The span is the bytes as received, declared size included: a box's R1 and
 * `propositionBytes`, as the JVM's are the parser's re-read `[startPos, r.position)`
 * (`ErgoTreeSerializer.scala:179-181`). The cursor is left where the JVM continues reading the
 * box: the parse end for a tree that parses, whatever its declared size says, and
 * `bodyPos + declared` for a tree that degrades. The parsed tree seeds the box-tree cache, keyed
 * by the returned span, so `boxTreeOf` / `reencodeTreeBytes` on it reuse this parse: the tree a
 * JVM box carries with it (`ErgoBoxCandidate.scala:194`; spec 2026-09-28 §8).
 *
 * Rejects what the JVM box parser rejects: a non-soft-forkable failure (e.g. an SHeader
 * constant, whose `SerializerException` escapes the `UnparsedErgoTree` fallback), and a
 * soft-forkable one in a tree without the size flag (e.g. a non-SigmaProp root). Does NOT
 * enforce outer-trailing exhaustion — the caller continues reading the next field (e.g.
 * `creation_height`) on the same reader.
 */
export function parseErgoTreeBytes(
  r: ByteReader,
  valDefTypes: Map<number, SType>
): Uint8Array {
  const treeStart = r.position
  const tree = parseTreeFromReader(r, { checkType: true }, valDefTypes)   // JVM ErgoBoxCandidate.scala:194 (checkType = true)
  const span = new Uint8Array(r.slice(treeStart, r.position))
  seedBoxTree(span, tree)
  return span
}

/**
 * Parse an ErgoTree from a byte slice. Lenient by default (no rule 1001: the JVM's
 * `checkType = false` form, which SANTA's blesser uses for the ErgoTree wire kind);
 * `{ checkType: true }` is the JVM's `ErgoTree.fromBytes`. Throws {@link ErgoTreeParseError}
 * on envelope-level malformations (empty input, oversized input, trailing bytes), and
 * whatever {@link parseTreeFromReader} throws.
 *
 * Thin wrapper over {@link parseTreeFromReader}: this entry point adds the
 * empty/size-cap envelope check and, unless `opts.allowTrailingBytes` is `true`,
 * rejects bytes left after an unsized tree or beyond a size-flagged tree's declared
 * span. Callers operating on a shared reader (e.g. `parseSValue(SBox)`) use
 * {@link parseErgoTreeBytes} instead.
 */
export function parseTree(bytes: Uint8Array, opts: ParseTreeOptions = {}): ErgoTree {
  if (bytes.length === 0) {
    throw new ErgoTreeParseError('empty ErgoTree bytes', 'empty')
  }
  if (bytes.length > MAX_TREE_SIZE) {
    throw new ErgoTreeParseError(
      `ErgoTree size ${bytes.length} exceeds ${MAX_TREE_SIZE} byte cap`,
      'oversized',
    )
  }
  const outer = new ByteReader(bytes)
  outer.activatedVersion = opts.activatedVersion
  const tree = parseTreeFromReader(outer, opts, new Map())
  if (
    !opts.allowTrailingBytes &&
    !outer.isExhausted &&
    !(tree.header.hasSize && bytes.length <= declaredSpanEnd(bytes, opts.activatedVersion))
  ) {
    throw new ErgoTreeParseError(`${outer.remaining} trailing bytes after ErgoTree envelope`, 'trailing-bytes')
  }
  return tree
}

/** The end of a size-flagged tree's declared span: header + size slot + declared size. `parseTree`
 *  tolerates trailing bytes within it. */
function declaredSpanEnd(bytes: Uint8Array, activatedVersion: number | undefined): number {
  const r = new ByteReader(bytes)
  r.activatedVersion = activatedVersion
  r.readU8()
  const declared = readVlqU32(r, 'ErgoTree size') | 0
  return r.position + declared
}

/**
 * Serialize an ErgoTree to bytes. Throws {@link ErgoTreeSerializeError} on
 * structural issues (mismatched `constantTypes`/`constants` arrays);
 * delegates body serialization to `serializeExpr` and any error there
 * surfaces as `ExprSerializeError`.
 *
 * The serializer emits (header byte) → optional (VLQ-u32 body size) →
 * (constants section, if segregation) → (body bytes). To emit the size
 * prefix, the constants section and body are serialized into a temporary
 * writer first; that buffer's length is the size value, and its bytes
 * are then appended after the size prefix. Matches sigma-rust's two-pass
 * approach (`ergo_tree.rs:379-405`).
 */
export function serializeTree(tree: ErgoTree, maxLength?: number): Uint8Array {
  // An UnparsedErgoTree (a size-flagged tree whose body failed to parse) re-emits
  // its verbatim bytes — mirrors sigma-rust `Unparsed { tree_bytes } => write_all`
  // and JVM `Left(UnparsedErgoTree(bytes, _)) => bytes`. Byte-identical round-trip.
  if (isUnparsedTree(tree)) {
    if (maxLength !== undefined && tree.unparsedBytes.length > maxLength) {
      throw new WriterLimitError(maxLength, tree.unparsedBytes.length)
    }
    if (tree.unparsedBytes.length > MAX_TREE_SIZE) {
      throw new ErgoTreeSerializeError(
        `serialized tree size ${tree.unparsedBytes.length} exceeds MAX_TREE_SIZE ${MAX_TREE_SIZE}`,
        'oversized',
      )
    }
    return new Uint8Array(tree.unparsedBytes)
  }

  // Defensive: verify bits 0–4 of rawHeader (version, size flag, segregation flag) match the
  // projected fields. Without this, a hand-constructed ErgoTree with inconsistent fields
  // (e.g. rawHeader=0x00 but hasSize=true) would emit non-round-trippable
  // bytes — the header byte would say "no size prefix" while the writer
  // still emitted one. Parsing the result would either fail or, worse,
  // succeed with a misaligned cursor.
  // The JVM writes ergoTree.header as stored (serializeHeader, :79-91) and never inspects bits 5–7.
  const expectedRaw =
    tree.header.version |
    (tree.header.hasSize ? HAS_SIZE_FLAG : 0) |
    (tree.header.constantSegregation ? CONSTANT_SEGREGATION_FLAG : 0)
  if ((tree.header.rawHeader & (VERSION_MASK | HAS_SIZE_FLAG | CONSTANT_SEGREGATION_FLAG)) !== expectedRaw) {
    throw new ErgoTreeSerializeError(
      `bits 0–4 of rawHeader 0x${tree.header.rawHeader.toString(16).padStart(2, '0')} ` +
        `do not match derived 0x${expectedRaw.toString(16).padStart(2, '0')} ` +
        `from version=${tree.header.version}, hasSize=${tree.header.hasSize}, segregation=${tree.header.constantSegregation}`,
      'header-inconsistent'
    )
  }

  if (tree.constantTypes.length !== tree.constants.length) {
    throw new ErgoTreeSerializeError(
      `constantTypes length ${tree.constantTypes.length} does not match constants length ${tree.constants.length}`,
      'constants-arity-mismatch'
    )
  }

  // JVM ErgoTree.scala:102,104 constructor invariants:
  //   require(isConstantSegregation || constants.isEmpty)
  //   require(version == 0 || hasSize)
  if (!tree.header.constantSegregation && tree.constants.length > 0) {
    throw new ErgoTreeSerializeError(
      `constants must be empty when constantSegregation is false (got ${tree.constants.length})`,
      'constants-without-segregation'
    )
  }
  if (tree.header.version > 0 && !tree.header.hasSize) {
    throw new ErgoTreeSerializeError(
      `ErgoTree version ${tree.header.version} requires hasSize=true (JVM ErgoTree.scala:104)`,
      'header-version-requires-size'
    )
  }

  if (tree.constants.length > SAFE_NEW_ARRAY_MAX) {
    throw new ErgoTreeSerializeError(
      `constants count ${tree.constants.length} exceeds ${SAFE_NEW_ARRAY_MAX} (the parse bound, JVM safeNewArray)`,
      'too-many-constants',
    )
  }

  // Two-pass: build the (constants + body) bytes first so we know the
  // size to emit when hasSize is set. Reserve 1 byte for the header so
  // inner aborts mid-serialization before allocating beyond the cap.
  const effectiveMax = maxLength !== undefined ? maxLength : MAX_TREE_SIZE
  const inner = new BoundedByteWriter(Math.max(0, effectiveMax - 1))
  let bytes: Uint8Array
  try {
    if (tree.header.constantSegregation) {
      inner.writeVlqU(tree.constants.length)
      for (let i = 0; i < tree.constants.length; i++) {
        serializeSType(tree.constantTypes[i]!, inner)
        serializeSValue(tree.constantTypes[i]!, tree.constants[i]!, tree.header.version, inner)
      }
    }
    serializeExpr(tree.body, inner, tree.header.version)
    const innerBytes = inner.toBytes()

    const outer = new BoundedByteWriter(effectiveMax)
    outer.writeU8(tree.header.rawHeader)
    if (tree.header.hasSize) {
      outer.writeVlqU(innerBytes.length)
    }
    outer.writeBytes(innerBytes)
    bytes = outer.toBytes()
  } catch (err) {
    if (maxLength === undefined && err instanceof WriterLimitError) {
      throw new ErgoTreeSerializeError(
        `serialized tree size exceeds MAX_TREE_SIZE ${MAX_TREE_SIZE}`,
        'oversized',
      )
    }
    throw err
  }

  if (bytes.length > MAX_TREE_SIZE) {
    throw new ErgoTreeSerializeError(
      `serialized tree size ${bytes.length} exceeds MAX_TREE_SIZE ${MAX_TREE_SIZE}`,
      'oversized',
    )
  }
  return bytes
}

/**
 * Serializer-level constant substitution — the byte-surgery behind
 * `SubstConstants`, mirroring JVM `ErgoTreeSerializer.substituteConstants`
 * (`sigma-state-6.0.3`, `ErgoTreeSerializer.scala:320-411`).
 *
 * CONSENSUS-CRITICAL: the returned bytes are a SubstConstants result that goes
 * on-chain; a 1-byte divergence from the JVM reference is a consensus failure.
 *
 * Unlike `parseTree`/`serializeTree`, the tree BODY is treated as opaque bytes
 * and copied VERBATIM — never parsed as an `Expr`. That is the whole point: a
 * crafted template whose body is not valid Expr bytes (e.g. SANTA substConstants
 * `#1` = `[00 00 08 D3]`, a seg-off header whose body leads with opcode 0x00) is
 * handled by JVM (0 constants ⇒ no substitution ⇒ body copied) where a full
 * `parseTree` throws. The header + constants segment ARE parsed — we must know
 * where the constants end / the body begins, and we re-serialize the constants
 * the way JVM does via `constantSerializer` (`ErgoTreeSerializer.scala:351-358`).
 *
 * Semantics straight from the JVM source:
 *   - Out-of-range positions (negative or `>= numConstants`) are a silent no-op,
 *     and duplicate positions are FIRST-wins — both via the `getPositionsBackref`
 *     back-reference (`ErgoTreeSerializer.scala:286-299`).
 *   - The size prefix is re-emitted ONLY when `treeVersion >= 3`
 *     (`VersionContext.isV3OrLaterErgoTreeVersion`, the V6 soft-fork;
 *     `ErgoTreeSerializer.scala:369-375`); for the v≤2 range ergots evaluates it
 *     is DROPPED, so a `hasSize` template's output omits the size slot exactly as
 *     JVM does. `treeVersion` is the EVALUATION's ErgoTree version
 *     (`ctx.treeVersion`), NOT the template header's version.
 *   - The template's header and size are read as `deserializeHeaderWithTreeBytes`
 *     reads them (`ErgoTreeSerializer.scala:269-274`, through
 *     `deserializeHeaderAndSize`, `:217-238`): rule 1012, then, for a
 *     size-flagged header, the declared size with `getUInt().toInt` (above
 *     2^32-1 a hard reject), otherwise unused. It does NOT bound the reader by
 *     that size (`treeBytes = r.getBytes(r.remaining)` reads to end); we mirror
 *     that, so the body is all remaining bytes, not a size-bounded slice.
 *   - The constants count follows `deserializeConstants` (`:245-266`), as in
 *     the tree parse: `getUInt().toInt`, constants read only when it is `> 0`
 *     (a count that wraps negative as an Int gives none), above the JVM's
 *     `safeNewArray` bound (100000) `'too-many-constants'`.
 *
 * @param scriptBytes   serialized template ErgoTree
 * @param positions     constant indices to replace (`newConstants[i]` ↔ `positions[i]`)
 * @param newConstants  the replacement constants, each a value with its type (the JVM's
 *        `newVals: Array[Constant[SType]]`, `ErgoTreeSerializer.scala:320-322`). A template constant that a
 *        position names has the type of the replacement its first position names, by `sTypeEquals`
 *        (`require(c.tpe == newConst.tpe)`, `:356`), and that replacement is written by its type (`:358`). A
 *        replacement that no position names is neither compared nor written.
 * @param treeVersion   the evaluation's ErgoTree version: the version the template's constants are read
 *        under, types and data (rules 1017 and 1018 included), and the size-prefix gate
 * @returns the substituted bytes and the template's constant count (the
 *          template-sized SubstConstants cost is charged by the caller)
 */
export function substituteConstantsBytes(
  scriptBytes: Uint8Array,
  positions: number[],
  newConstants: readonly { tpe: SType; value: SValue }[],
  treeVersion: number,
  activatedVersion: number | undefined,
): { bytes: Uint8Array; numConstants: number } {
  // JVM `require(positions.length == newVals.length)` (ErgoTreeSerializer.scala:323).
  if (positions.length !== newConstants.length) {
    throw new ErgoTreeParseError(
      `substituteConstantsBytes: positions length ${positions.length} !== new_values length ${newConstants.length}`,
      'subst-length-mismatch',
    )
  }

  const r = new ByteReader(scriptBytes)
  // The template's constants parse under the context's activated version: a Box constant whose tree is above it
  // refuses at `deserializeErgoTree` (`ErgoTreeSerializer.scala:150-154`, `:191-193`), as the JVM refuses it under
  // the reduction's `VersionContext` (`Interpreter.scala:207`). The template's own header is read by
  // `deserializeHeaderAndSize` before the version context is entered (`:145`, `:217-238`): its version is compared
  // with nothing here.
  r.activatedVersion = activatedVersion
  const rawHeader = r.readU8()
  // The template header's version byte drives ONLY structure flags (hasSize,
  // constantSegregation) plus the rule-1012 size-bit gate below; the constants'
  // type reads and data use `treeVersion` (the eval-ambient outer version). See
  // the comment at the constants' reads below.
  const templateVersion = rawHeader & VERSION_MASK
  const hasSize = (rawHeader & HAS_SIZE_FLAG) !== 0
  const seg = (rawHeader & CONSTANT_SEGREGATION_FLAG) !== 0

  // rule-1012 CheckHeaderSizeBit on the template header. The JVM reaches this
  // via substituteConstants → deserializeHeaderWithTreeBytes →
  // deserializeHeaderAndSize → CheckHeaderSizeBit (ErgoTreeSerializer.scala:326,
  // :270, :219), the SAME enforcement point as the main tree parse. The gate
  // uses the TEMPLATE header's own version, not the eval-ambient treeVersion
  // (CheckHeaderSizeBit reads ErgoTree.getVersion(header) off the parsed header).
  assertHeaderSizeBit(templateVersion, hasSize)

  // deserializeHeaderAndSize (:217-238, via deserializeHeaderWithTreeBytes
  // :269-274): a size-flagged header's declared size is a u32 (getUInt().toInt),
  // read+discarded here — it does not bound the reader (JVM does NOT bound it
  // either: treeBytes = r.getBytes(r.remaining) reads to end), so the body is
  // everything remaining after the constants, not a size-bounded slice.
  if (hasSize) {
    readVlqU32(r, 'SubstConstants template size')
  }

  // Constants segment. Parsed so we know where the body begins, and held as
  // SValues so each can be re-serialized the way JVM does.
  const constantTypes: SType[] = []
  const constants: SValue[] = []
  if (seg) {
    // deserializeConstants (:245-266): getUInt().toInt; read only when > 0;
    // safeNewArray bound (SAFE_NEW_ARRAY_MAX) — same reader as the tree parse's
    // constants count (parseTreeFromReader, above).
    const count = readVlqU32(r, 'SubstConstants constants count') | 0
    if (count > 0) {
      if (count > SAFE_NEW_ARRAY_MAX) {
        throw new ErgoTreeParseError(
          `constant count ${count} exceeds ${SAFE_NEW_ARRAY_MAX}`,
          'too-many-constants',
        )
      }
      for (let i = 0; i < count; i++) {
        // Constants in the template parse/serialize under the EVAL-AMBIENT tree
        // version (the JVM's substituteConstants chain installs no VersionContext
        // of its own — ErgoTreeSerializer.scala:320-379; the outer tree's version
        // is ambient, trees.scala:673-676), types and data alike: a type the spent
        // tree's version does not know fails rule 1017 or 1018 at eval, which
        // rejects the spend. The template's own header version byte governs only
        // its structure flags.
        const tpe = parseSType(r, treeVersion)
        constantTypes.push(tpe)
        constants.push(parseSValue(tpe, treeVersion, r, new Map()))
      }
    }
  }
  const numConstants = constants.length

  // Body: all remaining bytes, copied VERBATIM (never parsed as an Expr).
  const body = r.readBytes(r.remaining)

  // Back-references: backref[i] = the FIRST position index targeting constant i
  // (-1 if none). First-wins + out-of-range drop, per JVM getPositionsBackref
  // (ErgoTreeSerializer.scala:286-299).
  const backref = new Array<number>(numConstants).fill(-1)
  for (let iPos = 0; iPos < positions.length; iPos++) {
    const pos = positions[iPos]!
    if (pos >= 0 && pos < numConstants && backref[pos] === -1) {
      backref[pos] = iPos
    }
  }

  // Re-serialize the constants segment with substitutions applied. JVM
  // re-serializes EVERY constant (original or replacement) via
  // `constantSerializer`; mirror that with serializeSType/serializeSValue so the
  // bytes match (ErgoTreeSerializer.scala:345-361). The count is emitted only
  // when segregation is on (`if (isConstantSegregation(header))`, scala:340).
  const constW = new BoundedByteWriter(MAX_SERIALIZED_LENGTH)
  if (seg) {
    constW.writeVlqU(numConstants)
  }
  for (let i = 0; i < numConstants; i++) {
    const iPos = backref[i]!
    if (iPos === -1) {
      serializeSType(constantTypes[i]!, constW)
      // Same rationale: use eval-ambient treeVersion, not template's version byte.
      serializeSValue(constantTypes[i]!, constants[i]!, treeVersion, constW)
    } else {
      // JVM `require(c.tpe == newConst.tpe)` (ErgoTreeSerializer.scala:356): structural equality of the
      // constant's type and the type of the replacement its first position names.
      const newConst = newConstants[iPos]!
      if (!sTypeEquals(newConst.tpe, constantTypes[i]!)) {
        throw new ErgoTreeParseError(
          `substituteConstantsBytes: type mismatch at constant ${i} (the type of newConstants[${iPos}] vs the constant's)`,
          'subst-type-mismatch',
        )
      }
      // `constantSerializer.serialize(newConst, constW)` (:358): the replacement by its own type.
      serializeSType(newConst.tpe, constW)
      // Same rationale: use eval-ambient treeVersion, not template's version byte.
      serializeSValue(newConst.tpe, newConst.value, treeVersion, constW)
    }
  }
  const constBytes = constW.toBytes()

  // Reassemble: header + [size if treeVersion>=3 && hasSize] + constants + body.
  const out = new BoundedByteWriter(MAX_SERIALIZED_LENGTH)
  out.writeU8(rawHeader)
  if (treeVersion >= 3 && hasSize) {
    // ErgoTreeSerializer.scala:372-374: v3+ re-emits size = constants + body.
    out.writeVlqU(constBytes.length + body.length)
  }
  out.writeBytes(constBytes)
  out.writeBytes(body)

  return { bytes: out.toBytes(), numConstants }
}
