import type { ErgoLikeTransaction, StatefulDeps, ChainParameters } from '../types';
import type { ErgoBox } from '@ergots/ergoscript';
import { boxIdOf, boxTreeOf, reduceWith, verifySignature, isUnparsedTree, estimateCryptoCost, checkSoftForkCondition, activatedVersionOfBlock } from '@ergots/ergoscript';
import { TxValidationError } from '../errors';
import { MAX_BOX_SIZE, MAX_SCRIPT_SIZE, INTERPRETER_INIT_COST, resolveParameters } from '../params';
import { hex, bytesEqual, I64_MAX } from './_bytes';
import { blake2b256 } from '@ergots/scorex';
import { signingMessage } from '../wire/signing-message';
import { promoteCandidate, buildInputContext, checkContextHeaders, JIT_COST_PER_BLOCK_COST } from '../context';
import { storageRentVerdict, rentOutputIndicesDistinct, STORAGE_CONTRACT_COST } from './storage-rent';
import { serializeBox } from './_box';

/** Activation height of consensus rule 110 `txDataInputsUnique` (ergo v6.0.11 ErgoTransaction.scala:519). */
const DATA_INPUTS_UNIQUENESS_HEIGHT = 1_885_000;

/** The JVM reads the voted block version as its `Byte` (settings/Parameters.scala:80).
 *  Wrap an integer as `.toByte` does; refuse anything that is not an integer before anything
 *  else runs — a caller compiled without the types meets the missing field here. */
function signedBlockVersion(blockVersion: unknown): number {
  if (typeof blockVersion !== 'number' || !Number.isInteger(blockVersion)) {
    throw new TypeError(
      `validateStateful: parameters.blockVersion must be an integer, got ${String(blockVersion)}`,
    );
  }
  return (blockVersion << 24) >> 24;
}

/** Validate optional accumulatedCost (block-cost units; defaults to 0 per ErgoTransaction.scala:356,484). */
function resolveAccumulatedCost(accumulatedCost: unknown): number {
  if (accumulatedCost === undefined) return 0;
  if (typeof accumulatedCost !== 'number' || !Number.isSafeInteger(accumulatedCost) || accumulatedCost < 0) {
    throw new RangeError(
      `validateStateful: accumulatedCost must be a non-negative safe integer, got ${String(accumulatedCost)}`,
    );
  }
  return accumulatedCost === 0 ? 0 : accumulatedCost;
}

/** The box id over the box's bytes as received: `ErgoBox.id` is the hash of `ErgoBox.bytes` (ErgoBox.scala:73),
 *  the bytes the box parser retained, or a re-serialization for a constructed box (:87-92). */
export function computeBoxId(box: ErgoBox): Uint8Array { return boxIdOf(box); }

/** Structural / accounting checks (no script eval). Mirrors the non-eval portion of
 *  sigma-rust TransactionContext::validate() + verify_output. Exported for unit testing;
 *  validateStateful calls it, then runs the per-input verify loop.
 *
 *  The height rules read the voted block version as the JVM's signed byte (ergo-core
 *  ErgoTransaction.scala:173, :383-392): the monotonic-height rule applies above version 2 and
 *  the negative-height rule applies at every version but 1. `params.blockVersion` is already
 *  that signed byte when the caller is `validateStateful`; a direct caller passes it so. */
export function checkStructural(tx: ErgoLikeTransaction, deps: StatefulDeps, params: ChainParameters): void {
  if (tx.inputs.length === 0) {
    throw new TxValidationError('transaction must have at least one input', 'inputs-empty');
  }
  // 1 — input-box provisioning (ordered): count + computed box id, inputs then data-inputs.
  // Rule 108 (txPositiveAssets, ErgoTransaction.scala:403-405): check every output token amount
  // is strictly positive BEFORE output box serialization (a negative token amount cannot be VLQ-encoded).
  for (let i = 0; i < tx.outputCandidates.length; i++) {
    for (const t of tx.outputCandidates[i]!.tokens) {
      if (t.amount <= 0n) {
        throw new TxValidationError(`output ${i} token ${hex(t.id)} amount ${t.amount} must be positive`, 'token-amount-invalid', { outputIndex: i });
      }
    }
  }
  if (deps.inputBoxes.length !== tx.inputs.length) {
    throw new TxValidationError(`inputBoxes ${deps.inputBoxes.length} != inputs ${tx.inputs.length}`, 'input-box-count-mismatch');
  }
  for (let i = 0; i < tx.inputs.length; i++) {
    if (!bytesEqual(computeBoxId(deps.inputBoxes[i]!), tx.inputs[i]!.boxId)) {
      throw new TxValidationError(`input box id mismatch at ${i}`, 'input-box-id-mismatch', { inputIndex: i, boxId: tx.inputs[i]!.boxId });
    }
  }
  if (deps.dataInputBoxes.length !== tx.dataInputs.length) {
    throw new TxValidationError(`dataInputBoxes ${deps.dataInputBoxes.length} != dataInputs ${tx.dataInputs.length}`, 'data-input-box-mismatch');
  }
  for (let i = 0; i < tx.dataInputs.length; i++) {
    if (!bytesEqual(computeBoxId(deps.dataInputBoxes[i]!), tx.dataInputs[i]!.boxId)) {
      throw new TxValidationError(`data-input box id mismatch at ${i}`, 'data-input-box-mismatch', { inputIndex: i, boxId: tx.dataInputs[i]!.boxId });
    }
  }
  const blockHeight = deps.stateContext.preHeader.height;
  // Rule 110 (txDataInputsUnique, ErgoTransaction.scala:430-435, :519): from height 1,885,000,
  // at most one duplicate pair of data inputs is allowed (`distinct + 1 >= dataInputs.length`).
  if ((blockHeight | 0) >= DATA_INPUTS_UNIQUENESS_HEIGHT && tx.dataInputs.length > 2) {
    const distinctDataInputs = new Set<string>();
    for (const d of tx.dataInputs) distinctDataInputs.add(hex(d.boxId));
    if (distinctDataInputs.size + 1 < tx.dataInputs.length) {
      throw new TxValidationError(
        `more than one pair of duplicate data inputs: ${distinctDataInputs.size} distinct out of ${tx.dataInputs.length}`,
        'duplicate-data-inputs',
      );
    }
  }

  // 2 — input value sum must not overflow i64 (sigma-rust BoxValue::new(Σ)).
  let inSum = 0n; for (const b of deps.inputBoxes) inSum += b.value;
  if (inSum > I64_MAX) throw new TxValidationError(`input value sum ${inSum} overflows i64`, 'input-sum-overflow');

  // 3 — value conservation: Σin === Σout (strict; Ergo has no fee field).
  let outSum = 0n; for (const o of tx.outputCandidates) outSum += o.value;
  if (inSum !== outSum) throw new TxValidationError(`value not conserved: in ${inSum} != out ${outSum}`, 'value-not-conserved');

  // Rule 125 (txRentDistinctOutputs, ErgoTransaction.scala:447-476): from height 1,885,000,
  // context-extension var 127 values across all inputs must be pairwise distinct.
  if (!rentOutputIndicesDistinct(tx, blockHeight)) {
    throw new TxValidationError('repeated storage-rent var-127 value across inputs', 'duplicate-rent-output-index');
  }

  // 4 — output well-formedness (verify_output). Monotonic basis: max input height post-v3, else 0.
  // The block version is the voted parameter (ergo-core ErgoStateContext.scala:114) read as the
  // JVM's signed byte (ErgoTransaction.scala:173, :383-392): versions 128 to 255 are below 2 as
  // signed, so the monotonic rule does not apply at them.
  const blockVersion = params.blockVersion;
  let maxInputHeight = 0;
  if (blockVersion >= 3) for (const b of deps.inputBoxes) if (b.creationHeight > maxInputHeight) maxInputHeight = b.creationHeight;
  for (let i = 0; i < tx.outputCandidates.length; i++) {
    const o = tx.outputCandidates[i]!;
    // The write is the JVM's `out.bytes` (tree version 1); a box it cannot write fails the transaction before the dust rule.
    let boxSize: number;
    try {
      boxSize = serializeBox({ ...o, txId: new Uint8Array(32), index: i }).length; // real index i is used; only txId is dummied — a real txId is also exactly 32 bytes, so boxSize is exact
    } catch (cause) {
      throw new TxValidationError(`output ${i} cannot be written at tree version 1`, 'output-not-serializable', { outputIndex: i, cause });
    }
    const scriptSize = o.ergoTreeBytes.length;
    // dust
    const minValue = BigInt(boxSize) * BigInt(params.minValuePerByte);
    if (o.value < minValue) throw new TxValidationError(`output ${i} value ${o.value} < min ${minValue}`, 'output-below-min-value', { outputIndex: i });
    // future height — SIGNED i32 compare (sigma-rust `creation_height as i32 > height as i32`)
    if ((o.creationHeight | 0) > (blockHeight | 0)) throw new TxValidationError(`output ${i} creationHeight ${o.creationHeight} > block ${blockHeight}`, 'creation-height-in-future', { outputIndex: i });
    // monotonic (post-v3): output height >= max input height
    if (o.creationHeight < maxInputHeight) throw new TxValidationError(`output ${i} creationHeight ${o.creationHeight} < max input height ${maxInputHeight}`, 'creation-height-below-max-input', { outputIndex: i });
    // negative (post-v1): the i32 sign bit set
    if (blockVersion !== 1 && (o.creationHeight | 0) < 0) throw new TxValidationError(`output ${i} creationHeight negative`, 'creation-height-negative', { outputIndex: i });
    // box / script size caps (4096)
    if (boxSize > MAX_BOX_SIZE) throw new TxValidationError(`output ${i} box size ${boxSize} > ${MAX_BOX_SIZE}`, 'box-size-exceeded', { outputIndex: i });
    if (scriptSize > MAX_SCRIPT_SIZE) throw new TxValidationError(`output ${i} script size ${scriptSize} > ${MAX_SCRIPT_SIZE}`, 'script-size-exceeded', { outputIndex: i });
  }

  // 5 — token conservation (txPositiveAssets rule 108 + extractAssets + verifyAssets, ErgoTransaction.scala:201-210, :403-405).
  const inTok = new Map<string, bigint>();
  for (let i = 0; i < deps.inputBoxes.length; i++) for (const t of deps.inputBoxes[i]!.tokens) {
    if (t.amount < 0n) {
      throw new TxValidationError(`input ${i} token ${hex(t.id)} amount ${t.amount} is negative`, 'token-amount-invalid', { inputIndex: i });
    }
    const next = (inTok.get(hex(t.id)) ?? 0n) + t.amount;
    if (next > I64_MAX) throw new TxValidationError(`input token ${hex(t.id)} amount overflows i64`, 'token-amount-invalid', { inputIndex: i });
    inTok.set(hex(t.id), next);
  }
  const outTok = new Map<string, bigint>();
  for (let i = 0; i < tx.outputCandidates.length; i++) for (const t of tx.outputCandidates[i]!.tokens) {
    const next = (outTok.get(hex(t.id)) ?? 0n) + t.amount;
    if (next > I64_MAX) throw new TxValidationError(`output token ${hex(t.id)} amount overflows i64`, 'token-amount-invalid', { outputIndex: i });
    outTok.set(hex(t.id), next);
  }
  const newTokenId = hex(tx.inputs[0]!.boxId);   // a minted token's id must equal the first input box id
  for (const [id, outAmt] of outTok) {
    const inAmt = inTok.get(id);
    if (inAmt === undefined) {
      if (id !== newTokenId || outAmt <= 0n) throw new TxValidationError(`minted token ${id} id != first input box id`, 'invalid-minted-token');
    } else if (outAmt > inAmt) {
      throw new TxValidationError(`token ${id} out ${outAmt} > in ${inAmt}`, 'token-not-conserved');
    }
  }
}

/** (totalTokenEntries, distinctTokenCount) across boxes. tx_context.rs count_tokens (:112-123). */
function countTokens(boxes: { tokens: { id: Uint8Array }[] }[]): { entries: number; distinct: number } {
  let entries = 0;
  const ids = new Set<string>();
  for (const b of boxes) for (const t of b.tokens) { entries++; ids.add(hex(t.id)); }
  return { entries, distinct: ids.size };
}

/** Per-tx init/structural cost in BLOCK-cost units. compute_tx_init_cost (tx_context.rs:126-145). */
function computeInitCost(tx: ErgoLikeTransaction, deps: StatefulDeps, params: ChainParameters): number {
  const structural = INTERPRETER_INIT_COST
    + tx.inputs.length * params.inputCost
    + tx.dataInputs.length * params.dataInputCost
    + tx.outputCandidates.length * params.outputCost;
  const inTok = countTokens(deps.inputBoxes);
  const outTok = countTokens(tx.outputCandidates);
  const tokenCost = (inTok.entries + outTok.entries + inTok.distinct + outTok.distinct) * params.tokenAccessCost;
  return structural + tokenCost;
}

/**
 * Check transaction structure and account for each input's verification cost
 * (ergo 6.0.8 ErgoTransaction.scala:115-161,356-459).
 *
 * Returns the cumulative block cost (`accumulatedCost + transaction cost`), as
 * the JVM's `ErgoTransaction.validateStateful` does (`ErgoTransaction.scala:356-364`).
 * `deps.accumulatedCost` defaults to 0 for a single transaction; block validation
 * threads the returned cost into the next transaction while keeping
 * `stateContext.parameters.maxBlockCost` at the block limit (`ErgoState.scala:140-157`).
 *
 * Cost model: `accumulatedCost` plus the per-tx init/structural cost (block units)
 * seeds a SINGLE cumulative BLOCK-cost accumulator (`runningBlock`). Each scripted input adds
 * `floor(reductionJit/10) + floor(cryptoJit/10)`: the reduction cost and
 * the sigma-verification (crypto) cost, each truncated to block cost
 * independently (JVM `Interpreter.scala:280-286`, `JitCost.toBlockCost`); a
 * storage-rent input adds `STORAGE_CONTRACT_COST` (50). After
 * each input `runningBlock > maxBlockCost` rejects. The reduction is
 * `reduceWith` (`@ergots/ergoscript`), the JVM's `Interpreter.fullReduction`:
 * it charges what the interpreter charges for a tree with a Deserialize node.
 * Its mid-reduction JIT ceiling is `(maxBlockCost - runningBlock) * 10`.
 * The crypto cost is `estimateCryptoCost` (`@ergots/ergoscript`).
 *
 * Errors surface UNWRAPPED: eval (`EvalError`, incl. `'cost-limit-exceeded'`)
 * and verify (`VerifyError`) errors propagate as-is; only the validator's own
 * structural verdicts are `TxValidationError`.
 */
export function validateStateful(tx: ErgoLikeTransaction, deps: StatefulDeps): number {
  // The voted block version is required; a caller without the types meets the TypeError here,
  // before any structural check. `params.blockVersion` carries the JVM's signed byte through.
  const blockVersion = signedBlockVersion(
    (deps.stateContext?.parameters as { blockVersion?: unknown } | undefined)?.blockVersion,
  );
  const accumulatedCost = resolveAccumulatedCost(deps.accumulatedCost);
  const activatedScriptVersion = activatedVersionOfBlock(blockVersion);
  const params: ChainParameters = {
    ...resolveParameters({ ...deps.stateContext.parameters, blockVersion }),
    blockVersion,
  };
  checkStructural(tx, deps, params);

  const { headers, genesisStateDigest, preHeader } = deps.stateContext;
  const maxBlockCost = params.maxBlockCost;   // block-cost budget (JVM ErgoLikeContext costLimit / 10)
  const msg = signingMessage(tx);
  const txId = blake2b256(msg);
  const outputs = tx.outputCandidates.map((c, i) => {
    const box = promoteCandidate(c, txId, i);
    box.retainedBytes = serializeBox(box);
    return box;
  });
  // Per-input context extensions (indexed by input position) for the v6
  // getVarFromInput method (SContext 101:12) — each input's spending-proof
  // extension. Without this the evaluator's ctx.inputExtensions is undefined and
  // getVarFromInput returns None → OptionGet throw → false-reject of any
  // cross-input getVarFromInput tx (caught on the testnet capstone walk, h=92847).
  const inputExtensions = tx.inputs.map((inp) => inp.spendingProof.contextExtension);

  // Seed the cumulative block-cost accumulator with prior block cost + per-tx init/structural
  // cost (ergo 6.0.8 ErgoTransaction.scala:394-400, Math.addExact). Reject if startBlock overflows
  // safe integers or exceeds maxBlockCost.
  const initBlock = computeInitCost(tx, deps, params);
  const startBlockBig = BigInt(accumulatedCost) + BigInt(initBlock);
  const startBlock = Number(startBlockBig);
  if (!Number.isSafeInteger(startBlock) || startBlock > maxBlockCost) {
    throw new TxValidationError(`init cost ${startBlockBig} > limit ${maxBlockCost}`, 'cost-limit-exceeded');
  }
  let runningBlock = startBlock;   // ONE cumulative BLOCK-cost accumulator across all inputs (JVM model)

  // Mirror ErgoTransaction.verifyInput (ErgoTransaction.scala:133) constructing ErgoContext
  // before verifier.verify (which includes the storage-rent branch and checkSoftForkCondition):
  // enforce ErgoLikeContext header-chain linkage and preHeader.parentId == headers[0].id once
  // before the per-input loop.
  checkContextHeaders(headers, preHeader);

  for (let i = 0; i < tx.inputs.length; i++) {
    const input = tx.inputs[i]!;
    const selfBox = deps.inputBoxes[i]!;
    const ergoTreeBytes = selfBox.ergoTreeBytes;
    const treeVersion = ergoTreeBytes.length > 0 ? (ergoTreeBytes[0]! & 0x07) : 0;
    const extension = input.spendingProof.contextExtension;
    const location = { inputIndex: i, boxId: input.boxId };

    // Storage-rent branch first (JVM ErgoInterpreter.verify :72-84). When it applies, its verdict is
    // final and the script is never parsed. False fails the input as a script reducing to false does
    // (verifyInput's txScriptValidation); true costs StorageContractCost, charged like a script cost
    // and checked against the limit (bsBlockTransactionsCost, ErgoTransaction.scala verifyInput).
    const rent = storageRentVerdict(
      selfBox, input.spendingProof.proofBytes, extension, tx.outputCandidates, preHeader.height, params.storageFeeFactor);
    if (rent !== null) {
      if (!rent) throw new TxValidationError(`input ${i} storage-rent verdict (checkExpiredBox) is false`, 'script-reduced-false', location);
      runningBlock += STORAGE_CONTRACT_COST;
      if (runningBlock > maxBlockCost) {
        throw new TxValidationError(`tx cost ${runningBlock} > limit ${maxBlockCost} at input ${i}`, 'cost-limit-exceeded', location);
      }
      continue;
    }

    // The box's tree under the box rules: the one its ingest parsed, checkType = true (ErgoTransaction.scala:138
    // evaluates box.ergoTree); on a cache miss one standalone parse, whose errors surface unwrapped.
    const tree = boxTreeOf(ergoTreeBytes);
    // The JVM's spend check, after the storage-rent branch and before the reduction
    // (Interpreter.scala:298-331, :362-365): an accept-unverified ends this input at no cost, no
    // reduction and no proof; a refusal throws `EvalError('tree-version-above-activated')`.
    if (checkSoftForkCondition(tree, activatedScriptVersion) === 'accept-unverified') {
      continue;
    }
    // An unparsed proposition — a size-flagged tree that degraded under the box rules (a soft-fork
    // failure, or rule 1001 on its root) — is permanently unevaluable: it has no constants and
    // reduceWith rejects it with EvalError('unparsed-ergotree') (Interpreter.scala:131-141), surfaced
    // unwrapped below. Thread empty constants so the union narrows past buildInputContext.
    // Cumulative limit: this input may consume only the remaining headroom; an overrun throws
    // EvalError 'cost-limit-exceeded' (unwrapped), matching validate()'s mid-tx limit firing.
    const remainingBlock = maxBlockCost - runningBlock;
    const jitCostLimit = Math.min(remainingBlock * JIT_COST_PER_BLOCK_COST, Number.MAX_SAFE_INTEGER);
    const ctx = buildInputContext({
      height: preHeader.height, selfBox, inputs: deps.inputBoxes, outputs, dataInputs: deps.dataInputBoxes,
      preHeader, headers, genesisStateDigest, extension,
      jitCostLimit, treeVersion,
      constants: isUnparsedTree(tree) ? [] : tree.constants,
      inputExtensions,
      activatedScriptVersion,
    });
    const result = reduceWith(tree, ctx);  // EvalError surfaces unwrapped (incl. cost-limit-exceeded + unparsed-ergotree)
    if (result.kind !== 'SigmaProp') {
      throw new TxValidationError(`input ${i} reduced to ${result.kind}, not SigmaProp`, 'non-sigmaprop-result', location);
    }
    // JVM block-cost model (Interpreter.scala:280-286; JitCost.toBlockCost = jit/10): the eval (reduction)
    // cost and the sigma-verification (crypto) cost are each truncated to block cost independently, then
    // accumulated. The per-input check below is load-bearing — without it the last input's crypto cost
    // would never trigger a reject (the cost-limit boundary case).
    runningBlock += Math.floor(ctx.jitCost / JIT_COST_PER_BLOCK_COST)
                  + Math.floor(estimateCryptoCost(result.value) / JIT_COST_PER_BLOCK_COST);
    if (runningBlock > maxBlockCost) {
      throw new TxValidationError(`tx cost ${runningBlock} > limit ${maxBlockCost} at input ${i}`, 'cost-limit-exceeded', location);
    }
    const ok = verifySignature(result.value, msg, input.spendingProof.proofBytes);  // VerifyError surfaces unwrapped
    if (!ok) throw new TxValidationError(`input ${i} script reduced to false`, 'script-reduced-false', location);
  }
  return runningBlock;
}
