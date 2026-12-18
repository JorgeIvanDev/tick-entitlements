import { test } from 'node:test';
import assert from 'node:assert/strict';
import { C, P, admitAndTransfer, key, randomTxid } from './services-helpers.mjs';

const code = (c) => (e) => e instanceof P.ProtocolError && e.code === c;

// ---------------------------------------------------------------- presentation

test('presentation: fresh challenge signed by the current owner key is accepted once', () => {
  let now = 1_800_000_000;
  const m = key();
  const owner = key();
  const book = new P.ChallengeBook(C, m.pub, { ttlSeconds: 60, now: () => now });
  const id = C.randomBytes(16);
  const at = { txid: randomTxid(), vout: 0 };
  const ch = book.issue(id);
  const sig = P.signPresentation(C, owner.priv, ch, at);
  book.consume(ch.nonce, at, owner.pub, sig);
  assert.throws(() => book.consume(ch.nonce, at, owner.pub, sig), code('NONCE_REUSED'));
});

test('presentation: old screenshot (previous owner, previous outpoint) and expired or foreign challenges fail', () => {
  let now = 1_800_000_000;
  const m = key();
  const { previousOwner, currentOwner, previousOutpoint, currentOutpoint, voucherId } = admitAndTransfer();
  const book = new P.ChallengeBook(C, m.pub, { ttlSeconds: 60, now: () => now });

  const ch1 = book.issue(voucherId);
  const screenshot = P.signPresentation(C, previousOwner.priv, ch1, previousOutpoint);
  assert.throws(() => book.consume(ch1.nonce, currentOutpoint, currentOwner.pub, screenshot), code('BAD_SIGNATURE'));
  const staleOutpointSig = P.signPresentation(C, currentOwner.priv, ch1, previousOutpoint);
  assert.throws(() => book.consume(ch1.nonce, currentOutpoint, currentOwner.pub, staleOutpointSig), code('BAD_SIGNATURE'));

  const ch2 = book.issue(voucherId);
  const late = P.signPresentation(C, currentOwner.priv, ch2, currentOutpoint);
  now += 61;
  assert.throws(() => book.consume(ch2.nonce, currentOutpoint, currentOwner.pub, late), code('EXPIRED'));

  const foreign = { network: 'test', merchantPubKey: m.pub, voucherId, nonce: C.randomBytes(16), expiresAt: now + 30 };
  assert.throws(() => book.consume(foreign.nonce, currentOutpoint, currentOwner.pub, P.signPresentation(C, currentOwner.priv, foreign, currentOutpoint)), code('NONCE_UNKNOWN'));
});

// ---------------------------------------------------------------- issuance

function service(maxCents) {
  const accounts = {
    merchantIdForAccount: (processor, accountId) => ({ 'stripe-test|acct_cafe': 'cafe-tick', 'stripe-test|acct_gym': 'gym-tick' })[`${processor}|${accountId}`],
  };
  return new P.IssuanceService({ crypto: C, accounts, ...(maxCents ? { maxCents } : {}) });
}

const req = (over = {}) => ({
  merchantId: 'cafe-tick',
  payment: { processor: 'stripe-test', accountId: 'acct_cafe', eventId: 'evt_1', amountCents: 2500, currency: 'USD' },
  cents: 2500,
  termsDigest: P.termsDigestOf(C, 'terms'),
  recipientPubKey: key().pub,
  ...over,
});

test('issuance (fixes W3): one payment cannot fund a voucher at another merchant', () => {
  const s = service();
  const r = req();
  s.requestIssuance(r);
  assert.throws(() => s.requestIssuance({ ...r, merchantId: 'gym-tick' }), code('PAYMENT_BOUND_TO_OTHER_MERCHANT'));
  // Even with the gym's own account the same event id is a different payment key, so it must be a real gym payment.
  assert.throws(() => s.requestIssuance({ ...r, merchantId: 'gym-tick', payment: { ...r.payment } }), code('PAYMENT_BOUND_TO_OTHER_MERCHANT'));
});

test('issuance (fixes W4/W7): ids are generated, replays return the original intent and reveal no holder', () => {
  const s = service();
  const r = req();
  const a = s.requestIssuance(r);
  const b = s.requestIssuance(r);
  assert.equal(a.voucherId.length, 16);
  assert.deepEqual(a, b);
  assert.equal('owner' in a || 'currentOwner' in a, false);
  const other = s.requestIssuance(req({ payment: { ...r.payment, eventId: 'evt_2' } }));
  assert.notDeepEqual(other.voucherId, a.voucherId);
  assert.throws(() => s.requestIssuance({ ...r, recipientPubKey: key().pub }), code('IDEMPOTENCY_MISMATCH'));
});

test('issuance (fixes W9): amount must match payment and respect caps', () => {
  const s = service(10_000);
  assert.throws(() => s.requestIssuance(req({ cents: 2600 })), code('BAD_AMOUNT'));
  assert.throws(() => s.requestIssuance(req({ cents: 20_000, payment: { ...req().payment, amountCents: 20_000 } })), code('BAD_AMOUNT'));
  assert.throws(() => s.requestIssuance(req({ payment: { ...req().payment, eventId: 'bad id with spaces' } })), code('BAD_FIELD'));
});

test('issuance (fixes W8): anchors are exclusive; a failed broadcast can be rebuilt on a new anchor', () => {
  const s = service();
  const i1 = s.requestIssuance(req());
  const i2 = s.requestIssuance(req({ payment: { ...req().payment, eventId: 'evt_9' } }));
  const anchorA = { txid: randomTxid(), vout: 0 };
  const anchorB = { txid: randomTxid(), vout: 1 };
  s.reserveAnchor(i1.intentId, anchorA);
  assert.equal(s.reserveAnchor(i1.intentId, anchorA).status, 'anchored');
  assert.throws(() => s.reserveAnchor(i2.intentId, anchorA), code('RESERVED'));
  assert.throws(() => s.reserveAnchor(i1.intentId, anchorB), code('RESERVED'));
  s.releaseAnchor(i1.intentId); // broadcaster returned a final REJECTED
  assert.equal(s.reserveAnchor(i1.intentId, anchorB).anchor.vout, 1);
  const txid = randomTxid();
  assert.equal(s.recordBroadcast(i1.intentId, txid).status, 'broadcast');
  assert.equal(s.recordBroadcast(i1.intentId, txid).txid, txid);
  assert.throws(() => s.recordBroadcast(i1.intentId, randomTxid()), code('IDEMPOTENCY_MISMATCH'));
  assert.throws(() => s.releaseAnchor(i1.intentId), code('IDEMPOTENCY_MISMATCH'));
});

test('spend journal (fixes W5): retries return the same signed transaction; competing intents are refused', () => {
  const j = new P.SpendJournal();
  const at = { txid: randomTxid(), vout: 0 };
  const fp = P.fingerprint(['transfer', at.txid, 0, 'newOwnerPub']);
  assert.deepEqual(j.begin('idem-1', at, fp), { status: 'new' });
  j.complete('idem-1', 'f'.repeat(64), 'deadbeef');
  assert.deepEqual(j.begin('idem-1', at, fp), { status: 'replay', txid: 'f'.repeat(64), rawTxHex: 'deadbeef' });
  assert.throws(() => j.begin('idem-1', at, P.fingerprint(['transfer', at.txid, 0, 'otherPub'])), code('IDEMPOTENCY_MISMATCH'));
  assert.throws(() => j.begin('idem-2', at, fp), code('RESERVED'));
  assert.throws(() => j.abandon('idem-1'), code('IDEMPOTENCY_MISMATCH'));
  const at2 = { txid: randomTxid(), vout: 1 };
  j.begin('idem-3', at2, fp);
  j.abandon('idem-3');
  assert.deepEqual(j.begin('idem-4', at2, fp), { status: 'new' });
});

test('registry: only active keys may issue new vouchers', () => {
  const a = key();
  const r = key();
  const v = key();
  const reg = new P.MerchantRegistry(
    [
      { merchantId: 'cafe-tick', displayName: 'a', publicKey: a.pub, status: 'active' },
      { merchantId: 'cafe-tick', displayName: 'r', publicKey: r.pub, status: 'retired', retiredAtHeight: 10 },
      { merchantId: 'cafe-tick', displayName: 'v', publicKey: v.pub, status: 'revoked' },
    ],
    C,
  );
  assert.deepEqual([a, r, v, key()].map((k) => reg.canIssue(k.pub)), [true, false, false, false]);
  assert.equal(reg.canRedeem(a.pub, r.pub), true);
  assert.equal(reg.canRedeem(a.pub, v.pub), false);
});

test('registry rejects malformed configuration', () => {
  const k = key();
  assert.throws(() => new P.MerchantRegistry([{ merchantId: 'Bad Id', displayName: 'x', publicKey: k.pub, status: 'active' }], C), code('BAD_FIELD'));
  assert.throws(() => new P.MerchantRegistry([{ merchantId: 'ok-id', displayName: 'x', publicKey: Uint8Array.of(2, 1), status: 'active' }], C), code('BAD_KEY'));
  assert.throws(() => new P.MerchantRegistry([{ merchantId: 'ok-id', displayName: 'x', publicKey: k.pub, status: 'retired' }], C), code('BAD_FIELD'));
});
