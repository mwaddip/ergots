/**
 * level.ts — shared superblock-level primitives.
 *
 * Extracted from compare.ts so the prover (provePrefix / updateInterlinks)
 * and the comparator (bestArg) consume the exact same maxLevelOf — see
 * facts/nipopow.md "Building blocks" for the public contract.
 *
 * JVM reference (canonical): NipopowAlgos.scala maxLevelOf; NipopowProof.scala
 * (level-0 filtering). Second reading: sigma-rust
 * ergo-nipopow/src/nipopow_algos.rs:best_arg, max_level_of;
 * ergo-chain-types/src/autolykos_pow_scheme.rs:pow_hit, max_level_of.
 */

import type { Header } from '@ergots/scorex';
import {
  decodeCompactBits,
  autolykosMessage,
  calcBigN,
  autolykosHitForMessage,
  int32BE,
  PowZeroTargetError,
} from '@ergots/scorex';

// secp256k1 curve order (constant — matches sigma-rust order_bigint())
export const ORDER = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');

// ─────────────────────────────────────────────────────────────────────────────
// max_level_of
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compute the maximum μ-level of a header.
 *
 * Truncates the float level toward zero — this is the primary, current
 * behavior, matching JVM `NipopowAlgos.scala maxLevelOf` (`Double.toInt`)
 * and the level-0 filtering in `NipopowProof.scala`. sigma-rust's
 * `max_level_of` also truncates (Rust's `as i32` cast from f64 truncates
 * toward zero, not floor) — `Math.floor` was never correct per either
 * reference; it was this package's own earlier implementation, since fixed.
 *
 *   - genesis (height == 1): return MAX (we use Number.MAX_SAFE_INTEGER to represent i32::MAX)
 *   - otherwise:
 *     required_target = (ORDER / decode_compact_bits(header.nBits)).toF64()
 *     real_target     = pow_hit(header).toF64()
 *     level           = trunc(ln(required_target)/ln(2) - ln(real_target)/ln(2))
 *                     = trunc(ln(required_target/real_target)/ln(2))
 *
 * The level is computed using the JVM's log2 formulation (natural log ratio),
 * NOT native f64 log2. JVM: NipopowAlgos.scala:166 computes log2(x) as
 * math.log(x) / math.log(2), which differs from Math.log2 at power-of-two
 * boundaries due to floating-point precision (e.g., ratio 32 gives 4.999...
 * via ln-ratio but 5.0 exactly via native log2). JVM is canonical for
 * consensus; verified against JVM prover vectors (SANTA fake-PoW chains
 * jvm-chain-32/64). Truncation toward zero (see the -0 → 0 normalization
 * below) matches JVM exactly.
 * Returns a signed number; may be negative if the hit exceeds the required
 * target.
 */
const I32_MAX = 0x7fffffff;
const I32_MIN = -0x80000000;

/**
 * JVM `Double.toInt` narrowing primitive conversion (JLS §5.1.3):
 *   NaN -> 0
 *   x <= Int.MinValue (-2^31) -> Int.MinValue
 *   x >= Int.MaxValue (2^31 - 1) -> Int.MaxValue
 *   otherwise trunc(x), normalizing -0 to +0.
 */
function doubleToJvmInt(x: number): number {
  if (Number.isNaN(x)) return 0;
  if (x >= I32_MAX) return I32_MAX;
  if (x <= I32_MIN) return I32_MIN;
  const truncated = Math.trunc(x);
  return truncated === 0 ? 0 : truncated;
}

export function maxLevelOf(header: Header): number {
  if (header.height === 1) {
    return Number.MAX_SAFE_INTEGER; // genesis: i32::MAX in sigma-rust
  }

  // JVM NipopowAlgos.maxLevelOf evaluates `q / decodeCompactBits(header.nBits)`
  // BEFORE `powScheme.powHit(header)`. On decoded === 0, JVM throws
  // ArithmeticException (divide by zero). Mirror that via PowZeroTargetError.
  const decoded = decodeCompactBits(header.nBits);
  if (decoded === 0n) {
    throw new PowZeroTargetError(
      `maxLevelOf: nBits=0x${(header.nBits >>> 0).toString(16)} decodes to 0`,
    );
  }

  const requiredTarget = ORDER / decoded; // BigInt integer division (may be < 0 if decoded < 0, or 0 if decoded > ORDER)
  const realHit = powHit(header);        // BigInt: Autolykos v2 hit

  // Convert to f64 (JS number) for log2 computation, matching JVM BigInt.doubleValue.
  const requiredF64 = bigintToF64(requiredTarget);
  const realF64 = bigintToF64(realHit);

  // JVM NipopowAlgos.scala:166 computes log2(x) as math.log(x) / math.log(2) —
  // NOT a native log2. Letting IEEE-754 log(0) = -Infinity and log(<0) = NaN
  // flow into doubleToJvmInt matches JVM Double.toInt on all boundary cases:
  //   - realHit == 0, requiredTarget > 0 -> +Infinity -> Int.MaxValue (0x7fffffff)
  //   - requiredTarget == 0, realHit > 0 -> -Infinity -> Int.MinValue (-0x80000000)
  //   - requiredTarget < 0 or (both == 0) -> NaN -> 0
  const LN2 = Math.log(2);
  const level = Math.log(requiredF64) / LN2 - Math.log(realF64) / LN2;
  return doubleToJvmInt(level);
}

// ─────────────────────────────────────────────────────────────────────────────
// pow_hit (Autolykos v2)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compute the Autolykos v2 pow_hit for a non-genesis v2 header.
 *
 * This is the same computation as verifyAutolykosV2 but returns the hit value
 * as a BigInt rather than comparing it to the target.
 *
 * Mirrors sigma-rust AutolykosPowScheme::pow_hit for version >= 2.
 *
 * For version 1 headers: sigma-rust uses pow_distance if present; we treat
 * v1 headers as having max hit (level effectively 0 or below) since we
 * cannot re-derive the v1 hit. The compareProofs caller should already
 * be working with v2 proofs for any real Ergo chain post-activation.
 */
export function powHit(header: Header): bigint {
  if (header.version === 1) {
    // Autolykos v1: pow_distance is stored in the solution.
    // If present, use it; otherwise return ORDER (max) to indicate level ~= 0.
    if (header.autolykosSolution.powDistance !== null) {
      return header.autolykosSolution.powDistance;
    }
    return ORDER; // fallback: no level contribution
  }

  const hit = autolykosHitForMessage(
    32,
    autolykosMessage(header),
    header.autolykosSolution.nonce,
    int32BE(header.height),
    calcBigN(header.version, header.height),
  );
  return hit;
}

// ─────────────────────────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────────────────────────

/** Convert a BigInt to a JS float64 (f64). Mirrors Rust's BigUint::to_f64(). */
function bigintToF64(v: bigint): number {
  if (v === 0n) return 0;
  // Use hex representation for precision; Number() on a BigInt also works
  // since JS coerces to f64. For large values, precision is lost at mantissa
  // boundaries — this matches Rust's BigUint::to_f64() behaviour (also lossy).
  return Number(v);
}
