// Every ordinary coin a transaction spends must already be in a block, and the fee must be one that
// miners accept. (mineable.test.mjs covers the other reasons for which nodes refuse a transaction.) Otherwise a fee payer could lock someone's voucher behind a transaction that can be
// neither mined nor released.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { Store, Unavailable, createService } from '../../dist/ledger/index.js';
import { fundingTx, hex, key, pub, sign, world } from './fixture.mjs';

/** Submits exactly what it is given. The fixture's own `submit` puts the coins in a block first. */
const send = (w, op, s, chain = w.chain, min = 1) => w.store.submit(op.id, s.tx.raw, s.sources, chain, min);
const mine = (w, s) => { for (const raw of s.sources) w.chain.fund(raw); };
const reserve = (w, v, idem = 'k') => w.store.reserveTransfer(v.owner, idem, { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }).operation;
const held = (w) => w.store.db.prepare('SELECT count(*) n FROM spent_inputs').get().n;

test('a fee coin nobody can find is refused, and the voucher is not locked by it', async (t) => {
  const w = world(t), v = await w.issued(1), op = reserve(w, v), s = w.mkTransfer(v, w.k.bob, { funding: fundingTx(w.k.eve, 1) }), before = held(w);
  await assert.rejects(send(w, op, s), /needs 1 confirmation first/);
  assert.deepEqual([w.store.operation(op.id).state, w.store.operation(op.id).candidate, held(w)], ['reserved', null, before]);
  w.store.cancel(op.id, v.owner);
  assert.equal((await w.move(v, w.k.bob, 'with a real coin')).owner, pub(w.k.bob));
});

test('the same transaction is accepted once its coin is in a block with enough confirmations', async (t) => {
  const w = world(t), v = await w.issued(1), op = reserve(w, v), s = w.mkTransfer(v, w.k.bob);
  await assert.rejects(send(w, op, s), /needs 1 confirmation first/); mine(w, s);
  await assert.rejects(send(w, op, s, w.chain, 2), /needs 2 confirmations first/); w.chain.mine();
  assert.equal((await send(w, op, s, w.chain, 2)).state, 'prepared');
});

test("an issue's anchor and the coins of a redemption or a release are checked in the same way", async (t) => {
  const w = world(t), v = await w.issued(1), { operation: issue } = w.store.reserveIssue('cafe', 'second', w.req(2)), { operation: redeem } = w.store.reserveRedeem(v.owner, 'cafe', 'r', { voucherId: v.id, outpoint: v.outpoint });
  const funding = fundingTx(w.k.cafe, 1), first = sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: issue.voucher_id, funding });
  await assert.rejects(send(w, issue, first), /needs 1 confirmation first/); await assert.rejects(send(w, redeem, w.mkRedeem(v)), /needs 1 confirmation first/);
  mine(w, first); await send(w, issue, first);
  const made = sign.release({ owner: w.k.cafe, funding, extra: [fundingTx(w.k.cafe, 1)] });
  await assert.rejects(w.store.submitRelease(issue.id, made.tx.raw, made.sources, w.chain), /needs 1 confirmation first/); assert.equal(w.store.releasesOf(issue).length, 0);
  mine(w, made); assert.equal((await w.store.submitRelease(issue.id, made.tx.raw, made.sources, w.chain)).state, 'prepared');
});

test('if the chain cannot be read, or answers with a proof that does not hold, nothing is decided', async (t) => {
  const w = world(t), v = await w.issued(1), op = reserve(w, v), s = w.mkTransfer(v, w.k.bob), body = JSON.stringify({ operationId: op.id, rawTx: hex(s.tx.raw), sources: s.sources.map(hex) });
  const other = w.chain.evidence(Uint8Array.from(w.parentOf(v))), headers = w.chain.headers; let chain;
  const server = createService({ store: w.store, chain: { headers, evidence: (raw) => chain.evidence(raw) }, audience: 'x' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const post = async () => (await fetch(`http://127.0.0.1:${server.address().port}/v1/submit`, { method: 'POST', body })).status;
  const answers = [[() => { throw Error('explorer offline'); }, 503], [() => other, 503], [() => ({ proof: { ...other.proof, height: 10_000 } }), 503], [() => null, 409], [() => ({ proof: null }), 409]];
  for (const [evidence, status] of answers) {
    chain = { headers, evidence }; assert.equal(await post(), status);
    await assert.rejects(send(w, op, s, chain), (e) => (e instanceof Unavailable) === (status === 503));
    assert.equal(w.store.operation(op.id).state, 'reserved');
  }
  chain = w.chain; assert.equal(await post(), 409); mine(w, s); assert.equal(await post(), 202);
});

test('a service asked for more confirmations applies that to operations and to releases', async (t) => {
  const w = world(t), { operation: o } = w.store.reserveIssue('cafe', 'k', w.req(1)), funding = fundingTx(w.k.cafe, 1), s = sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: o.voucher_id, funding }), r = sign.release({ owner: w.k.cafe, funding, extra: [fundingTx(w.k.cafe, 1)] });
  const server = createService({ store: w.store, chain: w.chain, audience: 'x', minConfirmations: 2 }); await new Promise((ok) => server.listen(0, '127.0.0.1', ok)); t.after(() => server.close());
  const post = async (path, x) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', body: JSON.stringify({ operationId: o.id, rawTx: hex(x.tx.raw), sources: x.sources.map(hex) }) })).status;
  mine(w, s); assert.equal(await post('/v1/submit', s), 409); w.chain.mine(); assert.equal(await post('/v1/submit', s), 202);
  mine(w, r); assert.equal(await post('/v1/release', r), 409); w.chain.mine(); assert.equal(await post('/v1/release', r), 202);
});

test('a fee below the minimum is refused; one that just meets it is accepted', async (t) => {
  const w = world(t), v = await w.issued(1), { operation: issue } = w.store.reserveIssue('cafe', 'second', w.req(2)), at = (rate) => { const s = new Store(w.path, { network: 'simulation', minFeePerKb: rate }); t.after(() => s.close()); return s; };
  for (const [op, s, spare] of [[reserve(w, v), w.mkTransfer(v, w.k.bob, { change: 9_970n }), 30n], [issue, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: issue.voucher_id, change: 9_970n }), 29n]]) {
    mine(w, s); const rate = Number(spare * 1000n / BigInt(s.tx.raw.length)); // the highest whole rate this transaction pays
    await assert.rejects(at(rate + 1).submit(op.id, s.tx.raw, s.sources, w.chain), /fee too low/); assert.equal(w.store.operation(op.id).state, 'reserved');
    assert.equal((await at(rate).submit(op.id, s.tx.raw, s.sources, w.chain)).state, 'prepared');
  }
  const stuck = w.store.reserveIssue('cafe', 'third', w.req(3)).operation, f = fundingTx(w.k.cafe, 1); await w.submit(stuck, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: stuck.voucher_id, funding: f }));
  const none = sign.release({ owner: w.k.cafe, funding: f, change: 10_000n }); await assert.rejects(w.store.submitRelease(stuck.id, none.tx.raw, none.sources, w.chain), /fee too low/);
  for (const bad of [-1, 1.5, NaN, Infinity]) assert.throws(() => at(bad), /invalid minimum fee/);
});

test('someone else\'s made-up coin cannot be used to lock a voucher, however it is presented', async (t) => {
  const w = world(t), v = await w.issued(1), op = reserve(w, v), thief = key(), made = fundingTx(thief, 1), s = w.mkTransfer(v, w.k.bob, { payer: thief, funding: made });
  // Twice in a row, with the made-up coin repeated, and together with a real one.
  for (const sources of [s.sources, [...s.sources, ...s.sources], [...s.sources, fundingTx(w.k.eve, 1).raw]]) await assert.rejects(w.store.submit(op.id, s.tx.raw, sources, w.chain), /needs 1 confirmation first/);
  assert.equal(w.store.operation(op.id).state, 'reserved');
});
