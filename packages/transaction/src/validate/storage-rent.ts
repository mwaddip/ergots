import { ByteWriter } from '@ergots/scorex';
import { boxBytesOf, serializeSType, sValueStructuralEq } from '@ergots/ergoscript';
import type { ErgoBox, EvaluatedValueEntry, Expr, SType, SValue, ContextExtension } from '@ergots/ergoscript';
import type { ErgoBoxCandidate, ErgoLikeTransaction } from '../types';
import { bytesEqual } from './_bytes';

// --- Storage rent (expired-box / demurrage) ------------------------------
// Anyone may spend a box older than StoragePeriod with an empty proof, naming in
// context-extension var 127 the output that recreates it (any output, if the box
// cannot cover the storage fee). A structural port of the rent branch of the JVM's
// `ErgoInterpreter.verify` and of `checkExpiredBox` (ergo v6.0.6,
// ergo-wallet/src/main/scala/org/ergoplatform/wallet/interpreter/ErgoInterpreter.scala),
// keeping the Scala control flow and arithmetic types. When the branch applies,
// its verdict is final.
//
// Iter-23 (mainnet h=1,051,232): the first storage-rent collection in mainnet
// history — genesis-era boxes (creationHeight 0) become rent-eligible at
// exactly h=1,051,200, and miners sweep expired dust en masse from here on.

// ergo v6.0.6 ergo-wallet/src/main/scala/org/ergoplatform/wallet/protocol/Constants.scala:19-23.
const STORAGE_PERIOD = 1_051_200;   // StoragePeriod: Int
const STORAGE_INDEX_VAR_ID = 127;   // StorageIndexVarId: Byte = Byte.MaxValue
/** StorageContractCost: what a storage-rent input costs, in block-cost units. */
export const STORAGE_CONTRACT_COST = 50;
/** Activation height of consensus rule 125 `txRentDistinctOutputs` (ergo v6.0.11 ValidationRules.scala:275). */
export const STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT = 1_885_000;

/** Numeric value of a JVM boxed primitive integral (`Byte`, `Short`, `Int`, `Long`); `null` otherwise. */
function boxedIntegralValue(v: SValue): bigint | null {
  switch (v.kind) {
    case 'Byte':
    case 'Short':
    case 'Int':
      return BigInt(v.value);
    case 'Long':
      return v.value;
    default:
      return null;
  }
}

/**
 * Normalize an SType to its JVM `RType` equivalence class for `CollOverArray.tItem`
 * comparison (`CoreDataSerializer.scala:176-182`: non-pair tuples erase to `AnyType`).
 */
function normalizeJvmRType(tpe: SType): SType {
  switch (tpe.tag) {
    case 'SColl':
      return { tag: 'SColl', elem: normalizeJvmRType(tpe.elem) };
    case 'SOption':
      return { tag: 'SOption', elem: normalizeJvmRType(tpe.elem) };
    case 'STuple':
      if (tpe.items.length === 2) {
        return {
          tag: 'STuple',
          items: [normalizeJvmRType(tpe.items[0]!), normalizeJvmRType(tpe.items[1]!)],
        };
      }
      return { tag: 'SAny' };
    default:
      return tpe;
  }
}

/**
 * Scala `BoxesRunTime.equals` semantics for `ConstantNode.value` as used by
 * `indices.distinct.size == indices.size` in `ErgoTransaction.rentOutputIndicesDistinct`
 * (ErgoTransaction.scala:467-476):
 * - Boxed JVM integral primitives (`Byte`, `Short`, `Int`, `Long`) compare equal whenever
 *   their numeric values match (e.g. `Byte(0) == Short(0) == Int(0) == Long(0L)`).
 * - `BigInt` (`CBigInt`) is not a `java.lang.Number` and never equals a primitive integral.
 * - `Coll` checks JVM `tItem` equivalence (`CollsOverArrays.scala:142`) before comparing
 *   items element-wise, so `Coll[Byte]()` != `Coll[Int]()`.
 * - `Tuple` and `Option` compare element-wise under the same boxed equality (`None == None`).
 * - All other values fall back to structural value equality (`sValueStructuralEq`).
 */
function scalaBoxedValueEquals(a: SValue, b: SValue): boolean {
  const ai = boxedIntegralValue(a);
  const bi = boxedIntegralValue(b);
  if (ai !== null || bi !== null) {
    return ai !== null && bi !== null && ai === bi;
  }
  if (a.kind === 'Coll' && b.kind === 'Coll') {
    if (!bytesEqual(typeBytes(normalizeJvmRType(a.elem)), typeBytes(normalizeJvmRType(b.elem)))) {
      return false;
    }
    if (a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      if (!scalaBoxedValueEquals(a.items[i]!, b.items[i]!)) return false;
    }
    return true;
  }
  if (a.kind === 'Tuple' && b.kind === 'Tuple') {
    if (a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      if (!scalaBoxedValueEquals(a.items[i]!, b.items[i]!)) return false;
    }
    return true;
  }
  if (a.kind === 'Option' && b.kind === 'Option') {
    if (a.value === null || b.value === null) return a.value === b.value;
    return scalaBoxedValueEquals(a.value, b.value);
  }
  return sValueStructuralEq(a, b);
}

/**
 * Consensus rule 125 `txRentDistinctOutputs` (ergo v6.0.11 `ErgoTransaction.scala:447-476`):
 * from `STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT` onward, every context-extension var 127
 * value present across `tx.inputs` (regardless of whether the input takes the storage-rent branch)
 * must be pairwise distinct under Scala `BoxesRunTime.equals`.
 */
export function rentOutputIndicesDistinct(tx: ErgoLikeTransaction, blockHeight: number): boolean {
  if ((blockHeight | 0) < STORAGE_RENT_DISTINCT_OUTPUTS_ACTIVATION_HEIGHT) {
    return true;
  }
  const seen: SValue[] = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const entry = tx.inputs[i]!.spendingProof.contextExtension.values.get(STORAGE_INDEX_VAR_ID);
    if (entry === undefined) continue;
    for (let j = 0; j < seen.length; j++) {
      if (scalaBoxedValueEquals(seen[j]!, entry.value)) return false;
    }
    seen.push(entry.value);
  }
  return true;
}

/**
 * The rent branch of `ErgoInterpreter.verify` (`:66-87`). Returns `null` when the
 * branch does not apply and the input takes the script path: the gate is unmet
 * (`:73`, `:77`), or the branch's `Try` throws and `recoverWith` falls back to
 * `super.verify` (`:78-84`). Otherwise returns `checkExpiredBox`'s verdict, which
 * is final: false rejects the input without consulting its script.
 *
 * `currentHeight` is `context.preHeader.height`, used for both the age and the
 * recreation height, as in the reference.
 */
export function storageRentVerdict(
    self: ErgoBox,
    proofBytes: Uint8Array,
    extension: ContextExtension,
    outputCandidates: readonly ErgoBoxCandidate[],
    currentHeight: number,
    storageFeeFactor: number,
): boolean | null {
    // :73 — `preHeader.height - self.creationHeight` is Int subtraction (wraps at 32 bits).
    const hasEnoughTimeToBeSpent = ((currentHeight - self.creationHeight) | 0) >= STORAGE_PERIOD;
    const idxEntry = extension.values.get(STORAGE_INDEX_VAR_ID);
    // :77
    if (!hasEnoughTimeToBeSpent || proofBytes.length !== 0 || idxEntry === undefined) return null;
    // :79 — `.value.asInstanceOf[Short]` throws for any other type, so `recoverWith`.
    let indexValue: SValue;
    try {
      indexValue = idxEntry.value;
    } catch {
      return null;
    }
    if (indexValue.kind !== 'Short') return null;
    const idx = indexValue.value;
    // :80 — `outputCandidates(idx)` throws for an index out of range, so `recoverWith`.
    if (idx < 0 || idx >= outputCandidates.length) return null;
    // :81
    return checkExpiredBox(self, outputCandidates[idx]!, currentHeight, storageFeeFactor);
}

/** `checkExpiredBox` (`:42-55`), with the JVM's arithmetic types. */
export function checkExpiredBox(
    box: ErgoBox,
    output: ErgoBoxCandidate,
    currentHeight: number,
    storageFeeFactor: number,
): boolean {
    // :43 — `params.storageFeeFactor * box.bytes.length` is Int * Int: it wraps at 32 bits.
    // `box.bytes` is the box's bytes as received (ErgoBox.scala:87-92), the bytes `checkStructural`
    // hashed to match the input's box id; a constructed box's are its re-serialization.
    const storageFee = Math.imul(storageFeeFactor, boxBytesOf(box).length);
    // :45, :47 — `box.value - storageFee` is Long - Int, computed in Long.
    const valueAfterFee = BigInt.asIntN(64, BigInt.asIntN(64, box.value) - BigInt(storageFee));
    const storageFeeNotCovered = valueAfterFee <= 0n;   // :45
    // :54 — the recreation checks are lazy vals, evaluated only when the fee is covered.
    return storageFeeNotCovered || (
        (output.creationHeight | 0) === (currentHeight | 0)     // :46
        && BigInt.asIntN(64, output.value) >= valueAfterFee     // :47
        && correctRegisters(box, output)                        // :50-52
    );
}

/** :50-52 — every register except R0 (value) and R3 (creation height and reference)
 *  equal, with `ErgoBoxCandidate.get` node equality (sigma-state v6.0.6
 *  `ErgoBoxCandidate.scala:69-83`): R1 is the retained script bytes, R2 the tokens
 *  in order, R4..R9 the stored register nodes. */
function correctRegisters(box: ErgoBox, output: ErgoBoxCandidate): boolean {
    if (!bytesEqual(box.ergoTreeBytes, output.ergoTreeBytes)) return false;   // R1
    if (box.tokens.length !== output.tokens.length) return false;             // R2
    for (let i = 0; i < box.tokens.length; i++) {
        if (!bytesEqual(box.tokens[i]!.id, output.tokens[i]!.id)) return false;
        if (box.tokens[i]!.amount !== output.tokens[i]!.amount) return false;
    }
    for (let id = 4; id <= 9; id++) {                                          // R4..R9
        if (!registerNodesEqual(box.registers[id], output.registers[id])) return false;
    }
    return true;
}

/** Compare stored nodes as ErgoBoxCandidate.get supplies them (ErgoInterpreter.scala:50-52). */
export function registerNodesEqual(a: EvaluatedValueEntry | undefined, b: EvaluatedValueEntry | undefined): boolean {
    if (a === undefined || b === undefined) return a === b;
    if (a.expr !== undefined || b.expr !== undefined) {
        return a.expr !== undefined && b.expr !== undefined && sameNode(a.expr, b.expr);
    }
    if (a.opaqueBytes !== undefined || b.opaqueBytes !== undefined) {
        return a.opaqueBytes !== undefined && b.opaqueBytes !== undefined && bytesEqual(a.opaqueBytes, b.opaqueBytes);
    }
    return bytesEqual(typeBytes(a.tpe), typeBytes(b.tpe)) && sValueStructuralEq(a.value, b.value);
}

function unpackBooleanCollection(expr: Expr): Expr {
    if (expr.tag !== 'Collection' || expr.kind !== 'BoolConstants') return expr;
    const tpe: SType = { tag: 'SBoolean' };
    return {
        tag: 'Collection',
        kind: 'Exprs',
        elemTpe: tpe,
        items: expr.items.map(value => ({ tag: 'Const', tpe, value: { kind: 'Boolean', value } })),
    };
}

function sameNode(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a instanceof Uint8Array || b instanceof Uint8Array) {
        return a instanceof Uint8Array && b instanceof Uint8Array && bytesEqual(a, b);
    }
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
            a.every((item, i) => sameNode(item, b[i]));
    }
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
    if ('tag' in a && 'tag' in b) {
        if (a.tag !== b.tag) return false;
        if (a.tag === 'Const') {
            const left = a as Extract<Expr, { tag: 'Const' }>;
            const right = b as Extract<Expr, { tag: 'Const' }>;
            return sameNode(left.tpe, right.tpe) && sValueStructuralEq(left.value, right.value);
        }
        if (a.tag === 'Collection') {
            const left = unpackBooleanCollection(a as Expr);
            const right = unpackBooleanCollection(b as Expr);
            if (left !== a || right !== b) return sameNode(left, right);
        }
    }
    const left = Object.entries(a);
    const right = b as Record<string, unknown>;
    return left.length === Object.keys(right).length &&
        left.every(([key, value]) => Object.hasOwn(right, key) && sameNode(value, right[key]));
}

/** The type's wire encoding: canonical, so equal encodings are equal types. */
function typeBytes(tpe: SType): Uint8Array {
    const w = new ByteWriter();
    serializeSType(tpe, w);
    return w.toBytes();
}
