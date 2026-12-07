/**
 * NiPoPoW proof construction — /prover subpath entry.
 *
 * Ergo v6.0.8 references: NipopowAlgos.scala:133-162 for the in-memory
 * prover and NipopowProverWithDbAlgs.scala:25-112 for the reader-based walk.
 */
import type { Header } from '@ergots/scorex';
import type { PoPowHeader } from './popow-header.ts';
import type { NipopowProof } from './proof.ts';
import { maxLevelOf } from './level.ts';
import { ProofBuildError } from './errors.ts';
import { bytesEqual } from './bytes.ts';
import { heightsForNextRecalculation, resolveDifficultyParams } from './difficulty.ts';

export type PoPowParams = {
  m: number;
  k: number;
  /** Build a continuous-mode proof (difficulty-recalculation headers injected into the prefix). Default false. */
  continuous?: boolean;
  /** Effective difficulty epoch length; default EPOCH_LENGTH_MAINNET = 128. RangeError on invalid. */
  epochLength?: number;
  /** chainSettings.useLastEpochs; default USE_LAST_EPOCHS_MAINNET = 8. RangeError on invalid. */
  useLastEpochs?: number;
};

/**
 * Difficulty-recalculation heights the prover must inject into the prefix:
 * heightsForNextRecalculation gated to h < suffixHeadHeight (strict — JVM
 * NipopowProverWithDbAlgs.scala:97). No h > 0 gate: no chain has a header at
 * height <= 0, so lookup misses and the silent-skip rule applies, matching
 * the JVM's popowHeader(height).foreach.
 */
function neededPrefixHeights(
  suffixHeadHeight: number,
  epochLength: number,
  useLastEpochs: number,
): number[] {
  return heightsForNextRecalculation(suffixHeadHeight, epochLength, useLastEpochs).filter(
    h => h < suffixHeadHeight,
  );
}

const I32_MAX = 0x7fffffff;

export function prove(chain: PoPowHeader[], params: PoPowParams): NipopowProof {
  const { m, k } = params;
  if (!Number.isInteger(m) || m < 1 || m > I32_MAX) {
    throw new ProofBuildError(`m must be an integer in [1, ${I32_MAX}], got ${m}`, 'invalid-m');
  }
  if (!Number.isInteger(k) || k < 1 || k > I32_MAX) {
    throw new ProofBuildError(`k must be an integer in [1, ${I32_MAX}], got ${k}`, 'invalid-k');
  }
  if (m + k > I32_MAX) {
    throw new ProofBuildError(`m + k must be <= ${I32_MAX}, got ${m + k}`, 'invalid-mk');
  }
  const continuous = params.continuous ?? false;
  const { epochLength, useLastEpochs } = resolveDifficultyParams(params);
  if (chain.length < m + k) {
    throw new ProofBuildError(`cannot prove chain of size ${chain.length} < m+k=${m + k}`, 'chain-too-short');
  }
  if (chain[0]!.header.height !== 1) {
    throw new ProofBuildError('cannot prove a chain not anchored at genesis (height 1)', 'non-anchored-chain');
  }

  const suffix = chain.slice(chain.length - k);
  const suffixHead = suffix[0]!;
  const suffixTail: Header[] = suffix.slice(1).map(p => p.header);
  const preSuffix = chain.slice(0, chain.length - k);
  const maxLevel = preSuffix[preSuffix.length - 1]!.interlinks.length - 1;

  // JVM provePrefix (tail-recursive there; iterative here): walk levels from
  // maxLevel down to 0, collecting C[:-k]{B:}↑µ and narrowing the anchor to
  // the m-th-from-last entry whenever a level yields more than m headers.
  const acc: PoPowHeader[] = [];
  let anchor = chain[0]!;
  for (let level = maxLevel; level >= 0; level--) {
    const subChain = preSuffix.filter(
      p => maxLevelOf(p.header) >= level && p.header.height >= anchor.header.height,
    );
    if (m < subChain.length) anchor = subChain[subChain.length - m]!;
    acc.push(...subChain);
  }

  // distinct (by header id) + sort by height.
  const prefix: PoPowHeader[] = [];
  for (const p of acc) {
    if (!prefix.some(q => bytesEqual(q.header.id, p.header.id))) prefix.push(p);
  }
  prefix.sort((a, b) => a.header.height - b.header.height);

  // Continuous mode: inject difficulty-recalculation headers. Deliberate
  // divergence from JVM NipopowAlgos.prove, which stamps params.continuous
  // without injecting (NipopowAlgos.scala:161) — its doc comment labels it
  // "Paper-like code used in tests only" (NipopowAlgos.scala:131) — and so
  // emits proofs its own verifier rejects. Both ergots provers inject the
  // identical set; see facts/nipopow.md.
  if (continuous) {
    for (const h of neededPrefixHeights(suffixHead.header.height, epochLength, useLastEpochs)) {
      const candidate = preSuffix.find(p => p.header.height === h);
      if (candidate === undefined) continue; // absent from chain: silent skip, mirrors reader path
      if (!prefix.some(q => bytesEqual(q.header.id, candidate.header.id))) prefix.push(candidate);
    }
    prefix.sort((a, b) => a.header.height - b.header.height);
  }

  return { m, k, prefix, suffixHead, suffixTail, continuous };
}

// ── proveWithReader — JVM NipopowProverWithDbAlgs.prove port ────────────────
//
// Demand-loaded counterpart to prove(): walks the interlink graph backward
// from suffixHead through a caller-supplied PopowHeaderReader instead of
// scanning an in-memory chain array. This is the PRODUCTION prover — the
// JVM node's live proof-serving path (PopowProcessor.scala's popowProof,
// backing the GET /nipopow/proof/{m}/{k} REST endpoint) calls
// NipopowProverWithDbAlgs.prove directly, whereas prove() above ports
// NipopowAlgos.prove, which the JVM's own source marks "Paper-like code
// used in tests only" (NipopowAlgos.scala:131). The two are NOT
// byte-identical in general: on any real chain (roughly half of all blocks
// are level 0 per KMZ17) they diverge systematically, because this walk has
// no interlink position representing "level 0" at all. They DO coincide on
// fake-PoW synthetic chains such as the SANTA fixtures (verified
// level-0-free). See facts/nipopow.md (`proveWithReader`) for the contract.
// Header loads are O(m + k + m·log N), not O(N).
//
// Ergo v6.0.8 reference: NipopowProverWithDbAlgs.scala:25-112.

export interface PopowHeaderReader {
  headersHeight(): Promise<number>;
  popowHeaderById(id: Uint8Array): Promise<PoPowHeader | null>;
  popowHeaderAtHeight(height: number): Promise<PoPowHeader | null>;
  lastHeaders(n: number): Promise<Header[]>;
  bestHeadersAfter(header: Header, n: number): Promise<Header[]>;
}

/** interlinks.tail reversed with level indices — JVM linksWithIndexes. */
function linksWithIndexes(ph: PoPowHeader): [Uint8Array, number][] {
  return ph.interlinks.slice(1).reverse().map((id, i) => [id, i] as [Uint8Array, number]);
}

function previousHeaderIdAtLevel(level: number, ph: PoPowHeader): Uint8Array | null {
  const found = linksWithIndexes(ph).find(([, i]) => i === level);
  return found ? found[0] : null;
}

async function requirePopowById(reader: PopowHeaderReader, id: Uint8Array): Promise<PoPowHeader> {
  const ph = await reader.popowHeaderById(id);
  if (ph === null) {
    throw new ProofBuildError('reader returned null for a required popow header (by id)', 'missing-popow-header');
  }
  return ph;
}

function bytesToHexKey(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/**
 * Compute a NiPoPoW proof by demand-loading headers through `reader`, instead
 * of scanning an in-memory chain (contrast `prove`). If `headerId` is given,
 * the result is anchored at that header (it becomes `suffixHead`) rather than
 * the reader's tip. On a level-0-free chain (e.g. the SANTA fixtures) this
 * equals `prove()` on the chain truncated just past that header; in general
 * (any real chain) the prefix is this walk's own selection, not `prove()`'s
 * — see facts/nipopow.md "proveWithReader(reader, params, headerId?)" for
 * the full contract.
 */
export async function proveWithReader(
  reader: PopowHeaderReader,
  params: PoPowParams,
  headerId?: Uint8Array,
): Promise<NipopowProof> {
  const { m, k } = params;
  if (!Number.isInteger(m) || m < 1 || m > I32_MAX) {
    throw new ProofBuildError(`m must be an integer in [1, ${I32_MAX}], got ${m}`, 'invalid-m');
  }
  if (!Number.isInteger(k) || k < 1 || k > I32_MAX) {
    throw new ProofBuildError(`k must be an integer in [1, ${I32_MAX}], got ${k}`, 'invalid-k');
  }
  if (m + k > I32_MAX) {
    throw new ProofBuildError(`m + k must be <= ${I32_MAX}, got ${m + k}`, 'invalid-mk');
  }
  const continuous = params.continuous ?? false;
  const { epochLength, useLastEpochs } = resolveDifficultyParams(params);
  const height = await reader.headersHeight();
  if (height < m + k) {
    throw new ProofBuildError(`cannot prove chain of height ${height} < m+k=${m + k}`, 'chain-too-short');
  }

  // Suffix selection (JVM: headerIdOpt match).
  let suffixHead: PoPowHeader;
  let suffixTail: Header[];
  if (headerId !== undefined) {
    suffixHead = await requirePopowById(reader, headerId);
    suffixTail = await reader.bestHeadersAfter(suffixHead.header, k - 1);
  } else {
    const suffix = await reader.lastHeaders(k);
    if (suffix.length < k) {
      throw new ProofBuildError(`reader returned ${suffix.length} < k=${k} last headers`, 'chain-too-short');
    }
    suffixHead = await requirePopowById(reader, suffix[0]!.id);
    suffixTail = suffix.slice(1);
  }

  // collectLevel: follow same-level back-pointers until below the anchor.
  async function collectLevel(startId: Uint8Array, level: number, anchoringHeight: number): Promise<PoPowHeader[]> {
    const acc: PoPowHeader[] = [];
    let nextId: Uint8Array | null = startId;
    let prevHeight = Number.POSITIVE_INFINITY;
    while (nextId !== null) {
      const ph = await requirePopowById(reader, nextId);
      if (!Number.isFinite(ph.header.height) || !(ph.header.height < prevHeight)) {
        throw new ProofBuildError(
          `non-decreasing header height ${ph.header.height} after ${prevHeight} at level ${level}`,
          'cyclic-reader',
        );
      }
      prevHeight = ph.header.height;
      if (ph.header.height < anchoringHeight) break;
      acc.push(ph);
      nextId = previousHeaderIdAtLevel(level, ph);
    }
    acc.reverse();
    return acc;
  }

  // provePrefix: fold levels from highest (JVM foldRight over linksWithIndexes).
  const collected = new Map<string, PoPowHeader>(); // key: hex id
  const levels = linksWithIndexes(suffixHead);
  let anchoringHeight = 1; // genesisHeight
  for (let j = levels.length - 1; j >= 0; j--) {
    const [pointerId, levelIdx] = levels[j]!;
    const levelHeaders = await collectLevel(pointerId, levelIdx, anchoringHeight);
    for (const ph of levelHeaders) collected.set(bytesToHexKey(ph.header.id), ph);
    if (m < levelHeaders.length) {
      anchoringHeight = levelHeaders[levelHeaders.length - m]!.header.height;
    }
  }

  // Genesis always seeded; dedupe by height (JVM storedHeights).
  const genesis = await reader.popowHeaderAtHeight(1);
  if (genesis === null) {
    throw new ProofBuildError('reader returned null for genesis (height 1)', 'missing-popow-header');
  }
  const byHeight = new Map<number, PoPowHeader>();
  byHeight.set(1, genesis);
  if (continuous) {
    // JVM NipopowProverWithDbAlgs.scala:92-104: difficulty headers enter
    // storedHeights before the walk selection, so they take precedence in
    // the by-height dedupe. A null (reader lacks the height) is silently
    // skipped — Option.foreach semantics; the resulting proof fails
    // verification downstream exactly as the JVM's would.
    for (const h of neededPrefixHeights(suffixHead.header.height, epochLength, useLastEpochs)) {
      if (byHeight.has(h)) continue;
      const ph = await reader.popowHeaderAtHeight(h);
      if (ph !== null) byHeight.set(h, ph);
    }
  }
  for (const ph of collected.values()) {
    if (!byHeight.has(ph.header.height)) byHeight.set(ph.header.height, ph);
  }
  const prefix = [...byHeight.values()].sort((a, b) => a.header.height - b.header.height);

  return { m, k, prefix, suffixHead, suffixTail, continuous };
}

// ── /prover subpath surface ──────────────────────────────────────────────────
export { updateInterlinks, unpackInterlinks, proofForInterlinkVector, makePopowHeader } from './interlinks.ts';
export {
  INTERLINK_VECTOR_PREFIX, packInterlinks, MerkleTree, buildExtensionTree,
  type ExtensionKV, type BatchMerkleProof,
} from './merkle.ts';
export { maxLevelOf } from './level.ts';
export { ProofBuildError } from './errors.ts';
export type { PoPowHeader } from './popow-header.ts';
export type { NipopowProof } from './proof.ts';
