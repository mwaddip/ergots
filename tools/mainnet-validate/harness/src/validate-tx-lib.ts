/**
 * Lib-mode per-tx validator (capstone false-reject walk). Replaces validate-tx's
 * oracle path: parse the tx with @ergots/transaction's own parseTransaction, build
 * StatefulDeps from the bundle (mirroring validate-tx's context), and run
 * validateStateful. Any throw is a false-reject finding -> HarnessError -> halt.
 */
import { parseTransaction, validateStateful, TxValidationError, blockVersionContext, DEFAULT_PARAMETERS } from '@ergots/transaction';
import type { StatefulDeps } from '@ergots/transaction';
import { parseSValue } from '@ergots/ergoscript';
import type { ErgoBox, PreHeader } from '@ergots/ergoscript';
import { ByteReader, deriveHeaderId } from '@ergots/scorex';
import type { Header } from '@ergots/scorex';
import type { BlockBundle, TxBundle } from './bundle-types.js';
import type { WalkerState } from './validate-block.js';
import { HarnessError } from './errors.js';

/**
 * Project a decoded Ergo node `Header` into the script-visible sigma `Header`
 * (`Header.toSigma`, Header.scala:162-179; `CHeader.apply`, CHeader.scala:133-137):
 * fresh object without retained input bytes, empty `unparsedBytes`, and `id`
 * derived via sigma-state canonical serialization.
 */
export function nodeHeaderToSigma(h: Header): Header {
  const sigma: Header = {
    version: h.version,
    id: new Uint8Array(32),
    parentId: h.parentId,
    adProofsRoot: h.adProofsRoot,
    stateRoot: h.stateRoot,
    transactionRoot: h.transactionRoot,
    timestamp: h.timestamp,
    nBits: h.nBits,
    height: h.height,
    extensionRoot: h.extensionRoot,
    autolykosSolution: h.autolykosSolution,
    votes: h.votes,
    unparsedBytes: new Uint8Array(0),
  };
  sigma.id = deriveHeaderId(sigma, { format: 'sigma' });
  return sigma;
}

/** Launch value of parameter 123 `BlockVersion` on each network
 *  (ergo `settings/LaunchParameters.scala:8-17`). A bundle with no
 *  `parameters` reads a block before the first epoch boundary carried the
 *  key, so the voted value is the launch value of the walk's network. */
const LAUNCH_BLOCK_VERSION: Record<'mainnet' | 'testnet', number> = {
  mainnet: 1,
  testnet: 4,
};

/** Pre-genesis state digests from ergo 6.0.8 mainnet.conf:33 and testnet.conf:82. */
const GENESIS_STATE_DIGEST_HEX = {
  mainnet: 'a5df145d41ab15a01e0cd3ffbab046f0d029e5412293072ad0f5827428589b9302',
  testnet: 'cb63aa99a3060f341781d8662b58bf18b9ad258db4fe88d09f8f71cb668cad4502',
};

/** A box from the UTXO set: read at tree version 1 with nothing set on the
 *  reader, as the JVM reads a UTXO box outside any version context
 *  (ergo `UtxoStateReader.scala:122-130`). The box's tree carries its own
 *  version in its header. */
function parseBox(bytes: Uint8Array): ErgoBox {
  const reader = new ByteReader(bytes);
  const sv = parseSValue({ tag: 'SBox' }, 1, reader, new Map());
  if (sv.kind !== 'Box') throw new Error(`parseSValue(SBox) returned kind=${sv.kind}`);
  return sv.value;
}

/** PreHeader from the current block's full header — mirrors validate-tx's preHeaderFromHeader. */
function preHeaderFrom(h: Header): PreHeader {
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

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const hex = (b: Uint8Array) => { let s = ''; for (const x of b) s += x.toString(16).padStart(2, '0'); return s; };

/**
 * Build StatefulDeps for the tx in block H.
 *
 * Index zero supplies the pre-header. The next nine entries supply
 * `CONTEXT.headers` (ergo 6.0.8 ErgoStateContext.scala:89-93,252).
 * `parameters.maxBlockCost` is the block's full cost limit and
 * `accumulatedCost` is the block cost accumulated by preceding transactions
 * (ErgoTransaction.scala:135,356-398).
 */
export function buildStatefulDeps(
  tx: TxBundle, block: BlockBundle, state: WalkerState, accumulatedCost: number,
): StatefulDeps {
  const inputBoxes = tx.inputs.map((i) => parseBox(i.spentBoxBytes));
  const dataInputBoxes = tx.dataInputBoxes.map((b) => parseBox(b));
  const currentHeader = state.rollingHeaders[0]!;
  const preceding = state.rollingHeaders.slice(1, 10).map(nodeHeaderToSigma);
  const params = block.parameters;
  // The voted block version drives the activated script version and the
  // height rules in `validateStateful`. The bundle's `parameters.blockVersion`
  // is the ergo node's voted value (parameter 123); below the first epoch
  // boundary it is the network's launch value, which the assembler supplied.
  // A bundle without parameters falls through to the launch value of the
  // walk's network.
  const blockVersion = params !== null && params !== undefined
    ? params.blockVersion
    : LAUNCH_BLOCK_VERSION[state.network];
  const maxBlockCost = params?.maxBlockCost ?? DEFAULT_PARAMETERS.maxBlockCost;
  return {
    inputBoxes,
    dataInputBoxes,
    accumulatedCost,
    stateContext: {
      headers: preceding,
      genesisStateDigest: new Uint8Array(Buffer.from(GENESIS_STATE_DIGEST_HEX[state.network], 'hex')),
      preHeader: preHeaderFrom(currentHeader),
      parameters: { maxBlockCost, blockVersion },
    },
  };
}

/**
 * Lib-mode transaction validation returns the cumulative block cost
 * (`accumulatedCost + tx cost`). The caller threads it into the next
 * transaction (ergo v6.0.8, ErgoState.scala:140-157 and
 * ErgoTransaction.scala:356-358).
 *
 * Any throw from buildStatefulDeps, parseTransaction, or validateStateful is
 * wrapped as HarnessError so the walk loop always receives a structured halt
 * (never a raw error).
 */
export function validateTxLib(
  tx: TxBundle, block: BlockBundle, state: WalkerState, txIndex: number, accumulatedCost: number,
): number {
  // The mainnet walk begins transaction checks once it has a parent header.
  if (state.rollingHeaders.length <= 1) return accumulatedCost;

  if (tx.txBytes === undefined) {
    throw new HarnessError('lib-validate', 'lib-tx-bytes-missing',
      `TxBundle.txBytes missing at tx ${txIndex}: the assembler must attach it in lib-mode`,
      { txIndex });
  }

  let parsed;
  try {
    // Parse under the section's own context (ergo `BlockTransactions.scala:184-202`):
    // from block version 4 it is (blockVersion - 1, blockVersion - 1); below,
    // (1, 1). The context pair is what the JVM enters around the section's
    // transactions.
    parsed = parseTransaction(tx.txBytes, blockVersionContext(block.sectionBlockVersion, block.blockId));
  } catch (err) {
    throw new HarnessError('lib-validate', 'lib-parse-failed',
      `parseTransaction failed at tx ${txIndex}: ${msg(err)}`,
      { txIndex, txId: hex(tx.txId) });
  }

  let deps: StatefulDeps;
  try {
    deps = buildStatefulDeps(tx, block, state, accumulatedCost);
  } catch (err) {
    throw new HarnessError('lib-validate', 'lib-deps-failed',
      `buildStatefulDeps failed at tx ${txIndex}: ${msg(err)}`,
      { txIndex, txId: hex(tx.txId) });
  }

  try {
    return validateStateful(parsed, deps);
  } catch (err) {
    const code = err instanceof TxValidationError ? err.code
      : err instanceof Error ? err.constructor.name : 'unknown';
    throw new HarnessError('lib-validate', 'lib-validate-rejected',
      `validateStateful rejected on-chain tx ${txIndex} [${code}]: ${msg(err)}`,
      { txIndex, txId: hex(tx.txId) });
  }
}
