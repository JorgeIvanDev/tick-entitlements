// What the codes on the two phones say. Each is a link whose content follows the '#', a part that
// browsers do not send to any server. The phone's own camera app opens it.
import { bytesToHex, concatBytes, hexToBytes, u32be, u64be, readU32be, readU64be } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { bigIntToBytes, bytesToBigInt, encodeDerSignature, isCompressedPublicKeyShape, parseDerSignature } from '../protocol/crypto.js';
import type { Outpoint } from '../protocol/tx.js';

/** The shop's half of a redemption: everything except the customer's signature. */
export interface RedeemRequest {
  readonly voucherId: Bytes;
  /** The shop's coin that pays the fee. */
  readonly coin: Outpoint;
  /** What the shop gets back from that coin, in satoshis. */
  readonly change: bigint;
  /** The shop's signed consent to redeem exactly this voucher output (DER). */
  readonly consent: Bytes;
  /** The shop's signature for its coin (DER, without the type byte). It covers the whole transaction. */
  readonly coinSignature: Bytes;
}
export type Code =
  | { readonly kind: 'customer'; readonly key: Bytes }
  | { readonly kind: 'voucher'; readonly at: Outpoint }
  | { readonly kind: 'request'; readonly request: RedeemRequest };

const bad = (): never => { throw new Error('This code is damaged or is not a Tick code.'); };
const toText = (b: Bytes): string => btoa(String.fromCharCode(...b)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function fromText(s: string): Bytes {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(s)) return bad();
  try { return Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)); } catch { return bad(); }
}
// A signature as two 32-byte numbers is 7 or 8 bytes shorter than DER, which keeps the code coarse and easy to scan.
const pack = (der: Bytes): Bytes => { const s = parseDerSignature(der) ?? bad(); return concatBytes(bigIntToBytes(s.r, 32), bigIntToBytes(s.s, 32)); };
const unpack = (b: Bytes): Bytes => { const der = encodeDerSignature(bytesToBigInt(b.slice(0, 32)), bytesToBigInt(b.slice(32))); return parseDerSignature(der) ? der : bad(); };
const at = (o: Outpoint): Bytes => concatBytes(hexToBytes(o.txid), u32be(o.vout));
const readAt = (b: Bytes): Outpoint => ({ txid: bytesToHex(b.slice(0, 32)), vout: readU32be(b, 32) });

const REQUEST_VERSION = 1;
export function encodeCode(c: Code): string {
  if (c.kind === 'customer') return `c=${toText(c.key)}`;
  if (c.kind === 'voucher') return `v=${toText(at(c.at))}`;
  const r = c.request;
  return `r=${toText(concatBytes(Uint8Array.of(REQUEST_VERSION), r.voucherId, at(r.coin), u64be(r.change), pack(r.consent), pack(r.coinSignature)))}`;
}
/** Reads the part of a link after '#'. Returns null when it holds no code at all. */
export function decodeCode(hash: string): Code | null {
  const m = /^#?([cvr])=(.*)$/.exec(hash);
  if (!m) return null;
  const b = fromText(m[2]!);
  if (m[1] === 'c') return isCompressedPublicKeyShape(b) ? { kind: 'customer', key: b } : bad();
  if (m[1] === 'v') return b.length === 36 ? { kind: 'voucher', at: readAt(b) } : bad();
  if (b.length !== 189 || b[0] !== REQUEST_VERSION) return bad();
  return { kind: 'request', request: { voucherId: b.slice(1, 17), coin: readAt(b.slice(17, 53)), change: readU64be(b, 53), consent: unpack(b.slice(61, 125)), coinSignature: unpack(b.slice(125)) } };
}
