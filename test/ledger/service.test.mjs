import { connect } from 'node:net';
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { createService, signIntent, signPaymentEvent } from '../../dist/ledger/index.js'; import { hex, pub, sign, terms, world } from './fixture.mjs';
const AUD = 'tick-test', SECRET = 'test-only-secret', paid = { paymentId: 'pay1', cents: 5000, currency: 'USD', status: 'succeeded' };
async function api(t) {
  const w = world(t), s = createService({ store: w.store, chain: w.chain, audience: AUD, paymentSecrets: new Map([['testpay/acct_cafe', SECRET]]) }); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close()); const base = `http://127.0.0.1:${s.address().port}`;
  const post = async (p, body, headers = {}) => { const r = await fetch(base + p, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers }); return { status: r.status, body: await r.json() }; };
  const env = (action, payload, signers, over = {}) => { const now = Date.now(), intent = { action, audience: AUD, network: 'simulation', issuedAt: now, expiresAt: now + 60000, idempotencyKey: 'key-0123456789-' + action, payload, ...over }; return { intent, signatures: Object.fromEntries(signers.map((x) => [pub(x), signIntent(intent, x.priv)])) }; };
  const event = (e, secret = SECRET, at) => { const b = JSON.stringify(e); return post('/v1/payments/testpay/acct_cafe', b, { 'tick-signature': signPaymentEvent(b, secret, at) }); };
  const submit = (operationId, s2) => post('/v1/submit', { operationId, rawTx: hex(s2.tx.raw), sources: w.fund(s2).sources.map(hex) }); return { ...w, base, post, env, event, send: submit };
}
test('full signed lifecycle over HTTP; the server never sees a private key', async (t) => {
  const a = await api(t), { cafe, alice } = a.k, p = (await a.event(paid)).body.paymentIdentity, issue = a.env('issue', { merchantKey: pub(cafe), owner: pub(alice), cents: 5000, termsHash: terms, paymentIdentity: p }, [cafe]); const r = await a.post('/v1/issue', issue); assert.equal(r.status, 202); assert.equal((await a.post('/v1/issue', issue)).status, 200);
  const voucherId = r.body.operation.voucherId; assert.equal((await a.send(r.body.operation.id, sign.issue({ merchant: cafe, owner: alice, voucherId }))).status, 202); await a.drain(); const v = (await a.post('/v1/read', a.env('read', { key: pub(alice), voucherId }, [alice]))).body; assert.equal(v.status, 'active');
  const q = { owner: pub(alice), merchantKey: pub(cafe), voucherId, outpoint: v.outpoint }; assert.equal((await a.post('/v1/redeem', a.env('redeem', q, [alice]))).status, 401); assert.equal((await a.post('/v1/redeem', a.env('redeem', q, [cafe]))).status, 401); const d = await a.post('/v1/redeem', a.env('redeem', q, [alice, cafe])); assert.equal(d.status, 202); assert.equal((await a.send(d.body.operation.id, a.mkRedeem(v))).status, 202); await a.drain(); assert.equal(a.store.voucher(voucherId).status, 'redeemed');
});
test('forged, altered, expired and wrongly scoped intents are refused', async (t) => {
  const a = await api(t), v = await a.issued(1), { alice, eve, bob } = a.k, q = { owner: v.owner, voucherId: v.id, outpoint: v.outpoint, newOwner: pub(eve) }, go = async (e) => (await a.post('/v1/transfer', e)).status, forged = a.env('transfer', q, [eve]); forged.signatures[v.owner] = forged.signatures[pub(eve)]; assert.equal(await go(forged), 401);
  const altered = a.env('transfer', { ...q, newOwner: pub(bob) }, [alice]); altered.intent.payload.newOwner = pub(eve); assert.equal(await go(altered), 401); const n = Date.now(); for (const over of [{ issuedAt: n - 120000, expiresAt: n - 1 }, { expiresAt: n + 86400000 }, { audience: 'other' }, { network: 'mainnet' }, { network: 'testnet' }, { action: 'redeem' }, { idempotencyKey: 'short' }]) assert.equal(await go(a.env('transfer', q, [alice], over)), 401); assert.equal(a.store.voucher(v.id).owner, v.owner);
});
test('knowing an operation id does not let a stranger submit for it', async (t) => { const a = await api(t), v = await a.issued(1), q = { owner: v.owner, voucherId: v.id, outpoint: v.outpoint, newOwner: pub(a.k.bob) }, r = await a.post('/v1/transfer', a.env('transfer', q, [a.k.alice])), id = r.body.operation.id; assert.equal((await a.send(id, a.mkTransfer(v, a.k.eve, { owner: a.k.eve }))).status, 409); assert.equal((await a.post('/v1/cancel', a.env('cancel', { key: pub(a.k.eve), operationId: id }, [a.k.eve]))).status, 409); assert.equal((await a.post('/v1/cancel', a.env('cancel', { key: v.owner, operationId: id }, [a.k.alice]))).status, 200); });
test('payment events: forged, stale and non-final create nothing; two events for one payment give one identity', async (t) => { const a = await api(t); assert.equal((await a.event(paid, 'wrong')).status, 401); assert.equal((await a.event(paid, SECRET, Date.now() - 600000)).status, 401); assert.equal((await a.event({ ...paid, status: 'pending' })).status, 202); assert.equal(a.store.db.prepare('SELECT count(*) n FROM payments').get().n, 0); const x = await a.event({ ...paid, eventId: 'evt_1' }), y = await a.event({ ...paid, eventId: 'evt_2' }); assert.equal(x.body.paymentIdentity, y.body.paymentIdentity); });
test('a captured transfer intent cannot be replayed after the voucher returns to the signer', async (t) => { const a = await api(t), v = await a.issued(1), first = a.env('transfer', { owner: v.owner, voucherId: v.id, outpoint: v.outpoint, newOwner: pub(a.k.bob) }, [a.k.alice]), r = await a.post('/v1/transfer', first); await a.send(r.body.operation.id, a.mkTransfer(v, a.k.bob)); await a.drain(); await a.move(a.store.voucher(v.id), a.k.alice); assert.equal((await a.post('/v1/transfer', first)).body.created, false); await a.drain(); assert.equal(a.store.voucher(v.id).owner, pub(a.k.alice)); });
test('strangers cannot read; malformed and oversized bodies never cause a 500', async (t) => { const a = await api(t), v = await a.issued(1); assert.equal((await a.post('/v1/read', a.env('read', { key: pub(a.k.eve), voucherId: v.id }, [a.k.eve]))).status, 404); assert.equal((await a.post('/v1/issue', 'x'.repeat(600000))).status, 413); assert.equal((await a.post('/v1/issue', '{')).status, 400);
  for (const path of ['issue', 'transfer', 'redeem', 'read', 'cancel']) for (const b of ['null', '{}', '[]', '7', '{"intent":7}', '{"intent":{"payload":null},"signatures":{}}']) assert.equal((await a.post(`/v1/${path}`, b)).status, 401, path + b); for (const b of ['null', '{}', '{"operationId":1,"rawTx":"zz","sources":[]}', '{"operationId":"x","rawTx":"00","sources":[7]}']) assert.equal((await a.post('/v1/submit', b)).status, 409, b); });

// An oversized streaming request must receive a real JSON 413, not a reset or timeout.
test('body limit returns 413 for fixed and chunked requests and preserves service availability', async (t) => {
  const a = await api(t);
  for (let i = 0; i < 3; i++) {
    for (const chunked of [false, true]) {
      const body = chunked ? new ReadableStream({ start(controller) { for (let j = 0; j < 10; j++) controller.enqueue(new Uint8Array(60000)); controller.close(); } }) : 'x'.repeat(600000);
      const response = await fetch(a.base + '/v1/issue', { method: 'POST', body, ...(chunked ? { duplex: 'half' } : {}), signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 413);
      assert.equal((await response.json()).error, 'body too large');
    }
  }
  const health = await fetch(a.base + '/healthz', { signal: AbortSignal.timeout(5000) });
  assert.equal(health.status, 200); assert.equal((await health.json()).ok, true);
  assert.equal((await a.post('/v1/issue', '{')).status, 400);
});

// Raw sockets, because fetch reads the answer while it is still uploading and so hides a lost one.
const rawPost = (base, head, chunks = []) => new Promise((resolve) => {
  const started = Date.now(), c = connect(Number(new URL(base).port), '127.0.0.1'); let out = '', error = '', firstByteMs = null;
  c.setTimeout(9000, () => c.destroy()); c.on('data', (d) => { firstByteMs ??= Date.now() - started; out += d; if (!chunks.length) c.end(); }); c.on('error', (e) => { error = e.code; });
  c.on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(out)?.[1] ?? 0), body: out.split('\r\n\r\n')[1] ?? '', error, firstByteMs }));
  if (chunks.length) c.pause();
  c.on('connect', async () => { c.write(`POST /v1/issue HTTP/1.1\r\nHost: x\r\n${head}\r\n\r\n`); for (const b of chunks) { if (c.destroyed) break; await new Promise((ok) => c.write(b, () => ok())); } c.resume(); });
});
test('a client that uploads everything before reading still gets its 413', async (t) => {
  const a = await api(t), part = Buffer.alloc(50000, 120), framed = Buffer.concat([Buffer.from('c350\r\n'), part, Buffer.from('\r\n')]);
  for (const count of [12, 400]) for (const chunked of [false, true]) {
    const r = await rawPost(a.base, chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${count * part.length}`, chunked ? [...Array(count).fill(framed), Buffer.from('0\r\n\r\n')] : Array(count).fill(part));
    assert.deepEqual([r.status, r.error, r.body], [413, '', '{"error":"body too large"}'], `${count} parts, chunked ${chunked}`);
  }
});
test('a declared oversized body is refused at once; the limit is exact; bad requests do not affect authorization', async (t) => {
  const a = await api(t), { cafe, alice, eve } = a.k;
  const huge = await rawPost(a.base, 'Content-Length: 999999999'); assert.equal(huge.status, 413); assert.ok(huge.firstByteMs < 2000, `answered after ${huge.firstByteMs} ms`);
  assert.equal((await a.post('/v1/issue', ' '.repeat(512 * 1024 - 4) + 'null')).status, 401); assert.equal((await a.post('/v1/issue', ' '.repeat(512 * 1024 - 3) + 'null')).status, 413);
  assert.equal((await rawPost(a.base, 'Transfer-Encoding: chunked', [Buffer.from('ZZ\r\n')])).status, 400);
  const p = (await a.event(paid)).body.paymentIdentity, payload = { merchantKey: pub(cafe), owner: pub(alice), cents: 5000, termsHash: terms, paymentIdentity: p };
  assert.equal((await a.post('/v1/issue', a.env('issue', payload, [eve]))).status, 401);
  const padded = { ...a.env('issue', payload, [cafe]), padding: 'x'.repeat(600000) }; assert.equal((await a.post('/v1/issue', padded)).status, 413);
  const good = await a.post('/v1/issue', a.env('issue', payload, [cafe])); assert.equal(good.status, 202); assert.equal(good.body.created, true);
});
test('oversized bodies get their 413 answer every time, and the connection stays usable', async (t) => { const a = await api(t); for (let i = 0; i < 25; i++) { assert.equal((await a.post('/v1/issue', 'x'.repeat(600000 + i * 100000))).status, 413); assert.equal((await a.post('/v1/issue', 'null')).status, 401); } });
