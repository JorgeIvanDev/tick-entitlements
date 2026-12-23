// HTTP boundary. Identity comes from signatures, the merchant from its registered key, and the
// payment from the provider's signed event. Nothing in a body is believed on its own.
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { hexToBytes } from '../protocol/bytes.js';
import { AuthError, verifyIntent, verifyPaymentEvent } from './auth.js';
import type { Intent } from './auth.js';
import { Rejected } from './store.js';
import type { Operation, Reservation, Store } from './store.js';

const MAX_BODY = 512 * 1024;
class HttpError extends Error { constructor(readonly status: number, m: string) { super(m); } }
/**
 * An oversized body is read to its end (up to a hard limit) and discarded, so that the client gets
 * the 413 answer. Abandoning the stream instead resets the connection and the answer is often lost.
 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, no) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n <= MAX_BODY) parts.push(c);
      else parts.length = 0;
      if (n > 16 * MAX_BODY) req.destroy();
    });
    req.on('end', () => (n > MAX_BODY ? no(new HttpError(413, 'body too large')) : ok(Buffer.concat(parts).toString('utf8'))));
    req.on('error', no);
    req.on('close', () => no(new HttpError(400, 'request aborted')));
  });
}
const hex = (v: unknown): Uint8Array => { if (typeof v !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(v)) throw new Rejected('expected hex'); return hexToBytes(v); };
const show = (o: Operation) => ({ id: o.id, kind: o.kind, voucherId: o.voucher_id, state: o.state, txid: o.txid });

/** paymentSecrets: `${provider}/${account}` -> webhook secret, supplied by the environment. */
export function createService(o: { store: Store; audience: string; paymentSecrets?: ReadonlyMap<string, string>; clock?: () => number }): Server {
  const { store, audience, paymentSecrets = new Map<string, string>(), clock = Date.now } = o;
  type Payload = Record<string, never>;
  const peek = (env: unknown): Record<string, unknown> => ((env as { intent?: Intent } | null)?.intent?.payload ?? {}) as Record<string, unknown>;
  const auth = (env: unknown, action: string, signers: unknown[]): { p: Payload; key: string } => {
    const i = verifyIntent(env, { action, audience, network: store.network, signers, now: clock() });
    return { p: i.payload as Payload, key: i.idempotencyKey };
  };
  const merchant = (key: unknown): string => { const m = store.merchantOf(key); if (!m) throw new AuthError('unknown merchant key'); return m; };
  const reserve: Record<string, (env: unknown) => Reservation> = {
    '/v1/issue': (env) => { const k = peek(env).merchantKey, { p, key } = auth(env, 'issue', [k]); return store.reserveIssue(merchant(k), key, p as never); },
    '/v1/transfer': (env) => { const w = peek(env).owner, { p, key } = auth(env, 'transfer', [w]); return store.reserveTransfer(w as string, key, p as never); },
    '/v1/redeem': (env) => { const w = peek(env).owner, k = peek(env).merchantKey, { p, key } = auth(env, 'redeem', [w, k]); return store.reserveRedeem(w as string, merchant(k), key, p as never); },
  };
  return createServer(async (req, res) => {
    const send = (status: number, value: unknown): void => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (req.method === 'GET' && path === '/healthz') return send(200, { ok: true, network: store.network });
      if (req.method !== 'POST') return send(404, { error: 'not found' });
      const raw = await readBody(req);
      const pay = /^\/v1\/payments\/([\w-]{1,64})\/([\w-]{1,64})$/.exec(path);
      if (pay) {
        const e = verifyPaymentEvent(raw, req.headers['tick-signature'], paymentSecrets.get(`${pay[1]}/${pay[2]}`), clock());
        if (e.status !== 'succeeded') return send(202, { ignored: true });
        return send(200, { paymentIdentity: store.recordPayment({ provider: pay[1]!, account: pay[2]!, paymentId: e.paymentId as string, cents: e.cents as number, currency: e.currency as string }).identity });
      }
      const parsed = JSON.parse(raw) as unknown;
      const body = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
      if (path === '/v1/submit') {
        if (!Array.isArray(body.sources) || body.sources.length > 32) throw new Rejected('sources must be a list of at most 32');
        return send(202, { operation: show(store.submit(String(body.operationId), hex(body.rawTx), body.sources.map(hex))) });
      }
      if (path === '/v1/cancel') {
        const who = peek(body).key, { p } = auth(body, 'cancel', [who]);
        store.cancel(String(p.operationId), who as string);
        return send(200, { cancelled: true });
      }
      if (path === '/v1/read') {
        const who = peek(body).key, { p } = auth(body, 'read', [who]), v = store.voucher(String(p.voucherId));
        if (!v || (v.owner !== who && v.merchant !== store.merchantOf(who))) return send(404, { error: 'not found' });
        return send(200, { id: v.id, merchant: v.merchant, owner: v.owner, cents: v.cents, currency: v.currency, status: v.status, revision: v.revision, outpoint: v.outpoint, frozen: v.frozen === 1 });
      }
      const route = Object.hasOwn(reserve, path) ? reserve[path] : undefined;
      if (!route) return send(404, { error: 'not found' });
      const r = route(body);
      return send(r.created ? 202 : 200, { operation: show(r.operation), created: r.created });
    } catch (e) {
      if (e instanceof AuthError) return send(401, { error: e.message });
      if (e instanceof Rejected) return send(409, { error: e.message });
      if (e instanceof SyntaxError) return send(400, { error: 'invalid json' });
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      return send(500, { error: 'internal error' });
    }
  });
}
