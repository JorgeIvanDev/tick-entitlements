import { test } from 'node:test';
import assert from 'node:assert/strict';
import { C, P, buildSigned, confirmed, issue, redeem, transfer, world } from './fixtures.mjs';

const admitGenesis = (w, g, opts = {}) => w.index.admit(g.tx, { sources: [w.funding], ...opts });

test('lifecycle: merchant issues, owner transfers, new owner redeems with merchant consent', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  const r0 = admitGenesis(w, g);
  assert.deepEqual(r0.geneses, [g.voucherIdHex]);
  let s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'active');
  assert.deepEqual(s.current.ownerPubKey, w.alice.pub);
  assert.equal(w.index.outstandingCents('cafe-tick'), 2500n);

  const t1 = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  assert.equal(w.index.admit(t1).spends[0].kind, 'transfer');
  s = w.index.lookup(g.voucherIdHex);
  assert.deepEqual(s.current.ownerPubKey, w.bob.pub);
  assert.deepEqual(s.current.outpoint, { txid: t1.txid, vout: 0 });
  assert.equal(s.voucher.cents, 2500);

  const rd = redeem(w, { from: s.current.outpoint, fromTx: t1, ownerSigner: w.bob, voucherId: g.voucher.voucherId });
  assert.equal(w.index.admit(rd).spends[0].kind, 'redeem');
  s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'redeemed');
  assert.equal(s.history.length, 2);
  assert.deepEqual(s.history.map((h) => h.kind), ['transfer', 'redeem']);
  assert.equal(w.index.outstandingCents('cafe-tick'), 0n);
  assert.equal(s.fullyConfirmed, false);
});

test('unauthorized transfer: a spend not signed by the current owner key is rejected outright', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const forged = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.eve, toPub: w.eve.pub, fields: g.fields });
  const r = w.index.admit(forged);
  assert.equal(r.admitted, false);
  assert.equal(r.rejected[0].code, 'SCRIPT_INVALID');
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'active');
  assert.deepEqual(s.current.ownerPubKey, w.alice.pub);
});

test('after a transfer the previous owner can no longer move the voucher', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const t1 = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  w.index.admit(t1);
  const t1out = { txid: t1.txid, vout: 0 };
  const stale = transfer(w, { from: t1out, fromTx: t1, ownerSigner: w.alice, toPub: w.alice.pub, fields: g.fields });
  assert.equal(w.index.admit(stale).rejected[0].code, 'SCRIPT_INVALID');
  assert.deepEqual(w.index.lookup(g.voucherIdHex).current.ownerPubKey, w.bob.pub);
});

test('counterfeit: copying a real voucher\'s signed fields into another transaction is not a voucher', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const copy = buildSigned({
    inputs: [{ prevout: { txid: w.eveFunding.txid, vout: 0 }, spent: w.eveFunding.outputs[0], signer: w.eve, kind: 'p2pkh' }],
    outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(w.eve.pub, g.fields) }],
  });
  const r = w.index.admit(copy, { sources: [w.eveFunding] });
  assert.equal(r.admitted, false);
  assert.equal(r.rejected[0].code, 'ANCHOR_NOT_SPENT');
});

test('unregistered key cannot issue even with a perfectly formed, anchored voucher', () => {
  const w = world();
  const g = issue(w, { owner: w.alice, signer: w.outsider, funding: w.outsiderFunding });
  const r = w.index.admit(g.tx, { sources: [w.outsiderFunding] });
  assert.equal(r.admitted, false);
  assert.equal(r.rejected[0].code, 'MERCHANT_NOT_AUTHORIZED');
});

test('revoked merchant key: nothing honoured; retired key: only geneses confirmed before retirement', () => {
  const revoked = world({ merchantStatus: 'revoked' });
  const g = issue(revoked, { owner: revoked.alice });
  assert.equal(admitGenesis(revoked, g).rejected[0].code, 'MERCHANT_NOT_AUTHORIZED');

  const retired = world({ merchantStatus: 'retired', retiredAtHeight: 1000 });
  const late = issue(retired, { owner: retired.alice, anchorVout: 0 });
  assert.equal(admitGenesis(retired, late).rejected[0].code, 'MERCHANT_NOT_AUTHORIZED');
  assert.equal(admitGenesis(retired, late, { confirmation: confirmed(1000) }).rejected[0].code, 'MERCHANT_NOT_AUTHORIZED');
  const early = issue(retired, { owner: retired.alice, anchorVout: 1 });
  assert.deepEqual(admitGenesis(retired, early, { confirmation: confirmed(999) }).geneses, [early.voucherIdHex]);
});

test('tampered fields under a valid signature are rejected at genesis', () => {
  const w = world();
  const g = issue(w, {
    owner: w.alice,
    fieldsHook: (f) => {
      const x = f.slice();
      x[4] = P.u64be(250000n); // claim $2,500 instead of $25
      return x;
    },
  });
  assert.equal(admitGenesis(w, g).rejected[0].code, 'BAD_SIGNATURE');
});

test('anchor must be a merchant P2PKH output, and its source must be supplied', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  assert.equal(w.index.admit(g.tx).rejected[0].code, 'MISSING_EVIDENCE');
  // Merchant signs a voucher anchored to an output it does not control (eve's), eve signs the input.
  const anchor = { txid: w.eveFunding.txid, vout: 0 };
  const v = P.signVoucherTerms(C, w.merchant.priv, { network: 'test', voucherId: C.randomBytes(16), merchantPubKey: w.merchant.pub, cents: 100, currency: 'USD', termsDigest: P.termsDigestOf(C, 't'), anchor });
  const tx = buildSigned({
    inputs: [{ prevout: anchor, spent: w.eveFunding.outputs[0], signer: w.eve, kind: 'p2pkh' }],
    outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(w.alice.pub, P.encodeVoucherFields(v)) }],
  });
  assert.equal(w.index.admit(tx, { sources: [w.eveFunding] }).rejected[0].code, 'ANCHOR_NOT_MERCHANT');
});

test('altered value on transfer: the chain accepts the spend but the voucher is burned, never revalued', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const inflated = g.fields.slice();
  inflated[4] = P.u64be(999999n);
  const t = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: inflated });
  assert.equal(w.index.admit(t).spends[0].kind, 'burn');
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'burned');
  assert.equal(s.history[0].burnReason, 'ALTERED_SUCCESSOR');
  assert.equal(w.index.outstandingCents('cafe-tick'), 0n);
});

test('multiple successors: neither output becomes a voucher', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const split = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields, successorCount: 2 });
  w.index.admit(split);
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'burned');
  assert.equal(s.history[0].burnReason, 'MULTIPLE_SUCCESSORS');
  const onward = transfer(w, { from: { txid: split.txid, vout: 1 }, fromTx: split, ownerSigner: w.bob, toPub: w.eve.pub, fields: g.fields });
  assert.equal(w.index.admit(onward).admitted, false);
});

test('wrong carrier amount on a successor burns the voucher', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const t = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields, satoshis: 2n });
  w.index.admit(t);
  assert.equal(w.index.lookup(g.voucherIdHex).history[0].burnReason, 'WRONG_SATOSHIS');
});

test('conflicting transactions: two valid spends of one state fail closed until one confirms; reorg reopens it', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const toBob = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  const toEve = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.eve.pub, fields: g.fields });
  assert.notEqual(toBob.txid, toEve.txid);
  w.index.admit(toBob);
  w.index.admit(toEve);
  let s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'conflicted');
  assert.deepEqual(new Set(s.conflict.txids), new Set([toBob.txid, toEve.txid]));
  assert.equal(s.current, undefined);
  assert.equal(w.index.outstandingCents('cafe-tick'), 2500n);

  const block = confirmed(500);
  w.index.markConfirmed(toEve.txid, block.height, block.blockHash);
  s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'active');
  assert.deepEqual(s.current.ownerPubKey, w.eve.pub);

  assert.deepEqual(w.index.disconnectBlock(block.blockHash), [toEve.txid]);
  assert.equal(w.index.lookup(g.voucherIdHex).status, 'conflicted');

  w.index.evict(toEve.txid);
  s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'active');
  assert.deepEqual(s.current.ownerPubKey, w.bob.pub);
});

test('duplicate redemption: a second redemption of the same state cannot win once the first is confirmed', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const first = redeem(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, voucherId: g.voucher.voucherId });
  const second = redeem(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, voucherId: g.voucher.voucherId, redeemer: w.merchant2 });
  w.index.admit(first);
  w.index.admit(second);
  assert.equal(w.index.lookup(g.voucherIdHex).status, 'conflicted');
  const b = confirmed(700);
  w.index.markConfirmed(first.txid, b.height, b.blockHash);
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'redeemed');
  assert.equal(s.history.length, 1);
  assert.equal(s.history[0].txid, first.txid);
});

test('stale redemption: redeeming an outpoint that was already transferred loses to the confirmed transfer', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const t = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  w.index.admit(t, { confirmation: confirmed(800) });
  const staleRedeem = redeem(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, voucherId: g.voucher.voucherId });
  w.index.admit(staleRedeem);
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'active');
  assert.deepEqual(s.current.ownerPubKey, w.bob.pub);
});

test('redemption requires an authorized merchant key and consent for this exact state', () => {
  const w = world();
  const a = issue(w, { owner: w.alice, anchorVout: 0 });
  admitGenesis(w, a);
  const byOutsider = redeem(w, { from: a.outpoint, fromTx: a.tx, ownerSigner: w.alice, voucherId: a.voucher.voucherId, redeemer: w.outsider });
  w.index.admit(byOutsider);
  assert.equal(w.index.lookup(a.voucherIdHex).history[0].burnReason, 'REDEMPTION_NOT_AUTHORIZED');

  const b = issue(w, { owner: w.alice, anchorVout: 1 });
  admitGenesis(w, b);
  const t = transfer(w, { from: b.outpoint, fromTx: b.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: b.fields });
  w.index.admit(t);
  // Merchant consent captured for the OLD state (b.outpoint) replayed against the new one.
  const replayed = redeem(w, { from: { txid: t.txid, vout: 0 }, fromTx: t, ownerSigner: w.bob, voucherId: b.voucher.voucherId, markerOutpoint: b.outpoint });
  w.index.admit(replayed);
  assert.equal(w.index.lookup(b.voucherIdHex).history.at(-1).burnReason, 'REDEMPTION_SIGNATURE_INVALID');
});

test('a second key of the same merchant (rotation / another terminal) may redeem', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  w.index.admit(redeem(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, voucherId: g.voucher.voucherId, redeemer: w.merchant2 }));
  assert.equal(w.index.lookup(g.voucherIdHex).status, 'redeemed');
});

test('a redemption marker next to a successor is ambiguous and burns the voucher', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const { redeemerPubKey, signature } = P.signRedemption(C, w.merchant.priv, g.voucher.voucherId, g.outpoint);
  const t = transfer(w, {
    from: g.outpoint,
    fromTx: g.tx,
    ownerSigner: w.alice,
    toPub: w.bob.pub,
    fields: g.fields,
    extraOutputs: [{ satoshis: 0n, lockingScript: P.buildRedemptionMarker(g.voucher.voucherId, redeemerPubKey, signature) }],
  });
  w.index.admit(t);
  assert.equal(w.index.lookup(g.voucherIdHex).history[0].burnReason, 'AMBIGUOUS_REDEMPTION');
});

test('spending to nothing (owner burn) ends the merchant liability', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g);
  const burn = buildSigned({
    inputs: [{ prevout: g.outpoint, spent: g.tx.outputs[0], signer: w.alice, kind: 'voucher' }],
    outputs: [{ satoshis: 0n, lockingScript: Uint8Array.of(0x00, 0x6a) }],
  });
  w.index.admit(burn);
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.status, 'burned');
  assert.equal(s.history[0].burnReason, 'NO_SUCCESSOR_OR_VALID_REDEMPTION');
});

test('confirmed admission (after merkle proof) records full confirmation', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  admitGenesis(w, g, { confirmation: confirmed(100) });
  const t = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  w.index.admit(t, { confirmation: confirmed(101) });
  const s = w.index.lookup(g.voucherIdHex);
  assert.equal(s.fullyConfirmed, true);
  assert.equal(s.history[0].confirmation.height, 101);
});
