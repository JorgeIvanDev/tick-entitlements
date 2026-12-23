// HTTP boundary. Identity comes from signatures, the merchant from its registered key, and the
// payment from the provider's signed event. Nothing in a body is believed on its own.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { hexToBytes } from '../protocol/bytes.js';
import { AuthError, verifyIntent, verifyPaymentEvent } from './auth.js';
import type { Intent } from './auth.js';
import { Rejected, Unavailable } from './store.js';
import type { Operation, Reservation, Store } from './store.js';
import type { ChainPort } from './worker.js';

const MAX_BODY = 512 * 1024;
const DRAIN_MS = 5000;
class BodyTooLarge extends Error {}
async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let n = 0;
  if (Number(req.headers['content-length']) > MAX_BODY) throw new BodyTooLarge('body too large');
  // Returning early from the default iterator destroys the request/socket before a 413 can be sent.
  for await (const c of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) { n += c.length; if (n > MAX_BODY) throw new BodyTooLarge('body too large'); parts.push(c); }
  return Buffer.concat(parts).toString('utf8');
}
/**
 * Sends the whole 413 at once, then discards what the client is still uploading before closing.
 * Closing with unread data resets the connection, and a client that finishes its upload before
 * reading would lose the answer. The wait is bounded so a slow sender cannot hold the socket.
 */
function refuseBody(req: IncomingMessage, res: ServerResponse, message: string): void {
  const text = JSON.stringify({ error: message });
  res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text), connection: 'close' });
  res.write(text);
  const finish = (): void => { clearTimeout(timer); res.end(); };
  const timer = setTimeout(finish, DRAIN_MS);
  req.once('end', finish).once('close', finish).on('error', finish);
  if (req.readableEnded || req.destroyed) finish(); else req.resume();
}
const hex = (v: unknown): Uint8Array => { if (typeof v !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(v)) throw new Rejected('expected hex'); return hexToBytes(v); };
const show = (o: Operation) => ({ id: o.id, kind: o.kind, voucherId: o.voucher_id, state: o.state, txid: o.txid });

/** chain, minConfirmations: used to check submitted coins. paymentSecrets: `${provider}/${account}` -> webhook secret, supplied by the environment. */
export function createService(o: { store: Store; chain: Pick<ChainPort, 'evidence' | 'headers'>; audience: string; minConfirmations?: number; paymentSecrets?: ReadonlyMap<string, string>; clock?: () => number }): Server {
  const { store, chain, audience, minConfirmations = 1, paymentSecrets = new Map<string, string>(), clock = Date.now } = o;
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
      // Both need no separate authentication: the transaction itself carries the required signatures.
      if (path === '/v1/submit' || path === '/v1/release') {
        if (!Array.isArray(body.sources) || body.sources.length > 32) throw new Rejected('sources must be a list of at most 32');
        const id = String(body.operationId), rawTx = hex(body.rawTx), sources = body.sources.map(hex);
        return send(202, { operation: show(await (path === '/v1/submit' ? store.submit(id, rawTx, sources, chain, minConfirmations) : store.submitRelease(id, rawTx, sources, chain, minConfirmations))) });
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
      if (e instanceof Unavailable) return send(503, { error: e.message });
      if (e instanceof SyntaxError) return send(400, { error: 'invalid json' });
      if (e instanceof BodyTooLarge) return refuseBody(req, res, e.message);
      return send(500, { error: 'internal error' });
    }
  });
}
