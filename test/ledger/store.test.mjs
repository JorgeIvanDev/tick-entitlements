import { test } from 'node:test'; import assert from 'node:assert/strict'; import { join } from 'node:path'; import { Fenced, Store } from '../../dist/ledger/index.js'; import { C, P, buildSigned, dirFor, fundingTx, hex, key, pub, sign, terms, world } from './fixture.mjs';
const n = (s, sql) => s.db.prepare(sql).get().n;
test('signed issue, transfer and redeem project durable state that survives reopening', async (t) => {
  const w = world(t), v = await w.issued(1); assert.equal(v.owner, pub(w.k.alice)); assert.equal(w.store.outstanding('cafe'), 5000n);
  const v2 = await w.move(v, w.k.bob); assert.deepEqual([v2.owner, v2.revision, v2.cents], [pub(w.k.bob), 1, 5000]); const s2 = new Store(w.path, { network: 'simulation' }); t.after(() => s2.close()); assert.deepEqual(s2.voucher(v.id), v2);
  await w.redeemOp(v2); await w.drain(); assert.equal(s2.voucher(v.id).status, 'redeemed'); assert.equal(s2.outstanding('cafe'), 0n);
});
test('the durable ledger and a fresh TICK1 index agree on every voucher', async (t) => {
  const w = world(t), a = await w.issued(1), b = await w.issued(2), c = await w.issued(3); await w.move(a, w.k.bob); await w.redeemOp(b); await w.drain();
  const ix = new P.VoucherIndex({ crypto: C, registry: w.store.registry(), verifyScript: P.templateScriptVerifier(C) });
  for (const o of w.store.db.prepare("SELECT * FROM operations WHERE state='confirmed' ORDER BY rowid").all()) assert.equal(ix.admit(P.parseTx(Uint8Array.from(o.candidate), C.sha256), { sources: JSON.parse(o.sources).map((h) => P.parseTxHex(h, C.sha256)) }).admitted, true);
  for (const v of [a, b, c].map((x) => w.store.voucher(x.id))) { const s = ix.lookup(v.id); assert.equal(s.status, v.status); assert.equal(s.voucher.cents, v.cents); if (v.status === 'active') { assert.equal(P.outpointKey(s.current.outpoint), v.outpoint); assert.equal(hex(s.current.ownerPubKey), v.owner); } }
  assert.equal(ix.outstandingCents('cafe'), w.store.outstanding('cafe'));
});
test('mainnet is refused and a database cannot change network', async (t) => { const p = join(dirFor(t), 'x.db'); for (const network of ['mainnet', 'main', undefined]) assert.throws(() => new Store(p, { network }), /not permitted/); new Store(p, { network: 'simulation' }).close(); assert.throws(() => new Store(p, { network: 'testnet' }), /another network/); });
test('payment identity is global and its merchant comes from the account binding', async (t) => {
  const w = world(t), id = w.pay('shared'); assert.throws(() => w.store.reserveIssue('gym', 'g1', w.req(1, { paymentIdentity: id })), /not verified for this merchant/); assert.equal(w.store.reserveIssue('cafe', 'c1', w.req(1, { paymentIdentity: id })).created, true);
  assert.throws(() => w.store.bindPaymentAccount('testpay', 'acct_cafe', 'gym'), /UNIQUE/); assert.throws(() => w.pay('zz', 1, 'acct_unbound'), /unbound/); assert.throws(() => w.pay('shared', 9999), /amount changed/);
  assert.throws(() => w.store.reserveIssue('cafe', 'x', w.req(2, { cents: 4999 })), /amount mismatch/); assert.throws(() => w.store.reserveIssue('cafe', 'y', w.req(2, { paymentIdentity: 'f'.repeat(64) })), /not verified/); assert.throws(() => w.store.reserveIssue('cafe', 'z', w.req(2, { owner: 'alice' })), /public key/);
});
test('sequential retry returns the same operation; changed content is refused', async (t) => { const w = world(t), r = () => w.store.reserveIssue('cafe', 'k', w.req(1)), a = r(), b = r(); assert.deepEqual([a.created, b.created, b.operation.id], [true, false, a.operation.id]); assert.throws(() => w.store.reserveIssue('cafe', 'k', w.req(1, { owner: pub(w.k.bob) })), /mismatch/); });
test('a repeated voucher id is refused by the reservation', async (t) => { const w = world(t, { voucherId: () => 'ab'.repeat(16) }); w.store.reserveIssue('cafe', 'a', w.req(1)); assert.throws(() => w.store.reserveIssue('cafe', 'b', w.req(2)), /in flight|already reserved/); });
test('submitted issue must match the reservation and be signed by that merchant', async (t) => {
  const w = world(t), { operation: o } = w.store.reserveIssue('cafe', 'k', w.req(1)), base = { merchant: w.k.cafe, owner: w.k.alice, voucherId: o.voucher_id }, bad = (x, re) => assert.rejects(w.submit(o, sign.issue({ ...base, ...x })), re);
  await bad({ merchant: w.k.gym }, /another merchant/); await bad({ merchant: key() }, /MERCHANT_NOT_AUTHORIZED/); await bad({ owner: w.k.eve }, /different owner/); await bad({ cents: 500000 }, /terms differ/); await bad({ termsHash: 'c'.repeat(64) }, /terms differ/); await bad({ voucherId: 'cd'.repeat(16) }, /not found|exactly/);
  const s = sign.issue(base); await assert.rejects(w.store.submit(o.id, s.tx.raw, [], w.chain), /not supplied/); await assert.rejects(w.submit(o, sign.issue({ ...base, funding: fundingTx(w.k.cafe, 1, 100n) })), /exceed/);
  assert.equal(w.store.operation(o.id).state, 'reserved'); await w.submit(o, s); assert.equal((await w.submit(o, s)).txid, s.tx.txid); await assert.rejects(w.submit(o, sign.issue(base)), /already fixed/);
});
test('submitted transfer: forged signer, altered value, wrong recipient, burn and bad fee signature are refused', async (t) => {
  const w = world(t), v = await w.issued(1), { operation: o } = w.store.reserveTransfer(v.owner, 'k', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }), bad = (s, re) => assert.rejects(w.submit(o, s), re);
  await bad(w.mkTransfer(v, w.k.bob, { owner: w.k.eve }), /signature is invalid/); await bad(w.mkTransfer(v, w.k.eve), /different owner/); await bad(w.mkTransfer(v, w.k.bob, { fields: (f) => f.map((x, i) => (i === 4 ? P.u64be(999999n) : x)) }), /ALTERED_SUCCESSOR/); await bad(w.mkRedeem(v), /would redeem/);
  await bad(sign.spend({ owner: w.k.alice, from: v.outpoint, parent: w.parentOf(v), payer: w.k.eve, outputs: () => [] }), /would burn/); const s = w.mkTransfer(v, w.k.bob, { funding: fundingTx(w.k.gym, 1) }); await bad(s, /input 1 signature is invalid/);
  assert.equal(w.store.voucher(v.id).owner, pub(w.k.alice)); await w.submit(o, w.mkTransfer(v, w.k.bob)); await w.drain(); assert.equal(w.store.voucher(v.id).owner, pub(w.k.bob));
});
test('stale outpoint, wrong owner, wrong merchant and in-flight voucher are refused at reservation', async (t) => {
  const w = world(t), v = await w.issued(1), q = { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }, s = w.store; assert.throws(() => s.reserveTransfer(pub(w.k.eve), 'a', q), /unauthorized/); assert.throws(() => s.reserveTransfer(v.owner, 'b', { ...q, outpoint: 'x:0' }), /stale/); assert.throws(() => s.reserveRedeem(v.owner, 'gym', 'c', q), /unauthorized/);
  s.reserveTransfer(v.owner, 'd', q); assert.throws(() => s.reserveRedeem(v.owner, 'cafe', 'e', q), /in flight/);
});
test('one funding input cannot back two operations', async (t) => { const w = world(t), f = fundingTx(w.k.cafe, 1), [a, b] = [1, 2].map((i) => w.store.reserveIssue('cafe', `k${i}`, w.req(i)).operation), s = (o) => sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: o.voucher_id, funding: f }); await w.submit(a, s(a)); await assert.rejects(w.submit(b, s(b)), /already used/); assert.equal(w.store.operation(b.id).state, 'reserved'); });
test('database triggers block edited terms, resurrection, revision skips, candidate and audit tampering', async (t) => {
  const w = world(t), v = await w.issued(1), x = (sql) => () => w.store.db.exec(sql); assert.throws(x('UPDATE vouchers SET cents=1'), /immutable/); assert.throws(x("UPDATE vouchers SET owner='eve'"), /revision/); assert.throws(x('DELETE FROM vouchers'), /permanent/); assert.throws(x('DELETE FROM events'), /append-only/); assert.throws(x("UPDATE operations SET candidate=x'00'"), /immutable/);
  await w.redeemOp(v); await w.drain(); assert.throws(x("UPDATE vouchers SET status='active',revision=revision+1"), /terminal/);
});
test('expired lease is fenced; the new owner continues', async (t) => { let now = 1e6; const w = world(t, { clock: () => now }); await w.prepare(1); const a = w.store.claim('A', 100); assert.equal(w.store.claim('B', 100), null); now += 101; const b = w.store.claim('B', 100); assert.equal(b.fence, a.fence + 1); assert.throws(() => w.store.beginBroadcast(a), Fenced); assert.throws(() => w.store.release(a), Fenced); w.store.beginBroadcast(b); });
test('a caller assertion is not evidence; unknown survives an outage', async (t) => {
  const w = world(t), o = await w.prepare(1), down = { broadcast() { throw Error('offline'); }, evidence: () => null, headers: w.chain.headers }; assert.equal((await w.work({ chain: down, retryMs: 0 })).state, 'unknown'); assert.equal(w.store.voucher(o.voucher_id), undefined);
  const op = w.store.claim('w', 60000); for (const e of [undefined, 'verified', {}, { proof: { height: 0, index: 0, nodes: [] } }]) await assert.rejects(w.store.reconcile(op, e, w.chain.headers, 1)); assert.equal(w.store.operation(op.id).state, 'unknown'); w.store.release(op); await w.drain(); assert.equal(w.store.voucher(o.voucher_id).status, 'active');
});
test('lost broadcast response is resolved by evidence without a second transaction', async (t) => { const w = world(t); await w.prepare(1); assert.equal((await w.work({ chain: { broadcast(r) { w.chain.broadcast(r); throw Error('timeout'); }, evidence: (r) => w.chain.evidence(r), headers: w.chain.headers } })).state, 'confirmed'); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs WHERE coin=0'), 1); });
test('voucher moved outside the ledger becomes conflict and freezes', async (t) => {
  const w = world(t), v = await w.issued(1); w.chain.broadcast(w.mkTransfer(v, w.k.eve).tx.raw); const { operation: o } = w.store.reserveTransfer(v.owner, 'k', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }); await w.submit(o, w.mkTransfer(v, w.k.bob));
  assert.equal((await w.work()).state, 'conflict'); assert.equal(w.store.voucher(v.id).frozen, 1); assert.throws(() => w.store.reserveRedeem(v.owner, 'cafe', 'z', { voucherId: v.id, outpoint: v.outpoint }), /frozen/);
});
test('losing only the fee input leaves the voucher usable', async (t) => {
  const w = world(t), v = await w.issued(1), f = fundingTx(w.k.eve, 1), q = { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }; const { operation: o } = w.store.reserveTransfer(v.owner, 'k', q); await w.submit(o, w.mkTransfer(v, w.k.bob, { funding: f }));
  w.chain.broadcast(buildSigned({ inputs: [{ prevout: { txid: f.txid, vout: 0 }, spent: f.outputs[0], signer: w.k.eve, kind: 'p2pkh' }], outputs: [{ satoshis: 1n, lockingScript: P.buildP2PKH(w.k.eve.pkh) }] }).raw);
  assert.equal((await w.work()).state, 'conflict'); assert.equal(w.store.voucher(v.id).frozen, 0); assert.equal((await w.move(v, w.k.bob, 'k2')).owner, pub(w.k.bob));
});
test('a proven issue conflict lets the paid customer be reissued exactly once', async (t) => {
  const w = world(t), f = fundingTx(w.k.cafe, 1), { operation: o } = w.store.reserveIssue('cafe', 'k', w.req(1)); await w.submit(o, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: o.voucher_id, funding: f })); assert.equal(w.store.reserveIssue('cafe', 'again', w.req(1)).created, false);
  w.chain.broadcast(buildSigned({ inputs: [{ prevout: { txid: f.txid, vout: 0 }, spent: f.outputs[0], signer: w.k.cafe, kind: 'p2pkh' }], outputs: [{ satoshis: 1n, lockingScript: P.buildP2PKH(w.k.cafe.pkh) }] }).raw); assert.equal((await w.work()).state, 'conflict');
  const r = w.store.reserveIssue('cafe', 'k-retry', w.req(1)); assert.equal(r.created, true); assert.equal(w.store.reserveIssue('cafe', 'k-third', w.req(1)).created, false); await w.submit(r.operation, sign.issue({ merchant: w.k.cafe, owner: w.k.alice, voucherId: r.operation.voucher_id })); await w.drain(); assert.equal(w.store.outstanding('cafe'), 5000n);
});
test('reorg freezes the voucher; restored proof thaws it', async (t) => {
  const w = world(t), v = await w.issued(1); assert.deepEqual(await w.store.auditProofs(w.chain.headers, 1), []); const none = { headerAt: () => null, tipHeight: () => 0 }; assert.equal((await w.store.auditProofs(none, 1)).length, 1); assert.equal(w.store.voucher(v.id).frozen, 1); await w.store.auditProofs(w.chain.headers, 1); assert.equal(w.store.voucher(v.id).frozen, 0);
  w.chain.reorgTip(); assert.equal((await w.store.auditProofs(w.chain.headers, 1)).length, 1); assert.throws(() => w.store.reserveTransfer(v.owner, 'k', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }), /frozen/);
});
test('confirmation depth is enforced', async (t) => { const w = world(t); await w.prepare(1); assert.match((await w.work({ minConfirmations: 2, retryMs: 0 })).error, /insufficient confirmations/); w.chain.mine(); assert.equal((await w.work({ minConfirmations: 2 })).state, 'confirmed'); });
test('revoked merchant key stops new activity; a cancelled reservation frees the voucher', async (t) => {
  const w = world(t), v = await w.issued(1), q = { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(w.k.bob) }, { operation: o } = w.store.reserveTransfer(v.owner, 'k', q); assert.throws(() => w.store.cancel(o.id, pub(w.k.eve)), /cannot/); w.store.cancel(o.id, v.owner); await assert.rejects(w.submit(o, w.mkTransfer(v, w.k.bob)), /already fixed/);
  const { operation: o2 } = w.store.reserveTransfer(v.owner, 'k2', q); w.store.setMerchantKeyStatus(pub(w.k.cafe), 'revoked'); await assert.rejects(w.submit(o2, w.mkTransfer(v, w.k.bob)), /no longer honoured/); assert.equal(w.store.merchantOf(pub(w.k.cafe)), undefined);
});
test('an explorer outage during a proof audit is an error, not a reorg: nothing is frozen', async (t) => { const w = world(t), v = await w.issued(1), tipHeight = () => w.chain.headers.tipHeight(); await assert.rejects(w.store.auditProofs({ headerAt() { throw Error('offline'); }, tipHeight }, 1), /offline/); await assert.rejects(w.store.auditProofs({ headerAt: w.chain.headers.headerAt, tipHeight() { throw Error('offline'); } }, 1), /offline/); assert.equal(w.store.voucher(v.id).frozen, 0); });
test('one unreadable block does not hide a reorg elsewhere: the audit checks the rest, freezes only what is disproved, then rejects as incomplete', async (t) => {
  const w = world(t), v = [await w.issued(1), await w.issued(2), await w.issued(3)], height = v.map((x) => JSON.parse(w.store.db.prepare('SELECT evidence e FROM operations WHERE voucher_id=?').get(x.id).e).height), frozen = () => v.map((x) => w.store.voucher(x.id).frozen), tipHeight = () => w.chain.headers.tipHeight();
  await assert.rejects(w.store.auditProofs({ tipHeight, headerAt: (h) => { if (h === height[1]) throw Error('offline'); return h === height[2] ? null : w.chain.headers.headerAt(h); } }, 1), /incomplete: 1 of 3 .*offline/); assert.deepEqual(frozen(), [0, 0, 1]);
  assert.deepEqual(await w.store.auditProofs(w.chain.headers, 1), []); assert.deepEqual(frozen(), [0, 0, 0]);
});
