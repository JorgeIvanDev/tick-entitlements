/** Stable machine-readable error codes. Callers branch on `code`, never on message text. */
export type ProtocolErrorCode =
  | 'BAD_HEX'
  | 'BAD_ENCODING'
  | 'BAD_FIELD'
  | 'BAD_AMOUNT'
  | 'BAD_KEY'
  | 'BAD_SIGNATURE'
  | 'BAD_SCRIPT'
  | 'BAD_TX'
  | 'NETWORK_GUARD'
  | 'UNKNOWN_MERCHANT'
  | 'MERCHANT_NOT_AUTHORIZED'
  | 'ANCHOR_NOT_SPENT'
  | 'ANCHOR_NOT_MERCHANT'
  | 'MISSING_EVIDENCE'
  | 'SCRIPT_INVALID'
  | 'NOT_CURRENT'
  | 'CONFLICT'
  | 'TERMINAL'
  | 'PAYMENT_BOUND_TO_OTHER_MERCHANT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'RESERVED'
  | 'EXPIRED'
  | 'NONCE_REUSED'
  | 'NONCE_UNKNOWN';

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  constructor(code: ProtocolErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

export function fail(code: ProtocolErrorCode, message: string): never {
  throw new ProtocolError(code, message);
}
