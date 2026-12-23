// Signed, scoped, expiring intents. The signing key IS the voucher key: a holder is whoever can
// spend the voucher, so there is no separate account that could be stolen instead.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { bytesToHex, concatBytes, hexToBytes, utf8 } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import { canonical } from './canonical.js';
import type { LedgerNetwork } from './proof.js';

export class AuthError extends Error {}
export interface Intent {
  readonly action: string; readonly audience: string; readonly network: string; readonly issuedAt: number; readonly expiresAt: number;
  readonly idempotencyKey: string; readonly payload: Record<string, unknown>;
}
const MAX_TTL = 10 * 60_000;
const SKEW = 30_000;
const preimage = (i: unknown): Bytes => concatBytes(utf8('TICK1/intent\u0000'), utf8(canonical(i)));

export const signIntent = (intent: Intent, privateKey: Bytes): string => bytesToHex(nodeCrypto.sign(privateKey, preimage(intent)));

export function verifyIntent(env: unknown, want: { action: string; audience: string; network: LedgerNetwork; signers: readonly unknown[]; now: number }): Intent {
  const no = (m: string): never => { throw new AuthError(m); };
  const { intent, signatures } = (env && typeof env === 'object' ? env : {}) as { intent?: Intent; signatures?: Record<string, unknown> };
  if (!intent || typeof intent !== 'object' || !signatures || typeof signatures !== 'object' || !intent.payload || typeof intent.payload !== 'object') return no('missing intent');
  if (intent.action !== want.action || intent.audience !== want.audience || intent.network !== want.network) no('intent scope mismatch');
  if (!Number.isSafeInteger(intent.issuedAt) || !Number.isSafeInteger(intent.expiresAt)) no('invalid validity window');
  if (intent.issuedAt > want.now + SKEW || intent.expiresAt <= want.now || intent.expiresAt - intent.issuedAt > MAX_TTL) no('intent expired or window invalid');
  if (typeof intent.idempotencyKey !== 'string' || !/^[\w-]{16,128}$/.test(intent.idempotencyKey)) no('invalid idempotency key');
  if (want.signers.length === 0) no('missing signer');
  let message: Bytes;
  try { message = preimage(intent); } catch { return no('intent not canonical'); }
  for (const who of want.signers) {
    if (typeof who !== 'string' || !/^0[23][0-9a-f]{64}$/.test(who)) return no('missing signer');
    const sig = Object.hasOwn(signatures, who) ? signatures[who] : undefined;
    if (typeof sig !== 'string' || !/^(?:[0-9a-f]{2}){8,72}$/.test(sig)) return no('missing signer');
    if (!nodeCrypto.verify(hexToBytes(who), message, hexToBytes(sig))) no('bad signature');
  }
  return intent;
}

export const signPaymentEvent = (body: string, secret: string, t = Date.now()): string => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
export function verifyPaymentEvent(body: string, header: unknown, secret: string | undefined, now: number): Record<string, unknown> {
  const m = typeof header === 'string' ? /^t=(\d{1,16}),v1=([0-9a-f]{64})$/.exec(header) : null;
  if (!m || !secret) throw new AuthError('bad payment signature');
  const mac = createHmac('sha256', secret).update(`${m[1]}.${body}`).digest();
  if (!timingSafeEqual(mac, Buffer.from(m[2]!, 'hex')) || Math.abs(now - Number(m[1])) > 300_000) throw new AuthError('bad payment signature');
  return JSON.parse(body) as Record<string, unknown>;
}
