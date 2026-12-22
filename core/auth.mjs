// Authentication boundary: Ed25519-signed, scoped, expiring intents; HMAC-verified payment events.
import {createPublicKey, sign, verify, createHmac, timingSafeEqual} from 'node:crypto';
import {canonical} from './canonical.mjs';
export class AuthError extends Error {}
export const DOMAIN = 'tick-entitlements/intent/v1';
const MAX_TTL = 10 * 60_000, SKEW = 30_000;
const bytes = i => Buffer.from(DOMAIN + '\n' + canonical(i));
export const signIntent = (intent, privateKey) => sign(null, bytes(intent), privateKey).toString('base64');
/** lookup(principal) -> SPKI PEM public key of an ACTIVE principal, or undefined. */
export function verifyIntent({intent, signatures}, {action, audience, network, signers, lookup, now = Date.now()}) {
  const fail = m => { throw new AuthError(m); };
  if (!intent || typeof intent !== 'object' || !signatures || typeof signatures !== 'object') fail('missing intent');
  if (intent.action !== action || intent.audience !== audience || intent.network !== network) fail('intent scope mismatch');
  if (![intent.issuedAt, intent.expiresAt].every(Number.isSafeInteger)) fail('invalid validity window');
  if (intent.issuedAt > now + SKEW || intent.expiresAt <= now || intent.expiresAt - intent.issuedAt > MAX_TTL) fail('intent expired or window invalid');
  if (typeof intent.idempotencyKey !== 'string' || !/^[\w-]{16,128}$/.test(intent.idempotencyKey)) fail('invalid idempotency key');
  let message; try { message = bytes(intent); } catch { fail('intent not canonical'); }
  for (const who of new Set(signers)) {
    const pem = typeof who === 'string' && lookup(who), sig = Object.hasOwn(signatures, who) && signatures[who];
    if (!pem || typeof sig !== 'string') fail('missing signer');
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, message, key, Buffer.from(sig, 'base64'))) fail('bad signature');
  }
  return intent.payload;
}
export const signPaymentEvent = (body, secret, t = Date.now()) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
export function verifyPaymentEvent(body, header, secret, now = Date.now()) {
  const m = /^t=(\d{1,16}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m || !secret) throw new AuthError('bad payment signature');
  const want = createHmac('sha256', secret).update(`${m[1]}.${body}`).digest();
  if (!timingSafeEqual(want, Buffer.from(m[2], 'hex')) || Math.abs(now - Number(m[1])) > 300_000) throw new AuthError('bad payment signature');
  return JSON.parse(body);
}
