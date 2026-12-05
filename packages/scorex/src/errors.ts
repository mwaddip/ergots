/**
 * @ergots/scorex -- wire-codec error class.
 *
 * Thrown by ByteReader on malformed bytes (truncation, VLQ overflow, etc.).
 * Carries a structural `code: string` matching a fixed enum of reasons for
 * programmatic dispatch (instanceof + .code).
 *
 * Error codes:
 *   'truncated'          -- readU8 / readBytes / readFixed beyond end of buffer.
 *                           Also thrown by readBool/readOption for an out-of-range
 *                           tag byte (a future minor revision may add 'malformed-value'
 *                           for those cases; see facts/scorex.md known limitations).
 *   'vlq-overflow'       -- VLQ continuation bit set on byte 10 (>64-bit integer), or
 *                           decoded value exceeds the declared range (e.g. readVlqU32).
 *   'slice-out-of-bounds' -- slice(start, end) arguments violate [0, buf.length] bounds.
 *   'array-too-large'    -- readArray decoded length exceeds MAX_ARRAY_LENGTH (1 << 24).
 *   'max-tree-depth-exceeded' -- enterDepth() would push the recursion level past
 *                           maxTreeDepth (default 110). Faithful port of the JVM
 *                           DeserializeCallDepthExceeded thrown by
 *                           CoreByteReader.level_= (SigmaConstants.MaxTreeDepth = 110).
 *   'position-limit-exceeded' -- a consuming read begins past positionLimit (strict >).
 *                           Entry check fired once per logical primitive (readU8 /
 *                           readBytes / readVlqBigInt; everything else inherits through
 *                           them). JVM analogue: CheckPositionLimit, validation rule 1014
 *                           (ValidationRules.scala:169-189; CoreByteReader.scala:25-27).
 *   'value-out-of-range' -- a well-formed integer/BigInt field exceeds its consensus
 *                           range: header height > 2^31-1 (JVM getUInt().toIntExact),
 *                           or v1 powDistance >= 2^255 (toSignedBigIntValueExact,
 *                           fitsIn256Bits). Distinct from 'vlq-overflow' (malformed/
 *                           over-long VLQ encoding).
 *   'position-out-of-range' -- set position / readBytes given a position or length
 *                           outside the buffer (JVM position_= / getBytes with a
 *                           negative size).
 */
export class ReaderError extends Error {
   constructor(message: string, public readonly code: 'truncated' | 'vlq-overflow' | 'slice-out-of-bounds' | 'array-too-large' | 'max-tree-depth-exceeded' | 'position-limit-exceeded' | 'value-out-of-range' | 'position-out-of-range' | 'arity-out-of-range' | 'count-out-of-range') {
    super(message);
    this.name = 'ReaderError';
  }
}

/**
 * Thrown by verifyAutolykosV2 when called on a v1 (Autolykos v1) header.
 *
 * Autolykos v1 verification is not implemented — sigma-rust itself returns
 * Err(AutolykosPowSchemeError::Unsupported) for v1 headers
 * (autolykos_pow_scheme.rs:322-324). Real Ergo nodes (incl. ergo-node-rust)
 * skip v1 PoW verification structurally; this throw exists for callers that
 * mistakenly hand a v1 Header to verifyAutolykosV2 directly.
 */
export class AutolykosV1NotSupportedError extends Error {
  readonly code = 'autolykos-v1-not-supported' as const;
  constructor(message?: string) {
    super(message ?? 'Autolykos v1 PoW verification is not implemented');
    this.name = 'AutolykosV1NotSupportedError';
  }
}

/**
 * Thrown by autolykosHitForMessageWithChecks (Global.powHit) on a require
 * violation: k < 2, k > 32, or N < 16.
 * JVM: Autolykos2PowValidation.hitForVersion2ForMessageWithChecks:116-118.
 */
export class PowHitInvalidParamsError extends Error {
  readonly code = 'pow-hit-invalid-params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'PowHitInvalidParamsError';
  }
}

/**
 * Thrown when Autolykos v2 target computation encounters a header whose
 * decoded compact `nBits` difficulty is 0 (division by zero in `ORDER / 0`).
 * JVM: Autolykos2PowValidation.getB(nBits) -> `q / NBitsUtils.decodeCompactBits(nBits)`
 * throws `ArithmeticException: BigInteger divide by zero` BEFORE computing hit.
 */
export class PowZeroTargetError extends Error {
  readonly code = 'pow-zero-target' as const;
  constructor(message?: string) {
    super(message ?? 'nBits decodes to 0 (division by zero in target computation)');
    this.name = 'PowZeroTargetError';
  }
}
