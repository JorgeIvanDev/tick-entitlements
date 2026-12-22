import {test} from 'node:test'; import assert from 'node:assert/strict'; import {join} from 'node:path';
import {Store, Fenced} from '../core/store.mjs'; import {serializeTx} from '../core/tx.mjs'; import {simBuilder} from '../sim/chain.mjs'; import {world, dirFor, terms} from './helpers/fixture.mjs';
const count = (s, sql) => s.db.prepare(sql).get().n;
test('issue, transfer, redeem projects durable state and survives reopen', async t => {
  const w = world(t), v = await w.issued(1); assert.equal(v.owner, 'alice'); assert.equal(w.store.outstanding('cafe'), 5000n);
  w.store.reserveTransfer('alice', 'x1', {voucherId: 'v1', outpoint: v.outpoint, newOwner: 'bob'}); await w.drain();
  const s2 = new Store(w.path, {network: 'simulation'}); t.after(() => s2.close());
  const v2 = s2.voucher('v1'); assert.deepEqual([v2.owner, v2.revision, v2.cents], ['bob', 1, 5000]);
  s2.reserveRedeem('bob', 'cafe', 'r1', {voucherId: 'v1', outpoint: v2.outpoint}); await w.drain();
  assert.equal(s2.voucher('v1').status, 'redeemed'); assert.equal(s2.outstanding('cafe'), 0n);
});
test('mainnet store is refused and a database cannot change network', t => {
  const p = join(dirFor(t), 'x.db'); for (const network of ['mainnet', 'main', undefined]) assert.throws(() => new Store(p, {network}), /not permitted/);
  new Store(p, {network: 'simulation'}).close(); assert.throws(() => new Store(p, {network: 'testnet'}), /another network/);
});
test('payment identity is global: merchant comes from the account binding, not the caller', t => {
  const w = world(t), id = w.pay('shared');
  assert.throws(() => w.store.reserveIssue('gym', 'g1', w.issueReq(1, {paymentIdentity: id})), /not verified for this merchant/);
  assert.equal(w.store.reserveIssue('cafe', 'c1', w.issueReq(1, {paymentIdentity: id})).created, true);
  assert.throws(() => w.store.bindPaymentAccount('testpay', 'acct_cafe', 'gym'), /UNIQUE/);
  assert.throws(() => w.pay('zz', 1, 'acct_unbound'), /unbound/); assert.throws(() => w.pay('shared', 9999), /amount changed/);
});
test('unverified payment, wrong amount, unknown owner, duplicate voucher id are refused', t => {
  const w = world(t), {store} = w;
  assert.throws(() => store.reserveIssue('cafe', 'a', w.issueReq(1, {paymentIdentity: 'f'.repeat(64)})), /not verified/);
  assert.throws(() => store.reserveIssue('cafe', 'b', w.issueReq(1, {cents: 4999})), /amount mismatch/);
  assert.throws(() => store.reserveIssue('cafe', 'c', w.issueReq(1, {owner: 'nobody'})), /unknown owner/);
  store.reserveIssue('cafe', 'd', w.issueReq(1)); assert.throws(() => store.reserveIssue('cafe', 'e', w.issueReq(2, {voucherId: 'v1'})), /already reserved/);
});
test('sequential retry returns the same operation; changed content is refused', t => {
  const w = world(t), a = w.store.reserveIssue('cafe', 'k', w.issueReq(1)), b = w.store.reserveIssue('cafe', 'k', w.issueReq(1)), c = w.store.reserveIssue('cafe', 'other-key', w.issueReq(1));
  assert.deepEqual([a.created, b.created, c.created], [true, false, false]); assert.equal(b.operation.id, a.operation.id); assert.equal(c.operation.id, a.operation.id);
  assert.throws(() => w.store.reserveIssue('cafe', 'k', w.issueReq(1, {owner: 'bob'})), /mismatch/);
});
test('stale outpoint, wrong owner, wrong merchant and in-flight voucher are refused', async t => {
  const w = world(t), v = await w.issued(1), o = v.outpoint, s = w.store;
  assert.throws(() => s.reserveTransfer('eve', 'a', {voucherId: 'v1', outpoint: o, newOwner: 'eve'}), /unauthorized/);
  assert.throws(() => s.reserveTransfer('alice', 'b', {voucherId: 'v1', outpoint: 'x:0', newOwner: 'bob'}), /stale/);
  assert.throws(() => s.reserveRedeem('alice', 'gym', 'c', {voucherId: 'v1', outpoint: o}), /unauthorized/);
  s.reserveTransfer('alice', 'd', {voucherId: 'v1', outpoint: o, newOwner: 'bob'});
  assert.throws(() => s.reserveRedeem('alice', 'cafe', 'e', {voucherId: 'v1', outpoint: o}), /in flight/);
});
test('candidate must spend the voucher and carry the exact commitment, and is immutable', async t => {
  const w = world(t), v = await w.issued(1); w.store.reserveTransfer('alice', 'a', {voucherId: 'v1', outpoint: v.outpoint, newOwner: 'bob'});
  const op = w.store.claim('w', 60000), need = w.store.requirements(op);
  const no = simBuilder.build(op, {...need, spends: null}); assert.throws(() => w.store.persist(op, no.rawTx, 0), /does not spend/);
  const bad = simBuilder.build(op, {...need, commitment: 'b'.repeat(64)}); assert.throws(() => w.store.persist(op, bad.rawTx, 0), /commitment/);
  const ok = simBuilder.build(op, need); assert.throws(() => w.store.persist(op, ok.rawTx, 5), /commitment/); w.store.persist(op, ok.rawTx, 0);
  assert.throws(() => w.store.persist(op, simBuilder.build(op, need).rawTx, 0), /already fixed/);
  assert.throws(() => w.store.db.prepare('UPDATE operations SET candidate=? WHERE id=?').run(ok.rawTx.subarray(1), op.id), /immutable/);
});
test('database triggers block edited terms, resurrection, revision skips and audit tampering', async t => {
  const w = world(t), v = await w.issued(1), x = sql => () => w.store.db.exec(sql);
  assert.throws(x('UPDATE vouchers SET cents=1'), /immutable/); assert.throws(x("UPDATE vouchers SET owner='eve'"), /revision/); assert.throws(x('DELETE FROM vouchers'), /permanent/);
  assert.throws(x('DELETE FROM events'), /append-only/); assert.throws(x("UPDATE events SET event='x'"), /append-only/);
  w.store.reserveRedeem('alice', 'cafe', 'r', {voucherId: 'v1', outpoint: v.outpoint}); await w.drain();
  assert.throws(x("UPDATE vouchers SET status='active',revision=revision+1"), /terminal/);
});
test('expired lease is fenced; new owner continues', t => {
  let now = 1e6; const w = world(t, {clock: () => now}); w.store.reserveIssue('cafe', 'k', w.issueReq(1));
  const a = w.store.claim('A', 100); assert.equal(w.store.claim('B', 100), null); now += 101;
  const b = w.store.claim('B', 100); assert.equal(b.fence, a.fence + 1); const c = simBuilder.build(b, w.store.requirements(b));
  assert.throws(() => w.store.persist(a, c.rawTx, 0), Fenced); assert.throws(() => w.store.release(a), Fenced); w.store.persist(b, c.rawTx, 0);
});
test('caller assertion is not evidence; unknown stays unknown through an outage', async t => {
  const w = world(t); w.store.reserveIssue('cafe', 'k', w.issueReq(1));
  const down = {broadcast() { throw Error('offline'); }, evidence: () => null, headers: w.chain.headers};
  const r = await w.work({chain: down, retryMs: 0}); assert.equal(r.state, 'unknown'); assert.equal(w.store.voucher('v1'), undefined);
  const op = w.store.claim('w', 60000);
  for (const e of [undefined, 'verified', {}, {proof: {height: 0, index: 0, nodes: []}}]) await assert.rejects(w.store.reconcile(op, e, w.chain.headers, 1));
  assert.equal(w.store.operation(op.id).state, 'unknown'); w.store.release(op); await w.drain(); assert.equal(w.store.voucher('v1').status, 'active');
});
test('lost broadcast response is resolved by evidence without a second transaction', async t => {
  const w = world(t); w.store.reserveIssue('cafe', 'k', w.issueReq(1));
  const lossy = {broadcast(r) { w.chain.broadcast(r); throw Error('timeout'); }, evidence: r => w.chain.evidence(r), headers: w.chain.headers};
  assert.equal((await w.work({chain: lossy})).state, 'confirmed'); assert.equal(count(w.chain, 'SELECT count(*) n FROM txs'), 1);
});
test('confirmed double spend becomes conflict and freezes the voucher', async t => {
  const w = world(t), v = await w.issued(1);
  w.chain.broadcast(serializeTx({inputs: [{outpoint: v.outpoint}], outputs: [{satoshis: 1, script: Buffer.from([0x51])}]}));
  w.store.reserveTransfer('alice', 'k', {voucherId: 'v1', outpoint: v.outpoint, newOwner: 'bob'});
  assert.equal((await w.work()).state, 'conflict'); const n = w.store.voucher('v1'); assert.deepEqual([n.owner, n.frozen], ['alice', 1]);
  assert.throws(() => w.store.reserveRedeem('alice', 'cafe', 'z', {voucherId: 'v1', outpoint: v.outpoint}), /frozen/);
});
test('reorg invalidates the proof and freezes the voucher (no automatic reversal)', async t => {
  const w = world(t), v = await w.issued(1); assert.deepEqual(await w.store.auditProofs(w.chain.headers, 1), []);
  w.chain.reorgTip(); assert.equal((await w.store.auditProofs(w.chain.headers, 1)).length, 1);
  assert.throws(() => w.store.reserveTransfer('alice', 'k', {voucherId: 'v1', outpoint: v.outpoint, newOwner: 'bob'}), /frozen/);
});
test('confirmation depth is enforced', async t => {
  const w = world(t); w.store.reserveIssue('cafe', 'k', w.issueReq(1));
  assert.match((await w.work({minConfirmations: 2, retryMs: 0})).error, /insufficient confirmations/); w.chain.mine(); assert.equal((await w.work({minConfirmations: 2})).state, 'confirmed');
});
test('only a never-built transfer can be cancelled', async t => {
  const w = world(t), v = await w.issued(1), q = {voucherId: 'v1', outpoint: v.outpoint, newOwner: 'bob'};
  const {operation} = w.store.reserveTransfer('alice', 'k', q), claimed = w.store.claim('w', 60000);
  assert.throws(() => w.store.cancel(operation.id, 'eve'), /cannot/); w.store.cancel(operation.id, 'alice');
  assert.throws(() => w.store.persist(claimed, simBuilder.build(claimed, w.store.requirements(claimed)).rawTx, 0), Fenced);
  assert.equal(w.store.reserveTransfer('alice', 'k2', q).created, true);
});
