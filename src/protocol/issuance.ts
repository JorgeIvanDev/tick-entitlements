import { bytesToHex, equalBytes } from './bytes.js';
import type { Bytes } from './bytes.js';
import type { CryptoPort } from './crypto.js';
import { fail } from './errors.js';
import { outpointKey } from './tx.js';
import type { Outpoint } from './tx.js';
import { MAX_CENTS, newVoucherId } from './voucher.js';

/**
 * Evidence of a settled payment, produced by a server that verified the
 * processor's signed webhook. Never accept this from a browser or a QR code.
 */
export interface PaymentEvidence {
  readonly processor: string;
  /** Processor account that received the funds. Must map to exactly one merchant. */
  readonly accountId: string;
  /** Processor-unique event id. Together with processor+account it is the global payment key. */
  readonly eventId: string;
  readonly amountCents: number;
  readonly currency: 'USD';
}

export interface IssuanceRequest {
  readonly merchantId: string;
  readonly payment: PaymentEvidence;
  readonly cents: number;
  readonly termsDigest: Bytes;
  readonly recipientPubKey: Bytes;
}

export type IntentStatus = 'pending' | 'anchored' | 'broadcast';

export interface IssuanceIntent {
  readonly intentId: string;
  readonly voucherId: Bytes;
  readonly merchantId: string;
  readonly cents: number;
  readonly termsDigest: Bytes;
  readonly recipientPubKey: Bytes;
  readonly status: IntentStatus;
  readonly anchor?: Outpoint;
  readonly txid?: string;
}

/** Maps processor accounts to merchants (configuration owned by Tick operations). */
export interface MerchantAccounts {
  merchantIdForAccount(processor: string, accountId: string): string | undefined;
}

/** Persistence boundary. MemoryIssuanceStore is for tests/demo; production needs a transactional DB. */
export interface IssuanceStore {
  getIntent(intentId: string): IssuanceIntent | undefined;
  putIntent(intent: IssuanceIntent): void;
  anchorOwner(anchorKey: string): string | undefined;
  setAnchorOwner(anchorKey: string, intentId: string | undefined): void;
}

export class MemoryIssuanceStore implements IssuanceStore {
  readonly #intents = new Map<string, IssuanceIntent>();
  readonly #anchors = new Map<string, string>();
  getIntent(id: string): IssuanceIntent | undefined {
    return this.#intents.get(id);
  }
  putIntent(intent: IssuanceIntent): void {
    this.#intents.set(intent.intentId, Object.freeze({ ...intent }));
  }
  anchorOwner(k: string): string | undefined {
    return this.#anchors.get(k);
  }
  setAnchorOwner(k: string, id: string | undefined): void {
    if (id === undefined) this.#anchors.delete(k);
    else this.#anchors.set(k, id);
  }
}

const TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Payment-to-issuance coordinator. Fixes v0.1 weaknesses:
 *  - W3: the payment key is GLOBAL (processor, account, event) and the account
 *        must belong to the requesting merchant, so one payment cannot fund two merchants.
 *  - W4: voucher ids are 128-bit random values generated here, never chosen by callers.
 *  - W7: replays return the original intent, never the current holder.
 *  - W8: the payment binds to an intent before any transaction exists; anchors
 *        can be released and re-reserved, so a failed broadcast can be rebuilt.
 *  - W9: denomination capped by MAX_CENTS (and an optional lower merchant policy).
 */
export class IssuanceService {
  readonly #crypto: CryptoPort;
  readonly #accounts: MerchantAccounts;
  readonly #store: IssuanceStore;
  readonly #maxCents: number;

  constructor(opts: { crypto: CryptoPort; accounts: MerchantAccounts; store?: IssuanceStore; maxCents?: number }) {
    this.#crypto = opts.crypto;
    this.#accounts = opts.accounts;
    this.#store = opts.store ?? new MemoryIssuanceStore();
    this.#maxCents = Math.min(opts.maxCents ?? MAX_CENTS, MAX_CENTS);
  }

  static paymentKey(p: PaymentEvidence): string {
    for (const [name, v] of [['processor', p.processor], ['accountId', p.accountId], ['eventId', p.eventId]] as const) {
      if (typeof v !== 'string' || !TOKEN_RE.test(v)) fail('BAD_FIELD', `${name} must match ${TOKEN_RE}`);
    }
    return JSON.stringify([p.processor, p.accountId, p.eventId]);
  }

  requestIssuance(req: IssuanceRequest): IssuanceIntent {
    const intentId = IssuanceService.paymentKey(req.payment);
    if (!Number.isSafeInteger(req.cents) || req.cents < 1 || req.cents > this.#maxCents) fail('BAD_AMOUNT', `cents must be 1..${this.#maxCents}`);
    if (req.payment.currency !== 'USD' || req.payment.amountCents !== req.cents) fail('BAD_AMOUNT', 'payment amount must equal voucher value');
    if (!(req.termsDigest instanceof Uint8Array) || req.termsDigest.length !== 32) fail('BAD_FIELD', 'termsDigest must be 32 bytes');
    if (!this.#crypto.isValidPublicKey(req.recipientPubKey)) fail('BAD_KEY', 'recipient key invalid');
    const owner = this.#accounts.merchantIdForAccount(req.payment.processor, req.payment.accountId);
    if (owner !== req.merchantId) fail('PAYMENT_BOUND_TO_OTHER_MERCHANT', 'payment account does not belong to this merchant');

    const prior = this.#store.getIntent(intentId);
    if (prior) {
      const same =
        prior.merchantId === req.merchantId &&
        prior.cents === req.cents &&
        equalBytes(prior.termsDigest, req.termsDigest) &&
        equalBytes(prior.recipientPubKey, req.recipientPubKey);
      if (!same) fail('IDEMPOTENCY_MISMATCH', 'payment already used for a different issuance');
      return prior;
    }
    const intent: IssuanceIntent = {
      intentId,
      voucherId: newVoucherId(this.#crypto),
      merchantId: req.merchantId,
      cents: req.cents,
      termsDigest: Uint8Array.from(req.termsDigest),
      recipientPubKey: Uint8Array.from(req.recipientPubKey),
      status: 'pending',
    };
    this.#store.putIntent(intent);
    return this.#store.getIntent(intentId)!;
  }

  /** One anchor per intent and one intent per anchor. Re-reserving the same pair is a no-op. */
  reserveAnchor(intentId: string, anchor: Outpoint): IssuanceIntent {
    const intent = this.#require(intentId);
    const k = outpointKey(anchor);
    const holder = this.#store.anchorOwner(k);
    if (holder !== undefined && holder !== intentId) fail('RESERVED', 'anchor reserved by another intent');
    if (intent.status === 'broadcast') fail('IDEMPOTENCY_MISMATCH', 'intent already broadcast');
    if (intent.anchor && outpointKey(intent.anchor) !== k) fail('RESERVED', 'intent already holds a different anchor; release it first');
    this.#store.setAnchorOwner(k, intentId);
    this.#store.putIntent({ ...intent, status: 'anchored', anchor });
    return this.#store.getIntent(intentId)!;
  }

  /**
   * Call ONLY when the broadcaster gave a final rejection (or the anchor was
   * proven spent elsewhere). A timeout is not a rejection: query status first.
   */
  releaseAnchor(intentId: string): IssuanceIntent {
    const intent = this.#require(intentId);
    if (intent.status !== 'anchored' || !intent.anchor) fail('IDEMPOTENCY_MISMATCH', 'no releasable anchor');
    this.#store.setAnchorOwner(outpointKey(intent.anchor), undefined);
    const { anchor: _released, ...rest } = intent;
    this.#store.putIntent({ ...rest, status: 'pending' });
    return this.#store.getIntent(intentId)!;
  }

  recordBroadcast(intentId: string, txid: string): IssuanceIntent {
    const intent = this.#require(intentId);
    if (intent.status === 'broadcast') {
      if (intent.txid !== txid) fail('IDEMPOTENCY_MISMATCH', 'intent already broadcast with another txid');
      return intent;
    }
    if (intent.status !== 'anchored') fail('IDEMPOTENCY_MISMATCH', 'reserve an anchor first');
    this.#store.putIntent({ ...intent, status: 'broadcast', txid });
    return this.#store.getIntent(intentId)!;
  }

  #require(intentId: string): IssuanceIntent {
    return this.#store.getIntent(intentId) ?? fail('IDEMPOTENCY_MISMATCH', 'unknown intent');
  }
}

/**
 * Spend reservations + idempotency keys for transfers and redemptions.
 * A retry with the same key and fingerprint gets the SAME signed transaction
 * back (same txid, so re-broadcast is harmless) instead of building a new one
 * that would double-spend the voucher. Fixes v0.1 W5.
 */
export class SpendJournal {
  readonly #byKey = new Map<string, { fingerprint: string; outpoint: string; txid?: string; rawTxHex?: string }>();
  readonly #byOutpoint = new Map<string, string>();

  begin(idempotencyKey: string, outpoint: Outpoint, fingerprint: string): { status: 'new' } | { status: 'replay'; txid?: string; rawTxHex?: string } {
    if (!TOKEN_RE.test(idempotencyKey)) fail('BAD_FIELD', 'bad idempotency key');
    const k = outpointKey(outpoint);
    const prior = this.#byKey.get(idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint || prior.outpoint !== k) fail('IDEMPOTENCY_MISMATCH', 'idempotency key reused for a different spend');
      const r: { status: 'replay'; txid?: string; rawTxHex?: string } = { status: 'replay' };
      if (prior.txid) r.txid = prior.txid;
      if (prior.rawTxHex) r.rawTxHex = prior.rawTxHex;
      return r;
    }
    const holder = this.#byOutpoint.get(k);
    if (holder !== undefined) fail('RESERVED', 'outpoint already reserved by another spend intent');
    this.#byKey.set(idempotencyKey, { fingerprint, outpoint: k });
    this.#byOutpoint.set(k, idempotencyKey);
    return { status: 'new' };
  }

  complete(idempotencyKey: string, txid: string, rawTxHex: string): void {
    const e = this.#byKey.get(idempotencyKey);
    if (!e) fail('IDEMPOTENCY_MISMATCH', 'unknown idempotency key');
    if (e.txid && e.txid !== txid) fail('IDEMPOTENCY_MISMATCH', 'spend already completed with another txid');
    e.txid = txid;
    e.rawTxHex = rawTxHex;
  }

  /** Only for spends that were never handed to a broadcaster. */
  abandon(idempotencyKey: string): void {
    const e = this.#byKey.get(idempotencyKey);
    if (!e) return;
    if (e.txid) fail('IDEMPOTENCY_MISMATCH', 'cannot abandon a spend that has a signed transaction');
    this.#byKey.delete(idempotencyKey);
    this.#byOutpoint.delete(e.outpoint);
  }
}

export function fingerprint(parts: readonly (string | number | Bytes)[]): string {
  return JSON.stringify(parts.map((p) => (p instanceof Uint8Array ? bytesToHex(p) : p)));
}
