import { bytesToHex, concatBytes, equalBytes, fromUtf8, lenPrefixed, readU64be, u64be, utf8 } from './bytes.js';
import type { Bytes } from './bytes.js';
import { assertPrivateKey, isCompressedPublicKeyShape, parseDerSignature } from './crypto.js';
import type { CryptoPort } from './crypto.js';
import { fail } from './errors.js';
import { assertTestnet } from './network.js';
import type { Network } from './network.js';
import { decodeOutpoint36, encodeOutpoint36 } from './tx.js';
import type { Outpoint } from './tx.js';

export const PROTOCOL_TAG = 'TICK1';
export const CURRENCY = 'USD';
/** Protocol hard cap: $10,000.00. Merchant policy may be lower. */
export const MAX_CENTS = 1_000_000;
/** The satoshi carried by a voucher output. It is a carrier, never the value. */
export const VOUCHER_SATOSHIS = 1n;
export const VOUCHER_ID_BYTES = 16;
export const FIELD_COUNT = 9;

const DOMAIN_ISSUE = utf8('TICK1/issue\u0000');
const DOMAIN_REDEEM = utf8('TICK1/redeem\u0000');

export interface VoucherTerms {
  readonly network: Network;
  /** 16 random bytes chosen by the issuer. */
  readonly voucherId: Bytes;
  /** 33-byte compressed merchant issuing key. */
  readonly merchantPubKey: Bytes;
  /** Integer US cents, 1..MAX_CENTS. */
  readonly cents: number;
  readonly currency: 'USD';
  /** SHA-256 of the exact UTF-8 bytes of the terms document. */
  readonly termsDigest: Bytes;
  /** The merchant UTXO the genesis transaction must spend. Makes genesis unique on chain. */
  readonly anchor: Outpoint;
}

export interface SignedVoucher extends VoucherTerms {
  readonly merchantSignature: Bytes;
}

export function validateTerms(t: VoucherTerms): void {
  assertTestnet(t.network);
  if (!(t.voucherId instanceof Uint8Array) || t.voucherId.length !== VOUCHER_ID_BYTES) fail('BAD_FIELD', 'voucherId must be 16 bytes');
  if (!isCompressedPublicKeyShape(t.merchantPubKey)) fail('BAD_KEY', 'merchant key must be a 33-byte compressed public key');
  if (!Number.isSafeInteger(t.cents) || t.cents < 1 || t.cents > MAX_CENTS) fail('BAD_AMOUNT', `cents must be an integer in 1..${MAX_CENTS}`);
  if (t.currency !== CURRENCY) fail('BAD_FIELD', 'currency must be USD');
  if (!(t.termsDigest instanceof Uint8Array) || t.termsDigest.length !== 32) fail('BAD_FIELD', 'termsDigest must be 32 bytes');
  encodeOutpoint36(t.anchor);
}

function unsignedFields(t: VoucherTerms): Bytes[] {
  validateTerms(t);
  return [
    utf8(PROTOCOL_TAG),
    utf8(t.network),
    t.voucherId,
    t.merchantPubKey,
    u64be(BigInt(t.cents)),
    utf8(t.currency),
    t.termsDigest,
    encodeOutpoint36(t.anchor),
  ];
}

/** Exactly what the merchant signs: domain || lenPrefixed(F0..F7). */
export function issuancePreimage(t: VoucherTerms): Bytes {
  return concatBytes(DOMAIN_ISSUE, ...unsignedFields(t).map(lenPrefixed));
}

/** F0..F8 as pushed into the voucher locking script. */
export function encodeVoucherFields(v: SignedVoucher): Bytes[] {
  if (parseDerSignature(v.merchantSignature) === null) fail('BAD_SIGNATURE', 'merchant signature must be strict DER');
  return [...unsignedFields(v), v.merchantSignature];
}

/** Strict decode. Throws ProtocolError; NETWORK_GUARD for any network other than test. */
export function decodeVoucherFields(fields: readonly Bytes[]): SignedVoucher {
  if (fields.length !== FIELD_COUNT) fail('BAD_FIELD', `expected ${FIELD_COUNT} fields`);
  const [tag, net, id, mpub, cents, cur, digest, anchor, sig] = fields as [Bytes, Bytes, Bytes, Bytes, Bytes, Bytes, Bytes, Bytes, Bytes];
  if (!equalBytes(tag, utf8(PROTOCOL_TAG))) fail('BAD_FIELD', 'not a TICK1 voucher');
  let network: string;
  try {
    network = fromUtf8(net);
  } catch {
    return fail('BAD_FIELD', 'network field is not UTF-8');
  }
  assertTestnet(network);
  if (cents.length !== 8) fail('BAD_FIELD', 'cents must be 8 bytes');
  const c = readU64be(cents);
  if (c > BigInt(MAX_CENTS)) fail('BAD_AMOUNT', 'cents above protocol cap');
  if (!equalBytes(cur, utf8(CURRENCY))) fail('BAD_FIELD', 'currency must be USD');
  if (parseDerSignature(sig) === null) fail('BAD_SIGNATURE', 'merchant signature is not strict DER');
  const v: SignedVoucher = {
    network,
    voucherId: id,
    merchantPubKey: mpub,
    cents: Number(c),
    currency: CURRENCY,
    termsDigest: digest,
    anchor: decodeOutpoint36(anchor),
    merchantSignature: sig,
  };
  validateTerms(v);
  return v;
}

export function newVoucherId(crypto: CryptoPort): Bytes {
  return crypto.randomBytes(VOUCHER_ID_BYTES);
}

export function termsDigestOf(crypto: CryptoPort, termsDocument: string): Bytes {
  return crypto.sha256(utf8(termsDocument));
}

export function signVoucherTerms(crypto: CryptoPort, merchantPrivateKey: Bytes, terms: VoucherTerms): SignedVoucher {
  assertPrivateKey(merchantPrivateKey);
  if (!equalBytes(crypto.publicKeyFromPrivate(merchantPrivateKey), terms.merchantPubKey)) fail('BAD_KEY', 'merchant key does not match terms.merchantPubKey');
  const merchantSignature = crypto.sign(merchantPrivateKey, issuancePreimage(terms));
  return { ...terms, merchantSignature };
}

export function verifyVoucherSignature(crypto: CryptoPort, v: SignedVoucher): boolean {
  try {
    return crypto.verify(v.merchantPubKey, issuancePreimage(v), v.merchantSignature);
  } catch {
    return false;
  }
}

export function redemptionPreimage(network: Network, voucherId: Bytes, spentOutpoint: Outpoint, redeemerPubKey: Bytes): Bytes {
  assertTestnet(network);
  if (voucherId.length !== VOUCHER_ID_BYTES) fail('BAD_FIELD', 'voucherId must be 16 bytes');
  return concatBytes(DOMAIN_REDEEM, lenPrefixed(utf8(network)), lenPrefixed(voucherId), lenPrefixed(encodeOutpoint36(spentOutpoint)), lenPrefixed(redeemerPubKey));
}

/** Merchant consent to redeem exactly this voucher state. Useless for any other outpoint. */
export function signRedemption(crypto: CryptoPort, redeemerPrivateKey: Bytes, voucherId: Bytes, spentOutpoint: Outpoint): { redeemerPubKey: Bytes; signature: Bytes } {
  const redeemerPubKey = crypto.publicKeyFromPrivate(redeemerPrivateKey);
  return { redeemerPubKey, signature: crypto.sign(redeemerPrivateKey, redemptionPreimage('test', voucherId, spentOutpoint, redeemerPubKey)) };
}

export function verifyRedemptionSignature(crypto: CryptoPort, redeemerPubKey: Bytes, voucherId: Bytes, spentOutpoint: Outpoint, signature: Bytes): boolean {
  try {
    return crypto.verify(redeemerPubKey, redemptionPreimage('test', voucherId, spentOutpoint, redeemerPubKey), signature);
  } catch {
    return false;
  }
}

export function sameVoucherFields(a: readonly Bytes[], b: readonly Bytes[]): boolean {
  return a.length === b.length && a.every((f, i) => equalBytes(f, b[i]!));
}

export function voucherIdHex(v: { voucherId: Bytes }): string {
  return bytesToHex(v.voucherId);
}
