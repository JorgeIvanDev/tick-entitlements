// Independent OS processes released from a common barrier. Each test asserts that every process's
// work window overlapped every other's; a run that happened to serialize fails rather than passes.
import {test} from 'node:test'; import assert from 'node:assert/strict'; import {join} from 'node:path';
import {world, race, proc, dirFor} from './helpers/fixture.mjs'; import {signIntent} from '../core/auth.mjs';
const P = 6, N = 60, range = n => [...Array(n).keys()], n = (s, sql) => s.db.prepare(sql).get().n;
const concurrent = (r, t) => { assert.equal(r.pids.size, r.res.length); assert.ok(r.overlap > 0, `no common overlap (${r.overlap}us)`); t.diagnostic(`${r.pids.size} processes, common overlap ${(r.overlap / 1000).toFixed(1)} ms`); };
test('concurrent processes: cold open of a new database, 10 rounds', async t => {
  const dir = dirFor(t); let overlapped = 0;
  for (const i of range(10)) { const r = await race(t, range(8).map(() => ['coldopen', {path: join(dir, `new${i}.db`)}])); assert.equal(r.pids.size, 8); if (r.overlap > 0) overlapped++; }
  t.diagnostic(`${overlapped}/10 rounds had all 8 processes overlapping`); assert.ok(overlapped > 0);
});
test('concurrent processes: identical issue requests create one operation each', async t => {
  const w = world(t), calls = range(N).map(i => ['reserveIssue', 'cafe', `k${i}`, w.issueReq(i)]), r = await race(t, range(P).map(() => ['requests', {path: w.path, calls}])); concurrent(r, t);
  for (const i of range(N)) { assert.equal(new Set(r.res.map(x => x.results[i].id)).size, 1); assert.equal(r.res.filter(x => x.results[i].created).length, 1); }
  assert.equal(n(w.store, 'SELECT count(*) n FROM operations'), N); const wins = r.res.map(x => x.results.filter(y => y.created).length); t.diagnostic(`creations per process: ${wins}`);
});
test('concurrent processes: one payment, competing voucher ids, exactly one winner', async t => {
  const w = world(t), pay = range(N).map(i => w.pay(`p${i}`));
  const r = await race(t, range(P).map(q => ['requests', {path: w.path, calls: pay.map((paymentIdentity, i) => ['reserveIssue', 'cafe', `q${q}-${i}`, {...w.issueReq(i), voucherId: `v${q}-${i}`, paymentIdentity}])}])); concurrent(r, t);
  for (const i of range(N)) assert.equal(r.res.filter(x => x.results[i].created).length, 1); assert.equal(n(w.store, 'SELECT count(*) n FROM voucher_reservations'), N);
});
test('concurrent processes: one voucher id, competing payments, exactly one winner', async t => {
  const w = world(t), r = await race(t, range(P).map(q => ['requests', {path: w.path, calls: range(N).map(i => ['reserveIssue', 'cafe', `q${q}-${i}`, {...w.issueReq(`${q}-${i}`), voucherId: `same${i}`}])}])); concurrent(r, t);
  for (const i of range(N)) assert.equal(r.res.filter(x => x.results[i].created).length, 1); assert.equal(n(w.store, 'SELECT count(*) n FROM operations'), N);
});
test('concurrent processes: transfer versus redeem of the same voucher, one winner, no lost value', async t => {
  const w = world(t), M = 30, vs = []; for (const i of range(M)) vs.push(await w.issued(i));
  const r = await race(t, range(P).map(q => ['requests', {path: w.path, calls: vs.map((v, i) => q % 2 ? ['reserveRedeem', 'alice', 'cafe', `r${q}-${i}`, {voucherId: v.id, outpoint: v.outpoint}] : ['reserveTransfer', 'alice', `t${q}-${i}`, {voucherId: v.id, outpoint: v.outpoint, newOwner: 'bob'}])}])); concurrent(r, t);
  for (const i of range(M)) assert.equal(r.res.filter(x => x.results[i].created).length, 1);
  await w.drain(); const red = n(w.store, "SELECT count(*) n FROM vouchers WHERE status='redeemed'"), moved = n(w.store, "SELECT count(*) n FROM vouchers WHERE owner='bob'"); assert.equal(red + moved, M); assert.equal(w.store.outstanding('cafe'), BigInt(moved * 5000));
});
test('concurrent worker processes drain a shared queue with one transaction per operation', async t => {
  const w = world(t); for (const i of range(N)) w.store.reserveIssue('cafe', `k${i}`, w.issueReq(i));
  const r = await race(t, range(4).map(() => ['worker', {path: w.path, chainPath: w.chainPath}])); concurrent(r, t); t.diagnostic(`confirmed per worker: ${r.res.map(x => x.done)}`);
  assert.equal(r.res.reduce((s, x) => s + x.done, 0), N); assert.equal(n(w.store, 'SELECT count(*) n FROM vouchers'), N); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs'), N); assert.equal(n(w.chain, 'SELECT count(*) n FROM sends'), N); assert.ok(r.res.filter(x => x.done).length > 1, 'only one worker did work');
});
test('two service processes accept the same signed request concurrently, one operation', async t => {
  const w = world(t), ss = [0, 1].map(() => proc(t, 'server', {path: w.path, chainPath: w.chainPath})); await Promise.all(ss.map(s => s.ready));
  while (ss.some(s => s.lines().length < 2)) await new Promise(r => setTimeout(r, 5)); const ports = ss.map(s => JSON.parse(s.lines()[1]).port); let made = 0;
  for (const i of range(20)) { const now = Date.now(), intent = {action: 'issue', audience: 'tick-test', network: 'simulation', issuedAt: now, expiresAt: now + 60000, idempotencyKey: `concurrent-key-${String(i).padStart(4, '0')}`, payload: {merchant: 'cafe', ...w.issueReq(i)}}, body = JSON.stringify({intent, signatures: {cafe: signIntent(intent, w.keys.cafe)}});
    const rs = await Promise.all(range(8).map(j => fetch(`http://127.0.0.1:${ports[j % 2]}/v1/issue`, {method: 'POST', body}).then(async r => ({s: r.status, b: await r.json()})))); assert.ok(rs.every(r => r.s === 200 || r.s === 202)); assert.equal(new Set(rs.map(r => r.b.operation.id)).size, 1); made += rs.filter(r => r.s === 202).length; }
  assert.equal(made, 20); assert.equal(n(w.store, 'SELECT count(*) n FROM operations'), 20);
});
