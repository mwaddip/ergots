// SANTA JVM-blessed Box vectors for the JVM's node construction at parse (sigma-state 6.0.6 for the
// earlier blocks, 6.0.7 for Box.small_tuples and Box.non_pair_tuple_operand; santa bd264f2),
// replayed as Dasher does: parseSValue(SBox) then serializeSValue(SBox); the expected bytes are
// expected_bytes_hex ?? bytes_hex. Each errored entry's reject is pinned below by class and code;
// the entries ergots still diverges on are pinned as divergences, so the test flips when one closes.
// For a TypeWrite row (the JVM parses the bytes and refuses on the WRITE), the entry's reject is
// pinned in WRITE_REJECTS, which asserts the parse succeeds and the write throws — so a drift to a
// parse-side refusal inside a sized tree (which would degrade and over-accept) would flip the test.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ByteReader, ByteWriter } from '@ergots/scorex'
import { parseSValue, SValueParseError } from '../../src/wire/parse-svalue'
import { serializeSValue } from '../../src/wire/serialize-svalue'
import { ErgoTreeParseError } from '../../src/wire/ergo-tree'
import { boxTreeOf } from '../../src/wire/box-tree'
import { ExprParseError } from '../../src/wire/errors'
import { STypeParseError } from '../../src/wire/parse-stype'
import { STypeSerializeError } from '../../src/wire/serialize-stype'
import { ExprTpeError } from '../../src/mir/expr-tpe-error'
import { isUnparsedTree } from '../../src/mir/types'

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)))
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

interface Entry {
  name: string
  bytes_hex: string
  expected_bytes_hex?: string
  error?: string
  version: { activated: number; ergoTree: number }
}
type ErrorClass = new (...args: never[]) => Error
interface Reject { cls: ErrorClass; code: string; cause?: string }

const FILES: [string, number][] = [
  ['Box.tree_parse_acceptance.json', 54],
  ['Box.tree_bool_pair_form.json', 14],
  ['Box.methodcall_type_id_order.json', 4],
  ['Box.unevaluated_node_kinds.json', 32],
  ['Box.small_tuples.json', 22],
  ['Box.non_pair_tuple_operand.json', 5],
]

// Each errored entry's reject: the construction check that fails, as each entry's description gives it.
const BIT_OP: Reject = { cls: ExprParseError, code: 'bit-op-operand-not-numeric' }
const ERRORS: Record<string, Reject> = {
  // Append and Slice cast their input's type to SCollection as they are built (transformers.scala:62, 89).
  'box-e1-append-on-int-reject#6': { cls: ExprTpeError, code: 'append-input-not-scoll' },
  'box-e1-append-on-int-sized-reject#7': { cls: ExprTpeError, code: 'append-input-not-scoll' },
  'box-e2-slice-on-int-reject#8': { cls: ExprTpeError, code: 'slice-input-not-scoll' },
  'box-e2-slice-on-int-sized-reject#9': { cls: ExprTpeError, code: 'slice-input-not-scoll' },
  // check2(SameType) with no upcast from v3 (SigmaBuilder.scala:686-693, 757-758).
  'box-l1-eq-int-long-v3-reject#11': { cls: ExprParseError, code: 'relation-operand-type-mismatch' },
  // check2(OnlyNumeric) (SigmaBuilder.scala:696-704).
  'box-l2-gt-boolean-reject#14': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
  'box-l2-gt-boolean-sized-reject#15': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
  // BitOp's require (trees.scala:913).
  'box-l3-bitor-boolean-reject#17': BIT_OP,
  'box-l3-bitor-boolean-sized-reject#18': BIT_OP,
  'box-bitor-on-bool-collections-reject#8': BIT_OP,
  'box-bitand-on-bool-collections-reject#9': BIT_OP,
  'box-bitxor-on-bool-collections-reject#10': BIT_OP,
  'box-bitor-on-bool-collections-sized-reject#11': BIT_OP,
  'box-bitand-on-bool-collections-sized-reject#12': BIT_OP,
  'box-bitxor-on-bool-collections-sized-reject#13': BIT_OP,
  // The item assert, after each item and before the next (ConcreteCollectionSerializer.scala:35-39): an
  // AssertionError, which a sized tree does not degrade on (#21).
  'box-coll-item-wrong-type-reject#20': { cls: ExprParseError, code: 'collection-item-type-mismatch' },
  'box-coll-item-wrong-type-sized-reject#21': { cls: ExprParseError, code: 'collection-item-type-mismatch' },
  // Upcast's and Downcast's require of a numeric input (trees.scala:398, 431), at a sized root (#25-#28)
  // and before a later read past the window (#46): an IllegalArgumentException, never a degrade.
  'box-upcast-true-long-sized-root-reject#25': { cls: ExprParseError, code: 'numeric-cast-input-not-numeric' },
  'box-upcast-coll-int-long-sized-root-reject#26': { cls: ExprParseError, code: 'numeric-cast-input-not-numeric' },
  'box-downcast-true-byte-sized-root-reject#27': { cls: ExprParseError, code: 'numeric-cast-input-not-numeric' },
  'box-downcast-coll-int-byte-sized-root-reject#28': { cls: ExprParseError, code: 'numeric-cast-input-not-numeric' },
  'box-order-upcast-true-then-window-reject#46': { cls: ExprParseError, code: 'numeric-cast-input-not-numeric' },
  // NumericCastSerializer's asNumType of the target type (NumericCastSerializer.scala:22): a ClassCastException.
  'box-upcast-boolean-target-sized-root-reject#30': { cls: ExprParseError, code: 'numeric-cast-target-not-numeric' },
  // The item assert (ConcreteCollectionSerializer.scala:38): from v3 Plus(Int, Long) is an Int.
  'box-v3-coll-long-plus-int-long-reject#32': { cls: ExprParseError, code: 'collection-item-type-mismatch' },
  // Before v3 the index is upcast to Int as it is read (ByIndexSerializer.scala:29-33): a Long fails.
  'box-v0-byindex-long-index-reject#33': { cls: ExprParseError, code: 'by-index-index-not-int' },
  // Each BlockValue item is cast to BlockItem as it is read (BlockValueSerializer.scala:39).
  'box-blockvalue-int-item-reject#35': { cls: ExprParseError, code: 'block-value-item-not-val-def' },
  'box-blockvalue-int-item-sized-reject#36': { cls: ExprParseError, code: 'block-value-item-not-val-def' },
  // findRegisterByIndex(id).get right after the id byte (ExtractRegisterAsSerializer.scala:28,
  // DeserializeRegisterSerializer.scala:28): a NoSuchElementException outside 0..9.
  'box-extract-register-as-id-10-reject#38': { cls: ExprParseError, code: 'extract-register-as-id-out-of-range' },
  'box-extract-register-as-id-0x80-reject#39': { cls: ExprParseError, code: 'extract-register-as-id-out-of-range' },
  'box-deserialize-register-id-10-reject#41': { cls: ExprParseError, code: 'deserialize-register-id-out-of-range' },
  // From v3, assert(args.nonEmpty) (MethodCallSerializer.scala:53-55).
  'box-v3-methodcall-no-args-reject#43': { cls: ExprParseError, code: 'method-call-empty-args' },
  // The v3 twins of #48, #50 and #52: the method (4:6, 9:1) or the type (UnsignedBigInt) is known from
  // v3, so GT is built, and check2(OnlyNumeric) fails on the Coll[Byte] or the Boolean
  // (SigmaBuilder.scala:696-704): ConstraintFailed.
  'box-v3-tobytes-gt-int-reject#49': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
  'box-v3-ubi-gt-boolean-reject#51': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
  'box-v3-type-9-method-gt-boolean-reject#53': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
  // Box.methodcall_type_id_order.json: a v3 size-flagged MethodCall with no arguments and obj TrueLeaf
  // fails the args-nonEmpty assert before the method lookup (MethodCallSerializer.scala:52-55); a
  // v1 sized SAny constant obj fails its data read before the method lookup
  // (CoreDataSerializer.scala:149-151, the `case t` fallthrough that throws "Not defined
  // DataSerializer for type $t"); a v0 unsized tree wraps the method-lookup soft failure (rule 1010,
  // no methods for type 0xff) in 'soft-fork-without-size-bit'.
  'methodcall-type-id-order-v3-args-assert-box#0': { cls: ExprParseError, code: 'method-call-empty-args' },
  'methodcall-type-id-order-sany-obj-v1-box#1': { cls: SValueParseError, code: 'not-implemented-phase-2a' },
  'methodcall-type-id-order-v1-unsized-box#3': { cls: ErgoTreeParseError, code: 'soft-fork-without-size-bit', cause: 'method-type-no-methods' },
  // Box.unevaluated_node_kinds.json rows #26-#31: boxes whose trees the JVM rejects before reaching
  // the unevaluated node kind. #26: rule 1009 `CheckSerializableTypeCode` refuses an Option[Int] at
  // v0, as the fourth value of the CreateAvlTree layout; the unsized carrier has nothing to degrade
  // behind. #27, #28: type code 0 has no `TypeSerializer` entry (`TypeSerializer.scala:138`);
  // `InvalidTypePrefix` is no ValidationException, so the v3 size bit does not degrade it. #29,
  // #30: `BitShiftLeft(true, 2)` fails BitOp's `require(left.tpe.isNumTypeOrNoType)` as an
  // IllegalArgumentException, rethrown inside the inner try before the catch that turns a
  // ValidationException into a degrade (`ErgoTreeSerializer.scala:191-193`). #31: `Filter.tpe`
  // casts SInt to SCollection, a ClassCastException the v0 tree does not degrade on.
  'unevaluated-create-avl-tree-v0-reject-box#26': { cls: ErgoTreeParseError, code: 'soft-fork-without-size-bit', cause: 'soption-tree-version-too-low' },
  'unevaluated-old-layout-v0-reject-box#27': { cls: STypeParseError, code: 'type-prefix-invalid' },
  'unevaluated-old-layout-v3-reject-box#28': { cls: STypeParseError, code: 'type-prefix-invalid' },
  'unevaluated-bool-operand-v0-reject-box#29': BIT_OP,
  'unevaluated-bool-operand-v3-reject-box#30': BIT_OP,
  'unevaluated-spip-filter-v0-reject-box#31': { cls: ExprTpeError, code: 'filter-input-not-scoll' },
  // Box.small_tuples.json. The 128-item Tuple expression: TupleSerializer.scala:28 reads the count
  // via signed getByte, so 0x80 is -128 and safeNewArray throws NegativeArraySizeException
  // (sigma/util/package.scala:9-13 bounds only the upper end); no ValidationException, no degrade.
  // ergots mirrors: its parse rejects 128 and above on the lead byte.
  'small-tuple-tuple_expr_128_items-v0-box#10': { cls: ExprParseError, code: 'tuple-arity-out-of-range' },
  'small-tuple-tuple_expr_128_items-v3-box#11': { cls: ExprParseError, code: 'tuple-arity-out-of-range' },
  // Box.non_pair_tuple_operand.json. The deserialization builder's check2(SameType) refuses an SAny
  // operand against a concrete type (SigmaBuilder.scala:691, ConstraintFailed, not a ValidationException,
  // no degrade); check2(OnlyNumeric) refuses an SAny operand under a comparison (`:699`), including the
  // SAny vs SAny row where SameType is satisfied.
  'non-pair-tuple-operand-eq-any-concrete-v3-box#0': { cls: ExprParseError, code: 'relation-operand-type-mismatch' },
  'non-pair-tuple-operand-gt-any-concrete-v3-box#1': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
  'non-pair-tuple-operand-gt-any-any-v3-box#2': { cls: ExprParseError, code: 'relation-operand-not-numeric' },
}

// Box.small_tuples.json TypeWrite rows. The JVM PARSES a one-item or zero-item tuple TYPE
// (TypeSerializer.scala:188-194, getUByte, no arity require) and REFUSES on the WRITE
// (TypeSerializer.scala:93-95, `sys.error("Invalid Tuple type with less than 2 items ...")`);
// ergots mirrors — its STuple parse has no lower bound (parse-stype.ts:212-217) and its STuple
// write throws STypeSerializeError('tuple-too-short') on < 2 (serialize-stype.ts:231-236). At tree
// version 3 an implementation that refused at parse would DEGRADE the sized tree and over-accept;
// the pin below asserts the parse succeeds and the WRITE throws, so a drift to a parse-side refusal
// would flip the test.
//
// register_one_item_type#20 is the register twin: the register value is a `Constant` whose declared
// type is the one-item tuple `(Int)`; the register parses (one-item tuple type reads), and the box's
// re-serialization writes the registers through `w.putValue` (ErgoBoxCandidate.scala:175), which
// writes the type and throws there. There is no size bit between the register and the enclosing
// tree, so the row is a control at every version.
const WRITE_REJECTS: Record<string, Reject> = {
  'small-tuple-const_one_item_type-v0-box#0': { cls: STypeSerializeError, code: 'tuple-too-short' },
  'small-tuple-const_one_item_type-v3-box#1': { cls: STypeSerializeError, code: 'tuple-too-short' },
  'small-tuple-const_zero_item_type-v0-box#2': { cls: STypeSerializeError, code: 'tuple-too-short' },
  'small-tuple-const_zero_item_type-v3-box#3': { cls: STypeSerializeError, code: 'tuple-too-short' },
  'small-tuple-register_one_item_type-box#20': { cls: STypeSerializeError, code: 'tuple-too-short' },
}

// The accepted entries whose tree the JVM degrades, with the ergots error of the rule it degrades on, a
// soft failure below v3 before GT is built. #48: the method lookup (SMethod.fromIds,
// SMethod.scala:344-349) finds no numeric method by id (rule 1016); #52: typeId 9 has no methods container
// (rule 1010); #50: type code 9 is no primitive type below v3, at the UnsignedBigInt constant's type byte
// (rule 1017, TypeSerializer.scala:16-25, 257-267).
const UNPARSED: Record<string, Reject> = {
  'box-v0-method-lookup-1016-then-gt-degrade-accept#48': { cls: ExprParseError, code: 'method-unknown' },
  'box-v0-type-read-1017-then-gt-degrade-accept#50': { cls: STypeParseError, code: 'type-code-primitive-unknown' },
  'box-v0-no-methods-1010-then-gt-degrade-accept#52': { cls: ExprParseError, code: 'method-type-no-methods' },
}

// The entries ergots still diverges on, each with its residual, and what ergots does instead. Empty
// as of TrueLeaf/FalseLeaf being read as Boolean constants (facts/ergoscript-wire.md, "The six opcodes
// the JVM parses"); a future divergence of santa-box-construction's files is pinned here.
const KNOWN_RESIDUAL: Record<string, { residual: string; ergots: Reject | 'accepts' }> = {
}

function roundTrip(e: Entry): string {
  const v = parseSValue({ tag: 'SBox' }, e.version.ergoTree, new ByteReader(hex(e.bytes_hex)), new Map())
  const w = new ByteWriter()
  serializeSValue({ tag: 'SBox' }, v, e.version.ergoTree, w)
  return toHex(w.toBytes())
}

function expectReject(e: Entry, want: Reject): void {
  let err: unknown
  try {
    roundTrip(e)
  } catch (x) {
    err = x
  }
  expect(err, `${e.name}: expected a reject`).toBeInstanceOf(want.cls)
  expect((err as { code?: string }).code).toBe(want.code)
  if (want.cause !== undefined) expect(((err as Error).cause as { code?: string }).code).toBe(want.cause)
}

/**
 * Parse SUCCEEDS, the write refuses with the pinned class and code. Pins the stage of the refusal:
 * the JVM's TypeWrite rows parse the bytes (TypeSerializer.scala:188-194) and die on the write
 * (:93-95), after a successful parse; the test fails if parseSValue throws (a parse-side refusal
 * that at tree version 3 would degrade a sized tree and over-accept the carrier).
 */
function expectWriteReject(e: Entry, want: Reject): void {
  const v = parseSValue({ tag: 'SBox' }, e.version.ergoTree, new ByteReader(hex(e.bytes_hex)), new Map())
  const w = new ByteWriter()
  let err: unknown
  try {
    serializeSValue({ tag: 'SBox' }, v, e.version.ergoTree, w)
  } catch (x) {
    err = x
  }
  expect(err, `${e.name}: expected a write-side reject`).toBeInstanceOf(want.cls)
  expect((err as { code?: string }).code).toBe(want.code)
}

for (const [file, count] of FILES) {
  const data = JSON.parse(readFileSync(join(__dirname, '../fixtures/conformance/wire', file), 'utf8')) as { blessed_by: string; entries: Entry[] }
  describe(`SANTA ${file} (${data.blessed_by})`, () => {
    const entries: Entry[] = data.entries
    it(`holds ${count} entries`, () => expect(entries.length).toBe(count))
    for (const e of entries) {
      const known = KNOWN_RESIDUAL[e.name]
      if (known !== undefined) {
        it(`${e.name}: still diverges (${known.residual})`, () => {
          if (known.ergots === 'accepts') {
            expect(e.error).toBe('errored')
            expect(roundTrip(e)).toBe(e.bytes_hex)
          } else {
            expect(e.error).toBeUndefined()
            expectReject(e, known.ergots)
          }
        })
        continue
      }
      it(e.name, () => {
        if (e.error === 'errored') {
          const writeReject = WRITE_REJECTS[e.name]
          if (writeReject !== undefined) {
            expectWriteReject(e, writeReject)
            return
          }
          const want = ERRORS[e.name]
          expect(want, `no reject pinned for ${e.name}`).toBeDefined()
          expectReject(e, want!)
        } else {
          expect(roundTrip(e)).toBe(e.expected_bytes_hex ?? e.bytes_hex)
          const degrade = UNPARSED[e.name]
          if (degrade !== undefined) {
            const box = parseSValue({ tag: 'SBox' }, e.version.ergoTree, new ByteReader(hex(e.bytes_hex)), new Map())
            const tree = boxTreeOf((box as { value: { ergoTreeBytes: Uint8Array } }).value.ergoTreeBytes)
            if (!isUnparsedTree(tree)) throw new Error(`${e.name}: expected an unparsed tree`)
            expect(tree.error).toBeInstanceOf(degrade.cls)
            expect((tree.error as { code?: string }).code).toBe(degrade.code)
          }
        }
      })
    }
  })
}
