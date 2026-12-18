import { bytesToHex, concatBytes, lenPrefixed, u64be, utf8 } from './bytes.js';
import type { Bytes } from './bytes.js';
import type { CryptoPort } from './crypto.js';
import { fail } from './errors.js';
import { assertTestnet } from './network.js';
import type { Network } from './network.js';
import { encodeOutpoint36 } from './tx.js';
import type { Outpoint } from './tx.js';

const DOMAIN_PRESENT = utf8('TICK1/present\u0000');

/**
 * Point-of-sale challenge. A QR code or screenshot is never authority: the
 * customer's wallet must sign this fresh, single-use, short-lived challenge
 * with the key that locks the voucher's CURRENT outpoint.
 */
export interface PresentationChallenge {
  readonly network: Network;
  readonly merchantPubKey: Bytes;
  readonly voucherId: Bytes;
  readonly nonce: Bytes;
  /** Unix seconds. */
  readonly expiresAt: number;
}

export function presentationPreimage(ch: PresentationChallenge, outpoint: Outpoint): Bytes {
  assertTestnet(ch.network);
  if (ch.nonce.length !== 16 || ch.voucherId.length !== 16) fail('BAD_FIELD', 'nonce and voucherId must be 16 bytes');
  if (!Number.isSafeInteger(ch.expiresAt) || ch.expiresAt <= 0) fail('BAD_FIELD', 'bad expiry');
  return concatBytes(
    DOMAIN_PRESENT,
    lenPrefixed(utf8(ch.network)),
    lenPrefixed(ch.merchantPubKey),
    lenPrefixed(ch.voucherId),
    lenPrefixed(ch.nonce),
    lenPrefixed(u64be(BigInt(ch.expiresAt))),
    lenPrefixed(encodeOutpoint36(outpoint)),
  );
}

export function signPresentation(crypto: CryptoPort, ownerPrivateKey: Bytes, ch: PresentationChallenge, outpoint: Outpoint): Bytes {
  return crypto.sign(ownerPrivateKey, presentationPreimage(ch, outpoint));
}

/** Merchant-side single-use challenge book. In production this lives in the merchant's database. */
export class ChallengeBook {
  readonly #crypto: CryptoPort;
  readonly #merchantPubKey: Bytes;
  readonly #ttlSeconds: number;
  readonly #now: () => number;
  readonly #open = new Map<string, PresentationChallenge>();
  readonly #used = new Set<string>();

  constructor(crypto: CryptoPort, merchantPubKey: Bytes, opts: { ttlSeconds?: number; now?: () => number } = {}) {
    this.#crypto = crypto;
    this.#merchantPubKey = merchantPubKey;
    this.#ttlSeconds = opts.ttlSeconds ?? 120;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  issue(voucherId: Bytes): PresentationChallenge {
    const ch: PresentationChallenge = {
      network: 'test',
      merchantPubKey: this.#merchantPubKey,
      voucherId: Uint8Array.from(voucherId),
      nonce: this.#crypto.randomBytes(16),
      expiresAt: this.#now() + this.#ttlSeconds,
    };
    this.#open.set(bytesToHex(ch.nonce), ch);
    return ch;
  }

  /**
   * `currentOutpoint` and `currentOwnerPubKey` MUST come from the merchant's own
   * view of the chain (VoucherIndex), never from the customer.
   */
  consume(nonce: Bytes, currentOutpoint: Outpoint, currentOwnerPubKey: Bytes, signature: Bytes): void {
    const key = bytesToHex(nonce);
    if (this.#used.has(key)) fail('NONCE_REUSED', 'challenge already used');
    const ch = this.#open.get(key);
    if (!ch) fail('NONCE_UNKNOWN', 'challenge was not issued by this merchant');
    if (this.#now() > ch.expiresAt) {
      this.#open.delete(key);
      fail('EXPIRED', 'challenge expired');
    }
    if (!this.#crypto.verify(currentOwnerPubKey, presentationPreimage(ch, currentOutpoint), signature)) {
      fail('BAD_SIGNATURE', 'presentation not signed by the current owner key for the current outpoint');
    }
    this.#open.delete(key);
    this.#used.add(key);
  }
}
