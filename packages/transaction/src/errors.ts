export type TxParseErrorCode =
  | 'token-table-index-out-of-range'
  | 'count-out-of-range'
  | 'extension-id-out-of-range'
  | 'extension-unsupported-expr'
  | 'extension-v6-type'
  | 'output-tree-not-reencodable';
export class TxParseError extends Error {
  readonly code: TxParseErrorCode;
  /** `options.cause` is the standard `Error.cause`: for 'output-tree-not-reencodable', the error the
   *  forced re-encoding threw. */
  constructor(message: string, code: TxParseErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TxParseError';
    this.code = code;
  }
}

export type TxValidationErrorCode =
  // stateless (ErgoTransaction.scala:91-101, rules 100-107)
  | 'inputs-empty' | 'outputs-empty' | 'inputs-too-many' | 'data-inputs-too-many'
  | 'outputs-too-many' | 'output-value-negative' | 'duplicate-input' | 'output-sum-overflow'
  // stateful structural (ErgoTransaction.scala:402-451 + verifyOutput)
  | 'input-box-count-mismatch' | 'input-box-id-mismatch' | 'data-input-box-mismatch'
  | 'duplicate-data-inputs' | 'duplicate-rent-output-index'
  | 'input-sum-overflow' | 'value-not-conserved'
  | 'output-below-min-value' | 'creation-height-in-future'
  | 'creation-height-below-max-input' | 'creation-height-negative'
  | 'box-size-exceeded' | 'script-size-exceeded' | 'output-not-serializable'
  | 'token-not-conserved' | 'invalid-minted-token' | 'token-amount-invalid'
  // context header linkage (ErgoLikeContext.scala:86-89)
  | 'invalid-header-chain' | 'preheader-parent-id-mismatch'
  // per-input verify
  | 'non-sigmaprop-result' | 'script-reduced-false' | 'cost-limit-exceeded';
export interface TxValidationLocation {
  inputIndex?: number;
  outputIndex?: number;
  boxId?: Uint8Array;
  /** The underlying error, for 'output-not-serializable'. */
  cause?: unknown;
}
export class TxValidationError extends Error {
  readonly code: TxValidationErrorCode;
  readonly location?: TxValidationLocation;
  /** `location.cause`, when present, is also the standard `Error.cause`. */
  constructor(message: string, code: TxValidationErrorCode, location?: TxValidationLocation) {
    super(message, location !== undefined && 'cause' in location ? { cause: location.cause } : undefined);
    this.name = 'TxValidationError';
    this.code = code;
    this.location = location;
  }
}
