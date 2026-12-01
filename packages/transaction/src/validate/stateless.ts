import type { ErgoLikeTransaction } from '../types';
import { TxValidationError } from '../errors';
import { TX_IO_MAX } from '../wire/_envelope';
import { hex, I64_MAX } from './_bytes';

/**
 * Stateless (transaction-alone) checks. Mirrors JVM `ErgoTransaction.validateStateless`
 * (ErgoTransaction.scala:91-101, rules 100-107):
 * - non-empty inputs / outputs (rules 100-101)
 * - inputs / dataInputs / outputCandidates length <= Short.MaxValue = 0x7fff (rules 102-104)
 * - every output value in [0, I64_MAX] (rule 105 `txNegativeOutput`)
 * - output value sum <= I64_MAX (rule 106 `txOutputSum`)
 * - no duplicate input box ids (rule 107 `txInputsUnique`)
 */
export function validateStateless(tx: ErgoLikeTransaction): void {
  if (tx.inputs.length === 0) throw new TxValidationError('transaction has no inputs', 'inputs-empty');
  if (tx.outputCandidates.length === 0) throw new TxValidationError('transaction has no outputs', 'outputs-empty');
  if (tx.inputs.length > TX_IO_MAX) {
    throw new TxValidationError(`inputs count ${tx.inputs.length} exceeds ${TX_IO_MAX}`, 'inputs-too-many');
  }
  if (tx.dataInputs.length > TX_IO_MAX) {
    throw new TxValidationError(`data inputs count ${tx.dataInputs.length} exceeds ${TX_IO_MAX}`, 'data-inputs-too-many');
  }
  if (tx.outputCandidates.length > TX_IO_MAX) {
    throw new TxValidationError(`outputs count ${tx.outputCandidates.length} exceeds ${TX_IO_MAX}`, 'outputs-too-many');
  }

  // Rule 105 (txNegativeOutput) + Rule 106 (txOutputSum): every output value must be
  // non-negative and fit signed i64, and their sum must not overflow i64.
  let sum = 0n;
  for (let i = 0; i < tx.outputCandidates.length; i++) {
    const v = tx.outputCandidates[i]!.value;
    if (v < 0n) {
      throw new TxValidationError(`output ${i} has negative value ${v}`, 'output-value-negative', { outputIndex: i });
    }
    if (v > I64_MAX) {
      throw new TxValidationError(`output ${i} value ${v} overflows i64`, 'output-sum-overflow', { outputIndex: i });
    }
    sum += v;
    if (sum > I64_MAX) throw new TxValidationError('output value sum overflows i64', 'output-sum-overflow', { outputIndex: i });
  }

  // No duplicate input box ids (Rule 107 txInputsUnique).
  const seen = new Set<string>();
  for (let i = 0; i < tx.inputs.length; i++) {
    const k = hex(tx.inputs[i]!.boxId);
    if (seen.has(k)) throw new TxValidationError(`duplicate input box id at ${i}`, 'duplicate-input', { inputIndex: i });
    seen.add(k);
  }
}
