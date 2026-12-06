/**
 * Expr wire-format serializer — central tag-dispatch shell.
 *
 * Mirror of {@link parseExpr}: Task 9 laid down the structure, Tasks 10-26
 * filled in per-variant logic. Every concrete `Expr` variant now has a
 * working serializer; the sole remaining throw is `ZkProofBlock`
 * (`ExprSerializeError 'not-supported'` — a non-canonical variant).
 *
 * The exhaustive switch over `e.tag` is wired so adding a new Expr variant
 * to the union (`mir/types.ts`) becomes a TypeScript compile-time error
 * here: the trailing `_exhaust: never` assignment will fail to compile.
 */

import type { Expr } from '../mir/types'
import { ByteWriter } from '@ergots/scorex'
import * as OP from '../mir/opcodes'
// Per-variant serializers live in `wire/mir/<variant>.ts`. The centralized
// error type lives in `./errors` (a leaf module) so variant serializers can
// import it without creating a circular import back into this dispatcher.
import { ExprSerializeError } from './errors'
import { serializeConst } from './mir/const'
import { serializeConstantPlaceholder } from './mir/constant-placeholder'
import { serializeBlockValue } from './mir/block-value'
import { serializeValDef } from './mir/val-def'
import { serializeValUse } from './mir/val-use'
import { serializeIf } from './mir/if'
import { serializeFuncValue } from './mir/func-value'
import { serializeApply } from './mir/apply'
import { serializeBinOp } from './mir/bin-op'
import { serializeAnd } from './mir/and'
import { serializeOr } from './mir/or'
import { serializeXor } from './mir/xor'
import { serializeXorOf } from './mir/xor-of'
import { serializeAtleast } from './mir/atleast'
import { serializeBoolToSigmaProp } from './mir/bool-to-sigma-prop'
import { serializeLogicalNot } from './mir/logical-not'
import { serializeNegation } from './mir/negation'
import { serializeBitInversion } from './mir/bit-inversion'
import { serializeUpcast } from './mir/upcast'
import { serializeDowncast } from './mir/downcast'
import { serializeExtractAmount } from './mir/extract-amount'
import { serializeExtractBytes } from './mir/extract-bytes'
import { serializeExtractBytesWithNoRef } from './mir/extract-bytes-with-no-ref'
import { serializeExtractCreationInfo } from './mir/extract-creation-info'
import { serializeExtractId } from './mir/extract-id'
import { serializeExtractRegisterAs } from './mir/extract-register-as'
import { serializeExtractScriptBytes } from './mir/extract-script-bytes'
import { serializeSelectField } from './mir/select-field'
import { serializeGlobalVars } from './mir/global-vars'
import { serializeGetVar } from './mir/get-var'
import { serializeTuple } from './mir/tuple'
import { serializeCollection } from './mir/collection'
import { serializeCollAppend } from './mir/coll-append'
import { serializeCollByIndex } from './mir/coll-by-index'
import { serializeCollExists } from './mir/coll-exists'
import { serializeCollFilter } from './mir/coll-filter'
import { serializeCollFold } from './mir/coll-fold'
import { serializeCollForall } from './mir/coll-forall'
import { serializeCollMap } from './mir/coll-map'
import { serializeCollSize } from './mir/coll-size'
import { serializeCollSlice } from './mir/coll-slice'
import { serializeMethodCall } from './mir/method-call'
import { serializePropertyCall } from './mir/property-call'
import { serializeCreateAvlTree } from './mir/create-avl-tree'
import { serializeTreeLookup } from './mir/tree-lookup'
import { serializeCalcBlake2b256 } from './mir/calc-blake2b256'
import { serializeCalcSha256 } from './mir/calc-sha256'
import { serializeByteArrayToBigInt } from './mir/byte-array-to-bigint'
import { serializeByteArrayToLong } from './mir/byte-array-to-long'
import { serializeDecodePoint } from './mir/decode-point'
import { serializeLongToByteArray } from './mir/long-to-byte-array'
import { serializeExponentiate } from './mir/exponentiate'
import { serializeMultiplyGroup } from './mir/multiply-group'
import { serializeCreateProveDlog } from './mir/create-prove-dlog'
import { serializeCreateProveDhTuple } from './mir/create-prove-dh-tuple'
import { serializeSigmaPropBytes } from './mir/sigma-prop-bytes'
import { serializeSigmaPropIsProven } from './mir/sigma-prop-is-proven'
import { serializeSigmaAnd } from './mir/sigma-and'
import { serializeSigmaOr } from './mir/sigma-or'
import { serializeSubstConstants } from './mir/subst-const'
import { serializeDeserializeContext } from './mir/deserialize-context'
import { serializeDeserializeRegister } from './mir/deserialize-register'
import { serializeOptionGet } from './mir/option-get'
import { serializeOptionGetOrElse } from './mir/option-get-or-else'
import { serializeOptionIsDefined } from './mir/option-is-defined'
import { serializeModQ, serializeModQArith } from './mir/mod-q'
import { serializeTaggedVariable } from './mir/tagged-variable'

export function serializeExpr(e: Expr, w: ByteWriter, treeVersion: number): void {
  switch (e.tag) {
    case 'Append':
      w.writeU8(OP.OP_APPEND)
      serializeCollAppend(e, w, treeVersion)
      return
    case 'Const':
      // serializeConst emits the SType (whose first byte is the inline-
      // constant "opcode") followed by the SValue. No separate opcode prefix.
      serializeConst(e, treeVersion, w)
      return
    case 'ConstPlaceholder':
      w.writeU8(OP.OP_CONSTANT_PLACEHOLDER)
      serializeConstantPlaceholder(e, w)
      return
    case 'SubstConstants':
      w.writeU8(OP.OP_SUBST_CONSTANTS)
      serializeSubstConstants(e, w, treeVersion)
      return
    case 'ByteArrayToLong':
      w.writeU8(OP.OP_BYTE_ARRAY_TO_LONG)
      serializeByteArrayToLong(e, w, treeVersion)
      return
    case 'ByteArrayToBigInt':
      w.writeU8(OP.OP_BYTE_ARRAY_TO_BIGINT)
      serializeByteArrayToBigInt(e, w, treeVersion)
      return
    case 'LongToByteArray':
      w.writeU8(OP.OP_LONG_TO_BYTE_ARRAY)
      serializeLongToByteArray(e, w, treeVersion)
      return
    case 'Collection':
      // Emits its own opcode: the JVM's companion writes a collection of Boolean constants as
      // OP_COLL_OF_BOOL_CONST whichever opcode it was read with (wire/mir/collection.ts).
      serializeCollection(e, w, treeVersion)
      return
    case 'Tuple':
      w.writeU8(OP.OP_TUPLE)
      serializeTuple(e, w, treeVersion)
      return
    case 'CalcBlake2b256':
      w.writeU8(OP.OP_CALC_BLAKE2B256)
      serializeCalcBlake2b256(e, w, treeVersion)
      return
    case 'CalcSha256':
      w.writeU8(OP.OP_CALC_SHA256)
      serializeCalcSha256(e, w, treeVersion)
      return
    case 'Context':
      // Context is a unit-variant Expr arm (sigma-rust `Expr::Context`); the
      // entire encoding is the single OP_CONTEXT opcode byte.
      w.writeU8(OP.OP_CONTEXT)
      return
    case 'Global':
      // Global is a unit-variant Expr arm (sigma-rust `Expr::Global`); the
      // entire encoding is the single OP_GLOBAL opcode byte.
      w.writeU8(OP.OP_GLOBAL)
      return
    case 'LastBlockUtxoRootHash':
      // Payload-less leaf — the entire encoding is the opcode byte. JVM
      // CaseObjectSerialization (ValueSerializer.scala:87): serialize writes
      // nothing beyond the opcode. (sigma-rust never emits this byte — JVM
      // is canonical here; see wire/mir/last-block-utxo-root-hash.ts.)
      w.writeU8(OP.OP_LAST_BLOCK_UTXO_ROOT_HASH)
      return
    case 'GlobalVars':
      // GlobalVars emits its own opcode (derived from the `kind`
      // discriminator) — there is no single fixed `OP_*` constant for the
      // `'GlobalVars'` tag. The six kinds each map to a unique opcode byte;
      // see `wire/mir/global-vars.ts::globalVarsOpcode`.
      serializeGlobalVars(e, w)
      return
    case 'FuncValue':
      w.writeU8(OP.OP_FUNC_VALUE)
      serializeFuncValue(e, w, treeVersion)
      return
    case 'Apply':
      w.writeU8(OP.OP_APPLY)
      serializeApply(e, w, treeVersion)
      return
    case 'MethodCall':
      // Emits its own opcode: the JVM's companion writes a call without arguments as a
      // PropertyCall (wire/mir/method-call.ts).
      serializeMethodCall(e, w, treeVersion)
      return
    case 'PropertyCall':
      w.writeU8(OP.OP_PROPERTY_CALL)
      serializePropertyCall(e, w, treeVersion)
      return
    case 'BlockValue':
      w.writeU8(OP.OP_BLOCK_VALUE)
      serializeBlockValue(e, w, treeVersion)
      return
    case 'ValDef':
      // v6 P6: opcode chosen from tpeArgs — non-empty ⇒ FunDef (0xd7),
      // absent/empty ⇒ plain ValDef (0xd6). Matches the JVM `companion` switch.
      w.writeU8(e.tpeArgs && e.tpeArgs.length > 0 ? OP.OP_FUN_DEF : OP.OP_VAL_DEF)
      serializeValDef(e, w, treeVersion)
      return
    case 'ValUse':
      w.writeU8(OP.OP_VAL_USE)
      serializeValUse(e, w)
      return
    case 'If':
      w.writeU8(OP.OP_IF)
      serializeIf(e, w, treeVersion)
      return
    case 'BinOp':
      // Unlike most variants, BinOp emits its own opcode (derived from the
      // BinOpKind discriminator) — there is no single fixed `OP_*` constant
      // for the `'BinOp'` tag. The serializer also handles the bool-pair
      // packing optimization for `(Const SBoolean, Const SBoolean)` operands.
      serializeBinOp(e, w, treeVersion)
      return
    case 'And':
      w.writeU8(OP.OP_AND)
      serializeAnd(e, w, treeVersion)
      return
    case 'Or':
      w.writeU8(OP.OP_OR)
      serializeOr(e, w, treeVersion)
      return
    case 'Xor':
      w.writeU8(OP.OP_XOR)
      serializeXor(e, w, treeVersion)
      return
    case 'Atleast':
      w.writeU8(OP.OP_ATLEAST)
      serializeAtleast(e, w, treeVersion)
      return
    case 'LogicalNot':
      w.writeU8(OP.OP_LOGICAL_NOT)
      serializeLogicalNot(e, w, treeVersion)
      return
    case 'Negation':
      w.writeU8(OP.OP_NEGATION)
      serializeNegation(e, w, treeVersion)
      return
    case 'BitInversion':
      w.writeU8(OP.OP_BIT_INVERSION)
      serializeBitInversion(e, w, treeVersion)
      return
    case 'OptionGet':
      w.writeU8(OP.OP_OPTION_GET)
      serializeOptionGet(e, w, treeVersion)
      return
    case 'OptionIsDefined':
      w.writeU8(OP.OP_OPTION_IS_DEFINED)
      serializeOptionIsDefined(e, w, treeVersion)
      return
    case 'OptionGetOrElse':
      w.writeU8(OP.OP_OPTION_GET_OR_ELSE)
      serializeOptionGetOrElse(e, w, treeVersion)
      return
    case 'ExtractAmount':
      w.writeU8(OP.OP_EXTRACT_AMOUNT)
      serializeExtractAmount(e, w, treeVersion)
      return
    case 'ExtractRegisterAs':
      w.writeU8(OP.OP_EXTRACT_REGISTER_AS)
      serializeExtractRegisterAs(e, w, treeVersion)
      return
    case 'ExtractBytes':
      w.writeU8(OP.OP_EXTRACT_BYTES)
      serializeExtractBytes(e, w, treeVersion)
      return
    case 'ExtractBytesWithNoRef':
      w.writeU8(OP.OP_EXTRACT_BYTES_WITH_NO_REF)
      serializeExtractBytesWithNoRef(e, w, treeVersion)
      return
    case 'ExtractScriptBytes':
      w.writeU8(OP.OP_EXTRACT_SCRIPT_BYTES)
      serializeExtractScriptBytes(e, w, treeVersion)
      return
    case 'ExtractCreationInfo':
      w.writeU8(OP.OP_EXTRACT_CREATION_INFO)
      serializeExtractCreationInfo(e, w, treeVersion)
      return
    case 'ExtractId':
      w.writeU8(OP.OP_EXTRACT_ID)
      serializeExtractId(e, w, treeVersion)
      return
    case 'ByIndex':
      w.writeU8(OP.OP_BY_INDEX)
      serializeCollByIndex(e, w, treeVersion)
      return
    case 'SizeOf':
      w.writeU8(OP.OP_SIZE_OF)
      serializeCollSize(e, w, treeVersion)
      return
    case 'Slice':
      w.writeU8(OP.OP_SLICE)
      serializeCollSlice(e, w, treeVersion)
      return
    case 'Fold':
      w.writeU8(OP.OP_FOLD)
      serializeCollFold(e, w, treeVersion)
      return
    case 'Map':
      w.writeU8(OP.OP_MAP)
      serializeCollMap(e, w, treeVersion)
      return
    case 'Filter':
      w.writeU8(OP.OP_FILTER)
      serializeCollFilter(e, w, treeVersion)
      return
    case 'Exists':
      w.writeU8(OP.OP_EXISTS)
      serializeCollExists(e, w, treeVersion)
      return
    case 'ForAll':
      w.writeU8(OP.OP_FOR_ALL)
      serializeCollForall(e, w, treeVersion)
      return
    case 'SelectField':
      w.writeU8(OP.OP_SELECT_FIELD)
      serializeSelectField(e, w, treeVersion)
      return
    case 'BoolToSigmaProp':
      w.writeU8(OP.OP_BOOL_TO_SIGMA_PROP)
      serializeBoolToSigmaProp(e, w, treeVersion)
      return
    case 'Upcast':
      // ValueSerializer.scala:157-169 leaves a constant input unwrapped before V3.
      if (treeVersion < 3 && e.input.tag === 'Const') {
        serializeConst(e.input, treeVersion, w)
        return
      }
      w.writeU8(OP.OP_UPCAST)
      serializeUpcast(e, w, treeVersion)
      return
    case 'Downcast':
      w.writeU8(OP.OP_DOWNCAST)
      serializeDowncast(e, w, treeVersion)
      return
    case 'CreateProveDlog':
      w.writeU8(OP.OP_PROVE_DLOG)
      serializeCreateProveDlog(e, w, treeVersion)
      return
    case 'CreateProveDhTuple':
      w.writeU8(OP.OP_PROVE_DIFFIE_HELLMAN_TUPLE)
      serializeCreateProveDhTuple(e, w, treeVersion)
      return
    case 'SigmaPropBytes':
      w.writeU8(OP.OP_SIGMA_PROP_BYTES)
      serializeSigmaPropBytes(e, w, treeVersion)
      return
    case 'SigmaPropIsProven':
      w.writeU8(OP.OP_SIGMA_PROP_IS_PROVEN)
      serializeSigmaPropIsProven(e, w, treeVersion)
      return
    case 'ZkProofBlock':
      // ZkProofBlock has no canonical opcode (Scala's `OpCodes.Undefined`);
      // sigma-rust's serializer rejects it. We mirror that error path.
      throw new ExprSerializeError(
        'ZkProofBlock has no canonical opcode and cannot be serialized (matches sigma-rust NotSupported)',
        'not-supported'
      )
    case 'DecodePoint':
      w.writeU8(OP.OP_DECODE_POINT)
      serializeDecodePoint(e, w, treeVersion)
      return
    case 'SigmaAnd':
      w.writeU8(OP.OP_SIGMA_AND)
      serializeSigmaAnd(e, w, treeVersion)
      return
    case 'SigmaOr':
      w.writeU8(OP.OP_SIGMA_OR)
      serializeSigmaOr(e, w, treeVersion)
      return
    case 'GetVar':
      w.writeU8(OP.OP_GET_VAR)
      serializeGetVar(e, w)
      return
    case 'DeserializeRegister':
      w.writeU8(OP.OP_DESERIALIZE_REGISTER)
      serializeDeserializeRegister(e, w, treeVersion)
      return
    case 'DeserializeContext':
      w.writeU8(OP.OP_DESERIALIZE_CONTEXT)
      serializeDeserializeContext(e, w)
      return
    case 'MultiplyGroup':
      w.writeU8(OP.OP_MULTIPLY_GROUP)
      serializeMultiplyGroup(e, w, treeVersion)
      return
    case 'Exponentiate':
      w.writeU8(OP.OP_EXPONENTIATE)
      serializeExponentiate(e, w, treeVersion)
      return
    case 'XorOf':
      w.writeU8(OP.OP_XOR_OF)
      serializeXorOf(e, w, treeVersion)
      return
    case 'TreeLookup':
      w.writeU8(OP.OP_AVL_TREE_GET)
      serializeTreeLookup(e, w, treeVersion)
      return
    case 'CreateAvlTree':
      w.writeU8(OP.OP_AVL_TREE)
      serializeCreateAvlTree(e, w, treeVersion)
      return
    case 'ModQ':
      w.writeU8(OP.OP_MOD_Q)
      serializeModQ(e, w, treeVersion)
      return
    case 'ModQArith':
      w.writeU8(e.op === 'PlusModQ' ? OP.OP_PLUS_MOD_Q : OP.OP_MINUS_MOD_Q)
      serializeModQArith(e, w, treeVersion)
      return
    case 'TaggedVariable':
      w.writeU8(OP.OP_TAGGED_VARIABLE)
      serializeTaggedVariable(e, w)
      return
    default: {
      // Every case throws above; TypeScript will narrow `e` to `never` here.
      // Adding a new Expr variant in mir/types.ts without a corresponding
      // case will surface as a compile-time error on this assignment.
      const _exhaust: never = e
      throw new ExprSerializeError(
        `Unknown Expr.tag: ${(_exhaust as { tag: string }).tag}`,
        'unknown-variant'
      )
    }
  }
}
