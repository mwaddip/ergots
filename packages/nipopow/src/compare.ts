/**
 * compareProofs: KMZ17 §4.3 pairwise comparison (is_better_than).
 *
 * Returns true iff proof-a is strictly better than proof-b.
 *
 * Algorithm (JVM NipopowProof.scala:74 + NipopowAlgos.scala; ports sigma-rust
 * ergo-nipopow/src/nipopow_proof.rs + nipopow_algos.rs):
 *
 *   is_better_than(a, b):
 *     if !a.is_valid() && !b.is_valid() → false
 *     if !a.is_valid() || !b.is_valid() → a.is_valid()
 *     lca = lowest_common_ancestor(a.headers_chain(), b.headers_chain())
 *     if lca is None → false
 *     a_above = a.headers_chain().filter(h.height > lca.height)
 *     b_above = b.headers_chain().filter(h.height > lca.height)
 *     best_arg(a_above, a.m) > best_arg(b_above, a.m)
 *
 *   is_valid(proof):
 *     has_valid_connections(proof) && has_valid_heights(proof) &&
 *     has_valid_proofs(proof) && has_valid_difficulty_headers(proof)
 *     Fourth conjunct (JVM NipopowProof.scala:75) gates continuous-mode proofs
 *     against missing difficulty-recalculation headers.
 *
 *   best_arg(chain, m):
 *     // Level 0: all headers (size = chain.length)
 *     acc = [(0, chain.length)]
 *     level = 1
 *     loop:
 *       args = chain.filter(max_level_of(h) >= level)
 *       if args.length >= m:
 *         acc.unshift((level, args.length))   // prepend
 *         level += 1
 *       else:
 *         break
 *     max over acc of BigInt(2)^BigInt(level) * BigInt(count)
 *
 *   max_level_of(header):
 *     see ./level.ts (maxLevelOf) — shared with the prover. Genesis returns
 *     Number.MAX_SAFE_INTEGER; otherwise a signed level truncated toward
 *     zero (JVM Double.toInt semantics, NOT floor — see level.ts's doc for
 *     the exact formula and the -0 → 0 normalization).
 *
 * Reference: JVM ergo-core .../popow/NipopowProof.scala:is_better_than, is_valid
 *            JVM ergo-core .../popow/NipopowAlgos.scala:best_arg, max_level_of
 *            sigma-rust ergo-nipopow/src/nipopow_proof.rs (sigma-rust lacks the JVM's is_valid gate)
 *            sigma-rust ergo-nipopow/src/nipopow_algos.rs:best_arg, max_level_of
 */

import { parseProof, type NipopowProof } from './proof.ts';
import type { Header } from '@ergots/scorex';
import { hasValidConnections } from './connections.ts';
import { checkInterlinksProof } from './verifier.ts';
import { bytesEqual } from './bytes.ts';
import { maxLevelOf } from './level.ts';
import { hasValidDifficultyHeaders, resolveDifficultyParams, type DifficultyParams } from './difficulty.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Public entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compare two NiPoPoW proofs. Returns true iff proof-a is strictly better than
 * proof-b per KMZ17 §4.3.
 *
 * Parse failures throw ProofParseError (per facts/nipopow.md: do NOT return false).
 * Bad opts throw RangeError (caller-configuration defect, not a proof defect).
 */
export function compareProofs(a: Uint8Array, b: Uint8Array, opts: DifficultyParams = {}): boolean {
  // Resolve and validate params — throws RangeError on bad configuration.
  const { epochLength, useLastEpochs } = resolveDifficultyParams(opts);
  // Parse both — throws ProofParseError on malformed bytes.
  const proofA = parseProof(a);
  const proofB = parseProof(b);
  return isBetterThan(proofA, proofB, epochLength, useLastEpochs);
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal: is_better_than
// ─────────────────────────────────────────────────────────────────────────────

const I32_MAX = 0x7fffffff;

function isBetterThan(a: NipopowProof, b: NipopowProof, epochLength: number, useLastEpochs: number): boolean {
  try {
    const aValid = isValid(a, epochLength, useLastEpochs);
    const bValid = isValid(b, epochLength, useLastEpochs);

    // If neither is valid, neither is better.
    if (!aValid && !bValid) return false;
    // If only one is valid, the valid one is better.
    if (!aValid || !bValid) return aValid;

    // Both valid: find LCA then compare best_arg scores.
    const aChain = headersChain(a);
    const bChain = headersChain(b);

    const lca = lowestCommonAncestor(aChain, bChain);
    if (lca === null) return false;

    const lcaHeight = lca.height;
    const aAbove = aChain.filter(h => h.height > lcaHeight);
    const bAbove = bChain.filter(h => h.height > lcaHeight);

    const scoreA = bestArg(aAbove, a.m);
    const scoreB = bestArg(bAbove, a.m); // sigma-rust uses self.m (a.m) for both sides

    return compareBestArg(scoreA, scoreB) > 0;
  } catch {
    // Matches JVM NipopowProof.isBetterThan (NipopowProof.scala:53-67), which
    // catches Throwable (e.g. ArithmeticException on decoded nBits == 0) -> false.
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal: isValid (mirrors NipopowProof::is_valid)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mirrors JVM NipopowProof::is_valid (NipopowProof.scala:74-75):
 *   PoPowParams.isValid(m, k) && has_valid_connections() && has_valid_heights() &&
 *   has_valid_proofs() && has_valid_difficulty_headers()
 */
function isValid(proof: NipopowProof, epochLength: number, useLastEpochs: number): boolean {
  if (
    !Number.isInteger(proof.m) ||
    !Number.isInteger(proof.k) ||
    proof.m < 1 ||
    proof.k < 1 ||
    proof.m > I32_MAX ||
    proof.k > I32_MAX ||
    proof.m + proof.k > I32_MAX
  ) {
    return false;
  }
  if (!hasValidConnections(proof, useLastEpochs)) return false;
  if (!hasValidHeights(proof)) return false;
  for (const ph of [proof.suffixHead, ...proof.prefix]) {
    if (!checkInterlinksProof(ph)) return false;
  }
  // JVM isValid's fourth conjunct (NipopowProof.scala:75) — runs after the
  // heights check, preserving the ordered-scan precondition.
  return hasValidDifficultyHeaders(proof, epochLength, useLastEpochs);
}

function hasValidHeights(proof: NipopowProof): boolean {
  const chain = headersChain(proof);
  for (let i = 1; i < chain.length; i++) {
    if (chain[i]!.height <= chain[i - 1]!.height) return false;
  }
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal: headers_chain
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the flat header sequence: [...prefix headers, suffixHead, ...suffixTail].
 * Mirrors sigma-rust NipopowProof::headers_chain().
 */
function headersChain(proof: NipopowProof): Header[] {
  return [
    ...proof.prefix.map(p => p.header),
    proof.suffixHead.header,
    ...proof.suffixTail,
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal: lowest_common_ancestor
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find the last (highest-height) header that appears in both chains.
 *
 * Mirrors sigma-rust NipopowAlgos::lowest_common_ancestor:
 *   - If both chains are non-empty and their first elements differ → None
 *   - Otherwise collect headers that appear in both (preserving order from left)
 *   - Return the last common header
 *
 * Header equality is by id (32-byte array comparison).
 */
function lowestCommonAncestor(left: Header[], right: Header[]): Header | null {
  // If both non-empty and first elements differ, no common ancestor.
  if (left.length > 0 && right.length > 0) {
    if (!bytesEqual(left[0]!.id, right[0]!.id)) {
      return null;
    }
  }

  const common: Header[] = [];
  let rightIxStart = 0;

  for (const leftHeader of left) {
    for (let i = rightIxStart; i < right.length; i++) {
      if (bytesEqual(leftHeader.id, right[i]!.id)) {
        rightIxStart = i + 1;
        common.push(leftHeader);
        break;
      }
    }
  }

  return common.length > 0 ? common[common.length - 1]! : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal: best_arg
// ─────────────────────────────────────────────────────────────────────────────

interface BestArgScore {
  level: number;
  count: number;
}

/**
 * Exact comparison of `2^a.level * a.count` vs `2^b.level * b.count` without
 * allocating huge BigInts when a header reaches `Int.MaxValue` level (e.g.
 * hit == 0). Counts are bounded by JS safe integers (`< 2^53`), so any level
 * gap >= 53 immediately decides the larger score.
 */
function compareBestArg(a: BestArgScore, b: BestArgScore): number {
  if (a.count === 0 && b.count === 0) return 0;
  if (a.count === 0) return -1;
  if (b.count === 0) return 1;
  if (a.level === b.level) {
    return a.count < b.count ? -1 : a.count > b.count ? 1 : 0;
  }
  if (a.level > b.level) {
    const diff = a.level - b.level;
    if (diff >= 53) return 1;
    const lhs = BigInt(a.count) << BigInt(diff);
    const rhs = BigInt(b.count);
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }
  const diff = b.level - a.level;
  if (diff >= 53) return -1;
  const lhs = BigInt(a.count);
  const rhs = BigInt(b.count) << BigInt(diff);
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

/**
 * Compute the best-arg score for a chain of headers.
 *
 * KMZ17 §4.3 Algorithm 4:
 *   M ← {μ : |π↑μ{b:}| ≥ m} ∪ {0}
 *   return max_{μ∈M} {2^μ · |π↑μ{b:}|}
 *
 * Precomputes `maxLevelOf(h)` once per header and evaluates only the distinct
 * positive levels <= maxValidLevel (where count >= m), avoiding both redundant
 * Autolykos hashing and O(Int.MaxValue) loops / BigInt blowup if a header has
 * level Int.MaxValue.
 */
function bestArg(chain: Header[], m: number): BestArgScore {
  let best: BestArgScore = { level: 0, count: chain.length };

  // Evaluate maxLevelOf once per header (also preserves JVM evaluation of every
  // header on level=1, e.g. surfacing PowZeroTargetError if any header has nBits=0).
  const posLevels: number[] = [];
  for (const h of chain) {
    const lvl = maxLevelOf(h);
    if (lvl >= 1) posLevels.push(lvl);
  }

  if (posLevels.length < m) return best;

  posLevels.sort((a, b) => b - a);
  const maxValidLevel = posLevels[m - 1]!;

  for (let i = 0; i < posLevels.length; i++) {
    const lvl = posLevels[i]!;
    if (lvl > maxValidLevel) continue;
    // Wait until the last element of a tie run so `i + 1` is the full count of
    // headers with level >= lvl.
    if (i + 1 < posLevels.length && posLevels[i + 1] === lvl) continue;
    const candidate: BestArgScore = { level: lvl, count: i + 1 };
    if (compareBestArg(candidate, best) > 0) {
      best = candidate;
    }
  }

  return best;
}

// max_level_of, pow_hit, and bigintToF64 now live in level.ts — see the
// `maxLevelOf` import above.

