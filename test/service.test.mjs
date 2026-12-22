import {test} from 'node:test'; import assert from 'node:assert/strict'; import {createService} from '../core/service.mjs'; import {signIntent, signPaymentEvent} from '../core/auth.mjs'; import {world, terms} from './helpers/fixture.mjs';
const AUD = 'tick-test', SECRET = 'test-only-secret';
async function api(t) {
  const w = world(t), s = createService({store: w.store, audience: AUD, paymentSecrets: new Map([['testpay/acct_cafe', SECRET]])});
  await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close()); const base = `http://127.0.0.1:${s.address().port}`;
  const post = async (p, body, headers = {}) => { const r = await fetch(base + p, {method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers}); return {status: r.status, body: await r.json()}; };
  const env = (action, payload, signers, over = {}) => { const now = Date.now(), intent = {action, audience: AUD, network: 'simulation', issuedAt: now, expiresAt: now + 60000, idempotencyKey: 'key-0123456789-' + action, payload, ...over}; return {intent, signatures: Object.fromEntries(signers.map(x => [x, signIntent(intent, w.keys[x])]))}; };
  const event = (e, secret = SECRET, at) => { const b = JSON.stringify(e); return post('/v1/payments/testpay/acct_cafe', b, {'tick-signature': signPaymentEvent(b, secret, at)}); };
  return {...w, post, env, event};
}
const paid = {paymentId: 'pay1', cents: 5000, currency: 'USD', status: 'succeeded'};
test('signed lifecycle over HTTP; redemption needs both signatures', async t => {
  const a = await api(t), p = (await a.event(paid)).body.paymentIdentity, issue = a.env('issue', {merchant: 'cafe', voucherId: 'v1', owner: 'alice', cents: 5000, termsHash: terms, paymentIdentity: p}, ['cafe']);
  assert.equal((await a.post('/v1/issue', issue)).status, 202); assert.equal((await a.post('/v1/issue', issue)).status, 200); await a.drain();
  const v = (await a.post('/v1/read', a.env('read', {principal: 'alice', voucherId: 'v1'}, ['alice']))).body, r = {owner: 'alice', merchant: 'cafe', voucherId: 'v1', outpoint: v.outpoint};
  assert.equal((await a.post('/v1/redeem', a.env('redeem', r, ['alice']))).status, 401); assert.equal((await a.post('/v1/redeem', a.env('redeem', r, ['cafe']))).status, 401);
  assert.equal((await a.post('/v1/redeem', a.env('redeem', r, ['alice', 'cafe']))).status, 202); await a.drain(); assert.equal(a.store.voucher('v1').status, 'redeemed');
});
test('forged, altered, expired, wrong-audience, wrong-network and wrong-action intents are refused', async t => {
  const a = await api(t), v = await a.issued(1), q = {owner: 'alice', voucherId: 'v1', outpoint: v.outpoint, newOwner: 'eve'}, go = async e => (await a.post('/v1/transfer', e)).status;
  const forged = a.env('transfer', q, ['eve']); forged.signatures.alice = forged.signatures.eve; assert.equal(await go(forged), 401);
  const altered = a.env('transfer', {...q, newOwner: 'bob'}, ['alice']); altered.intent.payload.newOwner = 'eve'; assert.equal(await go(altered), 401);
  const n = Date.now(); for (const over of [{issuedAt: n - 120000, expiresAt: n - 1}, {expiresAt: n + 86400000}, {audience: 'other'}, {network: 'mainnet'}, {network: 'testnet'}, {action: 'redeem'}, {idempotencyKey: 'short'}]) assert.equal(await go(a.env('transfer', q, ['alice'], over)), 401);
  a.store.deactivatePrincipal('alice'); assert.equal(await go(a.env('transfer', q, ['alice'])), 401); assert.equal(a.store.voucher('v1').owner, 'alice');
});
test('payment events: forged, stale and non-final events create nothing; redelivery is idempotent', async t => {
  const a = await api(t); assert.equal((await a.event(paid, 'wrong')).status, 401); assert.equal((await a.event(paid, SECRET, Date.now() - 600000)).status, 401); assert.equal((await a.event({...paid, status: 'pending'})).status, 202);
  assert.equal(a.store.db.prepare('SELECT count(*) n FROM payments').get().n, 0);
  // Two different webhook events about one payment object map to one identity.
  const x = await a.event({...paid, eventId: 'evt_1'}), y = await a.event({...paid, eventId: 'evt_2'}); assert.equal(x.body.paymentIdentity, y.body.paymentIdentity);
});
test('captured transfer intent cannot be replayed after the voucher returns to the signer', async t => {
  const a = await api(t), v = await a.issued(1), first = a.env('transfer', {owner: 'alice', voucherId: 'v1', outpoint: v.outpoint, newOwner: 'bob'}, ['alice']);
  await a.post('/v1/transfer', first); await a.drain(); a.store.reserveTransfer('bob', 'back', {voucherId: 'v1', outpoint: a.store.voucher('v1').outpoint, newOwner: 'alice'}); await a.drain();
  const r = await a.post('/v1/transfer', first); assert.equal(r.body.created, false); await a.drain(); assert.equal(a.store.voucher('v1').owner, 'alice');
});
test('strangers cannot read; oversized and malformed bodies are refused', async t => {
  const a = await api(t); await a.issued(1); assert.equal((await a.post('/v1/read', a.env('read', {principal: 'eve', voucherId: 'v1'}, ['eve']))).status, 404);
  assert.equal((await a.post('/v1/issue', 'x'.repeat(20000))).status, 413); assert.equal((await a.post('/v1/issue', '{')).status, 400); for (const b of ['null', '{}', '[]']) assert.equal((await a.post('/v1/issue', b)).status, 401);
});
