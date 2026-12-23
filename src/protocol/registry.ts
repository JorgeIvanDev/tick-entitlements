import { bytesToHex } from './bytes.js';
import type { Bytes } from './bytes.js';
import type { CryptoPort } from './crypto.js';
import { fail } from './errors.js';

/**
 * active   – may issue new vouchers; its vouchers are honoured.
 * retired  – rotated out. Vouchers whose genesis confirmed below `retiredAtHeight`
 *            stay honoured; anything later (or unconfirmed) is not.
 * revoked  – compromised. Nothing signed by it is honoured.
 */
export type MerchantKeyStatus = 'active' | 'retired' | 'revoked';

export interface MerchantKeyRecord {
  readonly merchantId: string;
  readonly displayName: string;
  readonly publicKey: Bytes;
  readonly status: MerchantKeyStatus;
  readonly retiredAtHeight?: number;
}

const MERCHANT_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * Authoritative list of merchant keys. In v0.2 it is configuration loaded at
 * start-up; publishing it as a signed document or overlay topic is future work.
 */
export class MerchantRegistry {
  readonly #byKey = new Map<string, MerchantKeyRecord>();

  constructor(records: readonly MerchantKeyRecord[], crypto: CryptoPort) {
    for (const r of records) {
      if (!MERCHANT_ID_RE.test(r.merchantId)) fail('BAD_FIELD', `invalid merchantId ${JSON.stringify(r.merchantId)}`);
      if (!crypto.isValidPublicKey(r.publicKey)) fail('BAD_KEY', `invalid public key for ${r.merchantId}`);
      if (r.status === 'retired' && !(Number.isSafeInteger(r.retiredAtHeight) && r.retiredAtHeight! > 0)) {
        fail('BAD_FIELD', 'retired keys need retiredAtHeight');
      }
      const k = bytesToHex(r.publicKey);
      if (this.#byKey.has(k)) fail('BAD_FIELD', 'duplicate merchant key');
      this.#byKey.set(k, Object.freeze({ ...r, publicKey: Uint8Array.from(r.publicKey) }));
    }
  }

  lookup(publicKey: Bytes): MerchantKeyRecord | undefined {
    return this.#byKey.get(bytesToHex(publicKey));
  }

  /** May this key create new vouchers now? */
  canIssue(publicKey: Bytes): boolean {
    return this.lookup(publicKey)?.status === 'active';
  }

  /** Is a voucher signed by this key honoured, given its genesis confirmation height (null = unconfirmed)? */
  honours(publicKey: Bytes, genesisHeight: number | null): boolean {
    const r = this.lookup(publicKey);
    if (!r) return false;
    if (r.status === 'active') return true;
    if (r.status === 'retired') return genesisHeight !== null && genesisHeight < r.retiredAtHeight!;
    return false;
  }

  /** May `redeemerKey` redeem vouchers issued under `issuerKey`? Same merchant, neither revoked. */
  canRedeem(issuerKey: Bytes, redeemerKey: Bytes): boolean {
    const issuer = this.lookup(issuerKey);
    const redeemer = this.lookup(redeemerKey);
    return !!issuer && !!redeemer && issuer.status !== 'revoked' && redeemer.status !== 'revoked' && issuer.merchantId === redeemer.merchantId;
  }
}
