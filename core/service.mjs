// HTTP boundary. Nothing here trusts identity, merchant or payment claims in a body:
// identities come from signatures, merchants from payment-account bindings.
import {createServer} from 'node:http';
import {verifyIntent, verifyPaymentEvent, AuthError} from './auth.mjs';
import {Rejected} from './store.mjs';
const MAX = 16 * 1024;
async function body(req) {
  const parts = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > MAX) throw Object.assign(Error('body too large'), {status: 413}); parts.push(c); }
  return Buffer.concat(parts).toString('utf8');
}
const publicOp = o => ({id: o.id, kind: o.kind, voucherId: o.voucher_id, state: o.state, txid: o.txid});
/** paymentSecrets: Map of `${provider}/${account}` -> webhook secret, supplied by the environment. */
export function createService({store, audience, paymentSecrets = new Map(), clock = Date.now}) {
  const auth = (env, action, signers) => verifyIntent(env, {action, audience, network: store.network, signers, now: clock(), lookup: id => store.principal(id)?.public_key});
  const field = (env, k) => env?.intent?.payload?.[k];
  const key = env => env.intent.idempotencyKey;
  const routes = {
    '/v1/issue': env => { const m = field(env, 'merchant'), p = auth(env, 'issue', [m]); return store.reserveIssue(m, key(env), p); },
    '/v1/transfer': env => { const o = field(env, 'owner'), p = auth(env, 'transfer', [o]); return store.reserveTransfer(o, key(env), p); },
    '/v1/redeem': env => { const o = field(env, 'owner'), m = field(env, 'merchant'), p = auth(env, 'redeem', [o, m]); return store.reserveRedeem(o, m, key(env), p); },
  };
  return createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'}); res.end(JSON.stringify(value)); };
    try {
      const {pathname: path} = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && path === '/healthz') return send(200, {ok: true, network: store.network});
      if (req.method !== 'POST') return send(404, {error: 'not found'});
      const raw = await body(req);
      const pay = /^\/v1\/payments\/([\w-]{1,64})\/([\w-]{1,64})$/.exec(path);
      if (pay) {
        const e = verifyPaymentEvent(raw, req.headers['tick-signature'], paymentSecrets.get(`${pay[1]}/${pay[2]}`), clock());
        if (e.status !== 'succeeded') return send(202, {ignored: true});
        const p = store.recordPayment({provider: pay[1], account: pay[2], paymentId: e.paymentId, cents: e.cents, currency: e.currency});
        return send(200, {paymentIdentity: p.identity});
      }
      const parsed = JSON.parse(raw), env = parsed && typeof parsed === 'object' ? parsed : {};
      if (path === '/v1/read') {
        const who = field(env, 'principal'), p = auth(env, 'read', [who]), v = store.voucher(String(p.voucherId));
        if (!v || (v.owner !== who && v.merchant !== who)) return send(404, {error: 'not found'});
        return send(200, {id: v.id, merchant: v.merchant, owner: v.owner, cents: v.cents, currency: v.currency, status: v.status, revision: v.revision, outpoint: v.outpoint, frozen: !!v.frozen});
      }
      if (!Object.hasOwn(routes, path)) return send(404, {error: 'not found'});
      const r = routes[path](env); return send(r.created ? 202 : 200, {operation: publicOp(r.operation), created: r.created});
    } catch (e) {
      if (e instanceof AuthError) return send(401, {error: e.message});
      if (e instanceof Rejected) return send(409, {error: e.message});
      if (e instanceof SyntaxError) return send(400, {error: 'invalid json'});
      return send(e.status ?? 500, {error: e.status ? e.message : 'internal error'});
    }
  });
}
