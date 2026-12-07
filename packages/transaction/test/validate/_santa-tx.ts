/**
 * Loader for SANTA `santa-transaction/v1` vectors (JVM-blessed `validateStateful` verdicts and
 * block costs). `loadSantaTxEntries` reads a file under test/fixtures/conformance/;
 * `santaTxInputs` builds the ergots deps from an entry object (inline or loaded). Test-only;
 * never imported by src/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ByteReader, deriveHeaderId, parseHeader, type Header } from '@ergots/scorex';
import { parseSValue } from '@ergots/ergoscript';
import type { ErgoBox } from '@ergots/ergoscript';

import { parseTransaction, blockVersionContext } from '../../src/index.ts';
import type { ChainParameters, ErgoLikeTransaction, StatefulDeps } from '../../src/index.ts';
import { hexToBytes, TESTNET_GENESIS_STATE_DIGEST } from '../_helpers';

export interface SantaTxEntry {
  name: string;
  tx_bytes_hex: string;
  input_boxes_hex: string[];
  data_input_boxes_hex: string[];
  headers_hex: string[];
  preHeader: { version: number; parentId: string; timestamp: string; nBits: number; height: number; minerPk: string; votes: string };
  /** The entry's chain parameters. `blockVersion` is set by SANTA on entries that pin a voted
   *  version apart from the pre-header's; otherwise SANTA's engine falls back to the pre-header's
   *  version, as `santaTxInputs` does. */
  parameters: Omit<ChainParameters, 'blockVersion'> & { blockVersion?: number };
  /** The JVM's verdict: an accept carries its block cost, a reject the oracle's reason. */
  expected: { valid: boolean; cost: number | null; reason: string | null };
}

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'conformance');

export function loadSantaTxEntries(file: string): SantaTxEntry[] {
  return (JSON.parse(fs.readFileSync(path.join(fixtureDir, file), 'utf8')) as { entries: SantaTxEntry[] }).entries;
}

/** A UTXO box is read outside any version context (ergo UtxoStateReader.scala:122-130): tree
 *  version 1, no activated version on the reader. */
function parseBox(h: string): ErgoBox {
  const sv = parseSValue({ tag: 'SBox' }, 1, new ByteReader(hexToBytes(h)), new Map());
  if (sv.kind !== 'Box') throw new Error(`parseSValue kind=${sv.kind}, expected Box`);
  return sv.value;
}

const SECP256K1_PRIME = (1n << 256n) - (1n << 32n) - 977n;
const SECP256K1_SQRT_EXP = (SECP256K1_PRIME + 1n) / 4n;

/**
 * Decode and normalize a 33-byte secp256k1 header key matching Ergo node
 * `AutolykosSolution.scala:78-84,102-105` and `@ergots/nipopow`'s `parseNodeHeaderFromReader`.
 */
export function decodeNodeHeaderPoint(bytes: Uint8Array, field: 'minerPk' | 'powOnetimePk'): Uint8Array {
  const tag = bytes[0];
  if (tag === 0) return new Uint8Array(bytes.length);
  if (tag !== 2 && tag !== 3) {
    throw new Error(`${field}: invalid compressed point tag ${tag}`);
  }
  let x = 0n;
  for (const byte of bytes.subarray(1)) {
    x = (x << 8n) | BigInt(byte);
  }
  if (x >= SECP256K1_PRIME) {
    throw new Error(`${field}: x coordinate is outside the secp256k1 field`);
  }
  const rhs = (x * x * x + 7n) % SECP256K1_PRIME;
  let y = 1n;
  let power = rhs;
  for (let exp = SECP256K1_SQRT_EXP; exp > 0n; exp >>= 1n) {
    if ((exp & 1n) === 1n) y = (y * power) % SECP256K1_PRIME;
    power = (power * power) % SECP256K1_PRIME;
  }
  if ((y * y) % SECP256K1_PRIME !== rhs) {
    throw new Error(`${field}: compressed point is outside the secp256k1 curve`);
  }
  return bytes;
}

/** Parse a node-serialized header from `headers_hex` using Ergo node format, point decoding, and canonical node ID. */
export function parseNodeHeader(h: string): Header {
  const header = parseHeader(new ByteReader(hexToBytes(h)), {
    format: 'node',
    validatePoint: decodeNodeHeaderPoint,
  });
  header.id = deriveHeaderId(header, { format: 'node' });
  return header;
}

/**
 * Project a decoded Ergo node `Header` into the script-visible sigma `Header`
 * (`Header.toSigma`, Header.scala:162-179; `CHeader.apply`, CHeader.scala:133-137):
 * fresh object without retained bytes, empty `unparsedBytes`, and `id` derived via
 * sigma-state canonical serialization.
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

/** The entry's transaction and `validateStateful` deps. The transaction is parsed under
 *  `blockVersionContext(e.parameters.blockVersion ?? e.preHeader.version)`, as SANTA's engine
 *  does and the runner's transaction arm does. `headers_hex` entries are decoded with the Ergo
 *  node header codec, `preHeader.parentId` is derived from `nodeHeaders[0].id` (or 32 zero bytes
 *  when empty, matching `TxEngine.scala:132-135`), and `stateContext.headers` carries the
 *  `Header.toSigma` projections. An override replaces the entry's own parameters
 *  (for `maxBlockCost` boundary pairs); when it carries no `blockVersion` the entry's one is
 *  threaded through. */
export function santaTxInputs(
  e: SantaTxEntry,
  parameters?: Partial<ChainParameters>,
): { tx: ErgoLikeTransaction; deps: StatefulDeps } {
  const ph = e.preHeader;
  const bv = e.parameters.blockVersion ?? ph.version;
  const effective: ChainParameters = parameters === undefined
    ? { ...e.parameters, blockVersion: bv }
    : { ...e.parameters, ...parameters, blockVersion: parameters.blockVersion ?? bv };
  const nodeHeaders = e.headers_hex.map(parseNodeHeader);
  const parentId = nodeHeaders.length > 0 ? nodeHeaders[0]!.id : new Uint8Array(32);
  return {
    tx: parseTransaction(hexToBytes(e.tx_bytes_hex), blockVersionContext(bv)),
    deps: {
      inputBoxes: e.input_boxes_hex.map(parseBox),
      dataInputBoxes: e.data_input_boxes_hex.map(parseBox),
      stateContext: {
        headers: nodeHeaders.map(nodeHeaderToSigma),
        genesisStateDigest: TESTNET_GENESIS_STATE_DIGEST,
        preHeader: {
          version: ph.version, parentId, timestamp: BigInt(ph.timestamp),
          nBits: ph.nBits, height: ph.height, minerPk: hexToBytes(ph.minerPk), votes: hexToBytes(ph.votes),
        },
        parameters: effective,
      },
    },
  };
}
