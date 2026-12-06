import type { Header } from '@ergots/scorex';
import type { ErgoBox, ContextExtension, SValue, PreHeader } from '@ergots/ergoscript';
import { makeContext } from '@ergots/ergoscript';
import type { ErgoBoxCandidate } from './types';

/** sigma-rust JitCost is 10x block cost (validate-tx.ts). */
export const JIT_COST_PER_BLOCK_COST = 10;

/**
 * Project a confirmed header to the fields of the script's pre-header
 * (ergo 6.0.8 ErgoStateContext.scala:89-90 and PreHeader.scala:38-46).
 */
export function preHeaderFromHeader(h: Header): PreHeader {
  return {
    version: h.version,
    parentId: h.parentId,
    timestamp: BigInt(h.timestamp),
    nBits: h.nBits,
    height: h.height,
    minerPk: h.autolykosSolution.minerPk,
    votes: h.votes,
  };
}

/**
 * Promote an output candidate to a full `ErgoBox` by assigning the
 * transaction reference (`txId` + `index`). Used to build `ctx.outputs`
 * for per-input context construction.
 *
 * The box id is derived downstream from these two fields; the other
 * candidate fields are preserved verbatim.
 */
export function promoteCandidate(c: ErgoBoxCandidate, txId: Uint8Array, index: number): ErgoBox {
  return {
    value: c.value,
    ergoTreeBytes: c.ergoTreeBytes,
    creationHeight: c.creationHeight,
    tokens: c.tokens,
    registers: c.registers,
    txId,
    index,
  };
}

/**
 * Build the per-input context with the supplied script headers
 * (ergo 6.0.8 ErgoContext.scala:17-19, sigma-state 6.0.7 ErgoLikeContext.scala:169-171).
 * The previous state digest comes from the newest header or from genesis
 * (ErgoStateContext.scala:97-101, ErgoInterpreter.scala:103-106).
 */
export function buildInputContext(args: {
  height: number;
  selfBox: ErgoBox;
  inputs: ErgoBox[];
  outputs: ErgoBox[];
  dataInputs: ErgoBox[];
  preHeader: PreHeader;
  headers: Header[];
  genesisStateDigest: Uint8Array;
  extension: ContextExtension;
  jitCostLimit: number;
  treeVersion: number;
  constants: SValue[];
  /** Per-input context extensions, indexed by input position. Consumed by the
   *  v6 `getVarFromInput` (SContext 101:12), which reads
   *  `ctx.inputExtensions[inputIdx]`. `inputExtensions[selfIndex]` ≡ `extension`. */
  inputExtensions: ContextExtension[];
  /** The JVM's `ErgoLikeContext.activatedScriptVersion`, a signed byte; the pair's first half the
   *  reduction runs under (sigma/VersionContext.scala:17). `validateStateful` sets it from
   *  `activatedVersionOfBlock(parameters.blockVersion)`. */
  activatedScriptVersion: number;
}) {
  return makeContext({
    height: args.height,
    selfBox: args.selfBox,
    inputs: args.inputs,
    outputs: args.outputs,
    dataInputs: args.dataInputs,
    preHeader: args.preHeader,
    headers: args.headers,
    lastBlockUtxoRootHash: {
      digest: args.headers[0]?.stateRoot ?? args.genesisStateDigest,
      treeFlags: 0b00000111,
      keyLength: 32,
      valueLengthOpt: null,
    },
    extension: args.extension,
    inputExtensions: args.inputExtensions,
    jitCostLimit: args.jitCostLimit,
    treeVersion: args.treeVersion,
    constants: args.constants,
    activatedScriptVersion: args.activatedScriptVersion,
  });
}
