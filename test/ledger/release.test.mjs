// Getting out of a transaction that never confirms. The rule under test: nothing is freed until a block
// proof shows that the stuck transaction can never be mined. MIN makes the simulated chain refuse
// transactions without a fee, and FREE makes the ledger let them through, which it does not do by default.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { DatabaseSync } from 'node:sqlite'; import { join } from 'node:path';
import { Store, auditOnce, createService } from '../../dist/ledger/index.js'; import { C, P, buildSigned, dirFor, fundingTx, hex, key, proc, pub, race, sign, world } from './fixture.mjs';
const FREE = { minFeePerKb: 0 }, MIN = { minFee: 1n }, n = (s, sql) => s.db.prepare(sql).get().n, range = (k) => [...Array(k).keys()], base = (w) => ({ dir: w.dir, path: w.path, chainPath: w.chainPath, minFee: 1, minFeePerKb: 0 });
const releaseOp = async (w, op, s) => w.store.submitRelease(op.id, s.tx.raw, w.fund(s).sources, w.chain);
/** Alice's transfer to Bob, paid for by Eve, with no fee: valid for the ledger, refused by the network. */
async function stuckTransfer(w, i = 1) {
  const v = await w.issued(i), funding = fundingTx(w.k.eve, 1), q = { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }, { operation } = w.store.reserveTransfer(v.owner, `stuck-${i}`, q);
  const op = await w.submit(operation, w.mkTransfer(v, w.k.bob, { funding, change: 10000n })); assert.equal((await w.work({ retryMs: 0 })).state, 'unknown'); return { v, op, funding, q };
}
async function stuckIssue(w, i = 1, change = 9999n) { const funding = fundingTx(w.k.cafe, 1), { operation: o } = w.store.reserveIssue('cafe', `issue-${i}`, w.req(i)); return { funding, op: await w.submit(o, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: o.voucher_id, funding, change })) }; }

test('stuck transfer: the fee payer releases it, and only the block proof frees the voucher', async (t) => {
  const w = world(t, FREE, MIN), { v, op, funding, q } = await stuckTransfer(w), locked = () => assert.throws(() => w.store.reserveTransfer(v.owner, 'again', q), /in flight/); locked();
  await releaseOp(w, op, sign.release({ owner: w.k.eve, funding })); locked(); assert.equal(w.store.operation(op.id).state, 'unknown');
  assert.equal((await w.work()).state, 'conflict'); const after = w.store.voucher(v.id); assert.deepEqual([after.owner, after.frozen, after.revision], [v.owner, 0, 0]);
  assert.equal((await w.move(v, w.k.bob, 'fresh')).owner, pub(w.k.bob)); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs WHERE coin=0'), 3); assert.equal(w.store.outstanding('cafe'), 5000n);
});
test('stuck redemption: released by the merchant, then redeemed normally', async (t) => {
  const w = world(t, FREE, MIN), v = await w.issued(1), funding = fundingTx(w.k.cafe, 1), { operation } = w.store.reserveRedeem(v.owner, 'cafe', 'r1', { voucherId: v.id, outpoint: v.outpoint }), op = await w.submit(operation, w.mkRedeem(v, { funding, change: 10001n })); assert.equal((await w.work({ retryMs: 0 })).state, 'unknown');
  await releaseOp(w, op, sign.release({ owner: w.k.cafe, funding })); assert.equal((await w.work()).state, 'conflict'); assert.equal(w.store.voucher(v.id).status, 'active'); await w.redeemOp(v, 'r2'); await w.drain(); assert.equal(w.store.voucher(v.id).status, 'redeemed'); assert.equal(w.store.outstanding('cafe'), 0n);
});
test('stuck issue: after its release is mined, the paid customer is reissued exactly once', async (t) => {
  const w = world(t, FREE, MIN), { op, funding } = await stuckIssue(w); await w.work({ retryMs: 0 }); assert.equal(w.store.reserveIssue('cafe', 'early', w.req(1)).created, false);
  await releaseOp(w, op, sign.release({ owner: w.k.cafe, funding })); assert.equal(w.store.reserveIssue('cafe', 'early', w.req(1)).created, false); assert.equal((await w.work()).state, 'conflict');
  const r = w.store.reserveIssue('cafe', 'second', w.req(1)); assert.equal(r.created, true); assert.equal(w.store.reserveIssue('cafe', 'third', w.req(1)).created, false); await w.submit(r.operation, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: r.operation.voucher_id })); await w.drain(); assert.equal(w.store.outstanding('cafe'), 5000n); assert.equal(n(w.store, 'SELECT count(*) n FROM vouchers'), 1);
});
test('if the original is mined after all, it wins: the voucher moves and the release changes nothing', async (t) => {
  const w = world(t), v = await w.issued(1), funding = fundingTx(w.k.eve, 1), extra = fundingTx(w.k.eve, 1), { operation } = w.store.reserveTransfer(v.owner, 'k', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }), op = await w.submit(operation, w.mkTransfer(v, w.k.bob, { funding }));
  await releaseOp(w, op, sign.release({ owner: w.k.eve, funding, extra: [extra] })); w.chain.broadcast(op.candidate); // anyone who holds the signed transaction can send it
  assert.equal((await w.work({ retryMs: 0 })).state, 'confirmed'); const b = w.store.voucher(v.id); assert.deepEqual([b.owner, b.frozen], [pub(w.k.bob), 0]);
  // The release's extra coin was never spent, so it is free for another operation.
  const { operation: o2 } = w.store.reserveTransfer(b.owner, 'k2', { voucherId: b.id, outpoint: b.outpoint, newOwner: pub(w.k.alice) }); await w.submit(o2, w.mkTransfer(b, w.k.alice, { funding: extra })); await w.drain(); assert.equal(w.store.voucher(v.id).owner, pub(w.k.alice));
});
test('once released, the ledger sends the release and never the original again', async (t) => {
  let now = 1e12; const w = world(t, { clock: () => (now += 60_000) }), sent = [], { funding, op } = await stuckIssue(w, 1, 9000n), dead = { broadcast: (raw) => { sent.push(P.txidOf(Uint8Array.from(raw), C.sha256)); return 'HTTP_503 busy'; }, evidence: () => null, headers: w.chain.headers };
  const again = () => w.work({ chain: dead, retryMs: 0, ttlMs: 3_600_000 }); await again(); const r = sign.release({ owner: w.k.cafe, funding }); await releaseOp(w, op, r); for (const _ of range(3)) { await again(); now += 300_000; } assert.deepEqual(sent, [op.txid, r.tx.txid, r.tx.txid, r.tx.txid]);
});
test('a release that gets stuck can be followed by another; both are kept', async (t) => {
  const w = world(t, FREE, MIN), { op, funding, v } = await stuckTransfer(w), first = sign.release({ owner: w.k.eve, funding, change: 10000n }), second = sign.release({ owner: w.k.eve, funding });
  await releaseOp(w, op, first); assert.equal((await w.work({ retryMs: 0 })).state, 'unknown'); await releaseOp(w, op, second); assert.equal((await w.work()).state, 'conflict'); assert.deepEqual(w.store.releasesOf(op).map((r) => r.txid), [second.tx.txid, first.tx.txid]); assert.equal(w.store.voucher(v.id).frozen, 0);
  for (const sql of ['DELETE FROM releases', "UPDATE releases SET txid='x'"]) assert.throws(() => w.store.db.exec(sql), /append-only/);
});
test('a release is refused if it could touch a voucher, another operation, or is not properly signed', async (t) => {
  const w = world(t, FREE, MIN), { v, op, funding } = await stuckTransfer(w), other = await w.issued(7), bad = (s, re) => assert.rejects(releaseOp(w, op, s), re), eve = w.k.eve, lock = P.buildP2PKH(eve.pkh), fee = { prevout: { txid: funding.txid, vout: 0 }, spent: funding.outputs[0], signer: eve, kind: 'p2pkh' };
  const coin = (x) => { const [txid, vout] = x.outpoint.split(':'), parent = P.parseTx(Uint8Array.from(w.parentOf(x)), C.sha256); return { input: { prevout: { txid, vout: +vout }, spent: parent.outputs[+vout], signer: w.k.alice, kind: 'voucher' }, raw: parent.raw, fields: P.parseVoucherLockingScript(parent.outputs[+vout].lockingScript).fields }; };
  const mine = coin(v), theirs = coin(other), build = (inputs, outputs, sources) => ({ tx: buildSigned({ inputs, outputs }), sources });
  await bad(build([mine.input, fee], [{ satoshis: 9000n, lockingScript: lock }], [funding.raw, mine.raw]), /ordinary outputs/);           // would burn this voucher
  await bad(build([fee, theirs.input], [{ satoshis: 9000n, lockingScript: lock }], [funding.raw, theirs.raw]), /ordinary outputs/);       // would burn another voucher
  await bad(build([fee], [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(eve.pub, mine.fields) }], [funding.raw]), /ordinary outputs/); // would create a voucher output
  await bad(sign.release({ owner: eve, funding: fundingTx(eve, 1) }), /must spend an input/); await bad(build([{ ...fee, signer: key() }], [{ satoshis: 1n, lockingScript: lock }], [funding.raw]), /signature is invalid/); await bad(sign.release({ owner: eve, funding, change: 10001n }), /exceed/); await bad({ tx: P.parseTx(Uint8Array.from(op.candidate), C.sha256), sources: [] }, /stuck transaction itself/);
  const f2 = fundingTx(eve, 1), { operation: o2 } = w.store.reserveTransfer(other.owner, 'x', { voucherId: other.id, outpoint: other.outpoint, newOwner: pub(w.k.bob) }); await w.submit(o2, w.mkTransfer(other, w.k.bob, { funding: f2 })); await bad(sign.release({ owner: eve, funding, extra: [f2] }), /already used by another/);
  assert.equal(w.store.releasesOf(op).length, 0); assert.equal(n(w.store, `SELECT count(*) n FROM spent_inputs WHERE operation_id='${op.id}'`), 2);
});
test('a release needs an operation that is waiting for the network; repeating it is harmless', async (t) => {
  const w = world(t, FREE, MIN), { op, funding } = await stuckIssue(w), s = sign.release({ owner: w.k.cafe, funding }); await assert.rejects(w.store.submitRelease('nope', s.tx.raw, s.sources, w.chain), /unknown operation/); const { operation: r } = w.store.reserveIssue('cafe', 'r', w.req(2)); await assert.rejects(releaseOp(w, r, s), /nothing was sent/);
  await releaseOp(w, op, s); await releaseOp(w, op, s); assert.equal(w.store.releasesOf(op).length, 1); await w.work(); assert.equal((await releaseOp(w, op, s)).state, 'conflict'); await assert.rejects(releaseOp(w, op, sign.release({ owner: w.k.cafe, funding, change: 8000n })), /already settled/);
});
test('a transfer or redemption without a separate fee input is refused, because nothing could release it', async (t) => {
  const w = world(t, FREE), v = await w.issued(1), [txid, vout] = v.outpoint.split(':'), parent = P.parseTx(Uint8Array.from(w.parentOf(v)), C.sha256), { operation: o } = w.store.reserveTransfer(v.owner, 'k', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) });
  const tx = buildSigned({ inputs: [{ prevout: { txid, vout: +vout }, spent: parent.outputs[+vout], signer: w.k.alice, kind: 'voucher' }], outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(w.k.bob.pub, P.parseVoucherLockingScript(parent.outputs[+vout].lockingScript).fields) }] }); await assert.rejects(w.submit(o, { tx, sources: [] }), /separate fee input/);
});
test('over HTTP: a stranger cannot release, the fee payer can, and no body causes a 500', async (t) => {
  const w = world(t, FREE, MIN), { op, funding } = await stuckTransfer(w), s = createService({ store: w.store, chain: w.chain, audience: 'x' }); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  const post = async (b) => { const r = await fetch(`http://127.0.0.1:${s.address().port}/v1/release`, { method: 'POST', body: typeof b === 'string' ? b : JSON.stringify(b) }); return { status: r.status, body: await r.json() }; }, send = (x) => post({ operationId: op.id, rawTx: hex(x.tx.raw), sources: w.fund(x).sources.map(hex) });
  const thief = key(); assert.equal((await send({ tx: buildSigned({ inputs: [{ prevout: { txid: funding.txid, vout: 0 }, spent: funding.outputs[0], signer: thief, kind: 'p2pkh' }], outputs: [{ satoshis: 1n, lockingScript: P.buildP2PKH(thief.pkh) }] }), sources: [funding.raw] })).status, 409);
  for (const b of ['null', '{}', '7', '{"operationId":"x","rawTx":"00","sources":[]}', { operationId: op.id, rawTx: 'zz', sources: [] }, { operationId: op.id, rawTx: '00', sources: [] }]) assert.equal((await post(b)).status, 409); const ok = await send(sign.release({ owner: w.k.eve, funding })); assert.deepEqual([ok.status, ok.body.operation.state], [202, 'unknown']); assert.equal((await w.work()).state, 'conflict');
});
test('operators can see what is stuck, why, and whether a release is under way', async (t) => {
  let now = 1e12; const w = world(t, { ...FREE, clock: () => now }, MIN), { op, funding } = await stuckIssue(w); for (const _ of range(3)) await w.work({ retryMs: 0 }); assert.deepEqual(w.store.stuck(60_000), []); now += 3_600_000;
  assert.deepEqual(w.store.stuck(60_000), [{ id: op.id, kind: 'issue', voucherId: op.voucher_id, txid: op.txid, ageMs: 3_600_000, released: false, lastReply: 'failed: fee too low' }]); assert.equal(w.store.events(op.id).filter((e) => e.event.startsWith('reply')).length, 1);
  await releaseOp(w, op, sign.release({ owner: w.k.cafe, funding })); assert.equal(w.store.stuck(60_000)[0].released, true); await w.work(); assert.deepEqual(w.store.stuck(0), []);
});
test('retries slow down with age, but a release is sent at once', async (t) => {
  let now = 1e12; const w = world(t, { ...FREE, clock: () => now }, MIN), { op, funding } = await stuckIssue(w), wait = () => w.store.operation(op.id).not_before - now; await w.work({ retryMs: 1000 }); assert.equal(wait(), 1000); now += 3_600_000; await w.work({ retryMs: 1000 }); assert.equal(wait(), 180_000); now += 36_000_000; await w.work({ retryMs: 1000 }); assert.equal(wait(), 300_000); assert.equal(await w.work(), null);
  await releaseOp(w, op, sign.release({ owner: w.k.cafe, funding })); assert.equal((await w.work()).state, 'conflict');
});
test('if the block that released an issue is undone, the reissued voucher freezes until the proof holds again', async (t) => {
  const w = world(t, FREE, MIN), { op, funding } = await stuckIssue(w); await releaseOp(w, op, sign.release({ owner: w.k.cafe, funding })); await w.work(); const height = JSON.parse(w.store.operation(op.id).evidence).height, { operation: r } = w.store.reserveIssue('cafe', 'second', w.req(1)); await w.submit(r, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: r.voucher_id })); await w.drain();
  const h = w.chain.headers, undone = { tipHeight: h.tipHeight, headerAt: (x) => (x === height ? null : h.headerAt(x)) }, frozen = () => w.store.voucher(r.voucher_id).frozen; assert.deepEqual(await w.store.auditProofs(h, 1), []); assert.equal(frozen(), 0); assert.deepEqual(await w.store.auditProofs(undone, 1), [op.id]); assert.equal(frozen(), 1); await w.store.auditProofs(h, 1); assert.equal(frozen(), 0);
});
test('if the block that released a transfer is undone, the voucher freezes only while it has not moved on', async (t) => {
  const w = world(t, FREE, MIN), { v, op, funding } = await stuckTransfer(w); await releaseOp(w, op, sign.release({ owner: w.k.eve, funding })); await w.work(); const height = JSON.parse(w.store.operation(op.id).evidence).height, h = w.chain.headers, undone = { tipHeight: h.tipHeight, headerAt: (x) => (x === height ? null : h.headerAt(x)) }, frozen = () => w.store.voucher(v.id).frozen;
  await w.store.auditProofs(undone, 1); assert.equal(frozen(), 1); await w.store.auditProofs(h, 1); assert.equal(frozen(), 0); await w.move(v, w.k.bob, 'fresh'); await w.store.auditProofs(undone, 1); assert.equal(frozen(), 0);
});
/** An issue that got stuck and was released, with the block that released it undone and noticed. */
async function undoneRelease(t) {
  const w = world(t, FREE, MIN), { op, funding } = await stuckIssue(w), rel = sign.release({ owner: w.k.cafe, funding });
  await releaseOp(w, op, rel); assert.equal((await w.work()).state, 'conflict');
  const audit = () => auditOnce({ store: w.store, chain: w.chain });
  return { w, op, rel, audit, undo: async () => { w.undo(op.id); assert.deepEqual(await w.store.auditProofs(w.chain.headers, 1), [op.id]); } };
}
const reissue = (w, idem) => w.store.reserveIssue('cafe', idem, w.req(1)).operation, mint = (w, o) => w.submit(o, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: o.voucher_id }));
test('while the block that ruled out a voucher is undone, its payment cannot be reissued', async (t) => {
  const { w, op, audit, undo } = await undoneRelease(t); await undo();
  assert.throws(() => reissue(w, 'second'), /in doubt/); w.chain.mine(); assert.deepEqual(await audit(), { renewed: [op.id], unproven: [] });
  await mint(w, reissue(w, 'second')); await w.drain(); assert.equal(w.store.outstanding('cafe'), 5000n);
});
test('a reissue reserved before the block was undone cannot be submitted until the release is proven again', async (t) => {
  const { w, audit, undo } = await undoneRelease(t), r = reissue(w, 'second'); await undo();
  await assert.rejects(mint(w, r), /in doubt/); assert.equal(w.store.operation(r.id).state, 'reserved');
  w.chain.mine(); await audit(); assert.equal((await mint(w, r)).state, 'prepared');
});
test('a reissue already on its way when the block is undone arrives frozen, and thaws with the release', async (t) => {
  const { w, op, audit, undo } = await undoneRelease(t), r = reissue(w, 'second'); await mint(w, r); await undo(); await w.drain();
  const frozen = () => w.store.voucher(r.voucher_id).frozen; assert.equal(frozen(), 1); assert.deepEqual((await audit()).renewed, [op.id]); assert.equal(frozen(), 0);
});
test('if the stuck transaction is mined after all, nothing is reissued and a person is asked', async (t) => {
  const { w, op, rel, audit, undo } = await undoneRelease(t); await undo(); w.chain.forget(rel.tx.txid); w.chain.fund(Uint8Array.from(w.store.operation(op.id).candidate));
  const sends = () => n(w.chain, 'SELECT count(*) n FROM sends'), before = sends(); for (const _ of range(2)) assert.deepEqual(await audit(), { renewed: [], unproven: [op.id] });
  assert.equal(sends(), before); assert.throws(() => reissue(w, 'second'), /in doubt/); assert.equal(w.store.outstanding('cafe'), 0n);
});
test('if a third transaction takes the place of the release, that is not an error but it settles nothing', async (t) => {
  const { w, op, rel, audit, undo } = await undoneRelease(t); await undo(); w.chain.forget(rel.tx.txid);
  const anchor = P.parseTx(rel.sources[0], C.sha256), third = sign.release({ owner: w.k.cafe, funding: anchor, change: 5000n }); w.chain.broadcast(third.tx.raw, third.sources);
  for (const _ of range(2)) assert.deepEqual(await audit(), { renewed: [], unproven: [op.id] }); assert.throws(() => reissue(w, 'second'), /in doubt/);
});
test('a transfer that went through settles the doubt about an earlier released one', async (t) => {
  const w = world(t, FREE, MIN), { v, op, funding } = await stuckTransfer(w); await releaseOp(w, op, sign.release({ owner: w.k.eve, funding })); await w.work();
  const { operation: next } = w.store.reserveTransfer(v.owner, 'next', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }); await w.submit(next, w.mkTransfer(v, w.k.bob));
  w.undo(op.id); await w.store.auditProofs(w.chain.headers, 1); assert.equal(w.store.voucher(v.id).frozen, 1); await w.drain(); assert.deepEqual([w.store.voucher(v.id).owner, w.store.voucher(v.id).frozen], [pub(w.k.bob), 0]);
});
test('if nodes drop a transaction whose block was undone, the audit sends the same bytes again', async (t) => {
  const { w, op, rel, audit, undo } = await undoneRelease(t), v = await w.issued(2), issue = w.store.db.prepare('SELECT * FROM operations WHERE voucher_id=?').get(v.id), sent = (id) => w.chain.db.prepare('SELECT count(*) n FROM sends WHERE txid=?').get(id).n;
  const before = [op.txid, rel.tx.txid, issue.txid].map(sent); w.undo(op.id); for (const id of [rel.tx.txid, issue.txid]) w.chain.forget(id);
  assert.deepEqual((await audit()).renewed, []); assert.equal(w.store.voucher(v.id).frozen, 1); assert.deepEqual([op.txid, rel.tx.txid, issue.txid].map(sent), [before[0], before[1] + 1, before[2] + 1]);
  assert.deepEqual((await audit()).renewed.sort(), [op.id, issue.id].sort()); assert.equal(w.store.voucher(v.id).frozen, 0);
});
// A release and the voucher's next transfer both rule out the stuck transfer. Explorers may name either one first.
for (const order of ['the release', 'whatever spent the voucher']) test(`after a reorganization, a release that nodes dropped is found missing and sent again although the voucher has moved on (the explorer names ${order} first)`, async (t) => {
  const w = world(t, FREE, MIN), { v, op, funding } = await stuckTransfer(w), rel = sign.release({ owner: w.k.eve, funding }); await releaseOp(w, op, rel); assert.equal((await w.work()).state, 'conflict'); await w.move(v, w.k.bob, 'again');
  const sent = () => w.chain.db.prepare('SELECT count(*) n FROM sends WHERE txid=?').get(rel.tx.txid).n, mined = (raw) => w.chain.evidence(raw)?.proof, before = sent();
  const chain = { headers: w.chain.headers, broadcast: (raw, sources) => w.chain.broadcast(raw, sources), evidence: (raw, rivals = []) => { if (order === 'the release' && !mined(raw)) for (const rawTx of rivals) if (mined(rawTx)) return { conflict: { rawTx, proof: mined(rawTx) } }; return w.chain.evidence(raw); } };
  w.undo(op.id); w.chain.forget(rel.tx.txid); w.chain.mine(); w.chain.mine();
  const first = await auditOnce({ store: w.store, chain }); assert.deepEqual(first.unproven, [op.id]); assert.equal(sent(), before + 1); assert.equal(w.store.voucher(v.id).frozen, 0);
  w.chain.mine(); assert.deepEqual(await auditOnce({ store: w.store, chain }), { renewed: [op.id], unproven: [] }); assert.equal(w.store.settledBy(w.store.operation(op.id)), rel.tx.txid);
});
test('an issue ruled out by a transaction the ledger does not know is never sent again, and only that transaction renews the proof', async (t) => {
  const w = world(t, FREE, MIN), { op, funding } = await stuckIssue(w); assert.equal((await w.work({ retryMs: 0 })).state, 'unknown');
  const [one, other] = [9000n, 8000n].map((change) => sign.release({ owner: w.k.cafe, funding, change }).tx), send = (tx) => w.chain.broadcast(tx.raw, [funding.raw]), tried = [], chain = { headers: w.chain.headers, evidence: (raw, rivals) => w.chain.evidence(raw, rivals), broadcast: (raw, sources) => { tried.push(P.txidOf(raw, C.sha256)); return w.chain.broadcast(raw, sources); } }, audit = () => auditOnce({ store: w.store, chain }), waiting = { renewed: [], unproven: [op.id] };
  assert.notEqual(one.txid, other.txid); send(one); assert.equal((await w.work()).state, 'conflict'); assert.equal(w.store.settledBy(w.store.operation(op.id)), one.txid); const second = w.store.reserveIssue('cafe', 'second', w.req(1)).operation; await mint(w, second); assert.equal((await w.work()).state, 'confirmed');
  w.undo(op.id); w.chain.forget(one.txid); w.chain.mine(); w.chain.mine(); assert.deepEqual(await audit(), { renewed: [second.id], unproven: [op.id] }); assert.deepEqual(tried, [], 'the ruled out issue was sent again next to its replacement');
  send(other); assert.deepEqual(await audit(), waiting); assert.deepEqual(tried, []);
  w.chain.reorgTip(); w.chain.forget(other.txid); send(one); w.chain.mine(); assert.deepEqual(await audit(), { renewed: [op.id], unproven: [] }); assert.equal(w.store.outstanding('cafe'), 5000n);
});
test('retries slow down with age: a twentieth of it in whole seconds, at most 5 minutes, never less than asked', async (t) => {
  let now = 1e12; const w = world(t, { clock: () => now }), o = await w.prepare(1), start = now, delay = (age, asked = 0) => { now = start + age; const op = w.store.claim('w', 1000); w.store.retryLater(op, asked); const due = w.store.operation(o.id).not_before - now; w.store.db.prepare('UPDATE operations SET not_before=0 WHERE id=?').run(o.id); return due; };
  for (const [age, asked, due] of [[0, 0, 0], [19_999, 0, 0], [20_000, 0, 1000], [20_000, 7000, 7000], [3_600_000, 7000, 180_000], [36_000_000, 0, 300_000]]) assert.equal(delay(age, asked), due, `age ${age}, asked ${asked}`);
});
test('a version 2 database is upgraded in place and keeps its contents', async (t) => {
  const w = world(t), v = await w.issued(1), path = join(dirFor(t), 'v2.db'); w.store.db.exec(`VACUUM INTO '${path}'`); const old = new DatabaseSync(path); old.exec('DROP TABLE releases; UPDATE meta SET schema_version=2'); old.close();
  const s = new Store(path, { network: 'simulation' }); t.after(() => s.close()); assert.equal(n(s, 'SELECT schema_version n FROM meta'), 3); assert.deepEqual(s.voucher(v.id), v); assert.equal(n(s, 'SELECT count(*) n FROM releases'), 0); const later = new DatabaseSync(path); later.exec('UPDATE meta SET schema_version=4'); later.close(); assert.throws(() => new Store(path, { network: 'simulation' }), /schema/);
});
const run = async (t, mode, args) => { const p = proc(t, mode, args); await p.ready; p.go(); return p.done; };
test('SIGKILL while saving a release leaves nothing behind; retry succeeds', async (t) => {
  const w = world(t, FREE, MIN), { op, funding } = await stuckIssue(w), s = sign.release({ owner: w.k.cafe, funding, extra: [fundingTx(w.k.cafe, 1)] }), calls = [['submitRelease', op.id, hex(s.tx.raw), w.fund(s).sources.map(hex)]]; assert.equal((await run(t, 'requests', { ...base(w), calls, killAt: 'release:in-tx' })).signal, 'SIGKILL');
  assert.equal(w.store.releasesOf(op).length, 0); assert.equal(n(w.store, 'SELECT count(*) n FROM spent_inputs'), 1); assert.equal((await run(t, 'requests', { ...base(w), calls })).out[0].results[0].id, op.id); assert.equal((await w.work()).state, 'conflict');
});
for (const killAt of ['intent', 'sent', 'evidence', 'reconcile:in-tx']) test(`SIGKILL at "${killAt}" while releasing: recovers to one release and a usable voucher`, async (t) => {
  const w = world(t, FREE, MIN), { v, op, funding } = await stuckTransfer(w); await releaseOp(w, op, sign.release({ owner: w.k.eve, funding })); const before = n(w.chain, 'SELECT count(*) n FROM txs WHERE coin=0'), args = { ...base(w), ttlMs: 400 };
  assert.equal((await run(t, 'worker', { ...args, killAt })).signal, 'SIGKILL'); assert.equal(w.store.operation(op.id).state, 'unknown'); assert.throws(() => w.store.reserveRedeem(v.owner, 'cafe', 'x', { voucherId: v.id, outpoint: v.outpoint }), /in flight/); assert.equal((await run(t, 'worker', { ...args, idle: 80 })).code, 0);
  assert.equal(w.store.operation(op.id).state, 'conflict'); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs WHERE coin=0'), before + 1); assert.equal(w.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); assert.equal((await w.move(v, w.k.bob, 'fresh')).owner, pub(w.k.bob));
});
test('concurrent processes: workers race releases for the same operations; exactly one side is mined and the ledger agrees', async (t) => {
  const w = world(t, FREE, MIN), K = 60, ops = []; for (const i of range(K)) ops.push(await stuckIssue(w, i, 9000n)); const rel = ops.map(({ funding }) => sign.release({ owner: w.k.cafe, funding })), calls = (q) => range(K).reverse().filter((i) => i % 3 === q).map((i) => ['submitRelease', ops[i].op.id, hex(rel[i].tx.raw), rel[i].sources.map(hex)]);
  const r = await race(t, [...range(3).map(() => ['worker', base(w)]), ...range(3).map((q) => ['requests', { ...base(w), calls: calls(q) }])]); assert.equal(r.pids.size, 6); assert.ok(r.overlap > 0, 'no common overlap'); await w.drain(); let released = 0;
  for (const i of range(K)) { const on = (id) => w.chain.db.prepare('SELECT 1 FROM txs WHERE txid=?').get(id) !== undefined, o = w.store.operation(ops[i].op.id), won = on(rel[i].tx.txid); assert.notEqual(on(o.txid), won); assert.equal(o.state, won ? 'conflict' : 'confirmed'); assert.equal(w.store.voucher(o.voucher_id) !== undefined, !won); released += won; }
  t.diagnostic(`6 processes, common overlap ${(r.overlap / 1000).toFixed(1)} ms; originals mined: ${K - released}, releases mined: ${released}`); assert.equal(w.store.outstanding('cafe'), BigInt((K - released) * 5000));
  for (const i of range(K)) assert.equal(w.store.reserveIssue('cafe', `re-${i}`, w.req(i)).created, w.store.operation(ops[i].op.id).state === 'conflict');
});
