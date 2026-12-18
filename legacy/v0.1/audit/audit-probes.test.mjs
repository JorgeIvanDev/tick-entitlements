// Audit probes for the v0.1 reference model.
//
// Each test PASSES when the weakness described in AUDIT-v0.1.md is present in
// v0.1. They document behaviour; they are not endorsements of it. v0.2 fixes
// each item (see the "Fixed in v0.2" column of AUDIT-v0.1.md and test/core).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../dist/ledger.js';

const base = { id: 'v1', merchant: 'cafe', cents: 5000, termsHash: 'a'.repeat(64), owner: 'alice', paymentRef: 'p1', outpoint: 'mock:0' };

test('AUDIT W1: authorization is a caller-supplied string, so any caller can act as any owner', () => {
  const l = new Ledger(['cafe']);
  l.issue('cafe', base);
  // Nothing proves the caller is alice; knowing the string is enough.
  const stolen = l.transfer('alice', 'v1', 'mock:0', 'mallory', 'mock:1');
  assert.equal(stolen.owner, 'mallory');
});

test('AUDIT W2: outpoints are free-form strings never bound to a transaction', () => {
  const l = new Ledger(['cafe']);
  const v = l.issue('cafe', { ...base, outpoint: 'not-a-real-outpoint' });
  assert.equal(v.outpoint, 'not-a-real-outpoint');
});

test('AUDIT W3: one payment reference funds vouchers at two merchants', () => {
  const l = new Ledger(['cafe', 'gym']);
  l.issue('cafe', base);
  const second = l.issue('gym', { ...base, id: 'v2', merchant: 'gym', outpoint: 'mock:9' });
  assert.equal(second.merchant, 'gym');
  assert.equal(l.outstanding('cafe') + l.outstanding('gym'), 10000n);
});

test('AUDIT W4: caller-chosen voucher ids let one merchant squat another merchant\'s id', () => {
  const l = new Ledger(['cafe', 'gym']);
  l.issue('gym', { ...base, merchant: 'gym', id: 'cafe-0001', paymentRef: 'g1', outpoint: 'mock:5' });
  assert.throws(() => l.issue('cafe', { ...base, id: 'cafe-0001' }), /exists/);
});

test('AUDIT W5: a retried redemption after success is indistinguishable from a conflict', () => {
  const l = new Ledger(['cafe']);
  l.issue('cafe', base);
  l.redeem('alice', 'cafe', 'v1', 'mock:0');
  // The same caller retrying the same intent (for example after a timeout) gets an error.
  assert.throws(() => l.redeem('alice', 'cafe', 'v1', 'mock:0'), /stale or inactive/);
});

test('AUDIT W6: transfer history is overwritten, so previous holders are unrecoverable', () => {
  const l = new Ledger(['cafe']);
  l.issue('cafe', base);
  l.transfer('alice', 'v1', 'mock:0', 'bob', 'mock:1');
  const v = l.get('v1');
  assert.equal(v.owner, 'bob');
  assert.equal(Object.values(v).includes('alice'), false);
});

test('AUDIT W7: replaying the issuance request reveals the current holder to the original payer', () => {
  const l = new Ledger(['cafe']);
  l.issue('cafe', base);
  l.transfer('alice', 'v1', 'mock:0', 'bob', 'mock:1');
  assert.equal(l.issue('cafe', base).owner, 'bob');
});

test('AUDIT W8: rebuilding a failed issuance with a new outpoint is rejected as a replay mismatch', () => {
  const l = new Ledger(['cafe']);
  l.issue('cafe', base);
  // A real issuer whose first broadcast failed must rebuild the transaction, which changes the outpoint.
  assert.throws(() => l.issue('cafe', { ...base, outpoint: 'mock:rebuilt' }), /replay mismatch/);
});

test('AUDIT W9: no upper bound on denomination', () => {
  const l = new Ledger(['cafe']);
  const v = l.issue('cafe', { ...base, cents: Number.MAX_SAFE_INTEGER });
  assert.equal(v.cents, 9007199254740991); // about 90 trillion dollars
});

test('AUDIT W10: identifiers have no length or character limits', () => {
  const l = new Ledger(['cafe']);
  const v = l.issue('cafe', { ...base, owner: 'x'.repeat(1 << 20) + '\u0000' });
  assert.equal(v.owner.length, (1 << 20) + 1);
});

test('AUDIT W11: redemption leaves no receipt; the redeemed state still carries the old outpoint', () => {
  const l = new Ledger(['cafe']);
  l.issue('cafe', base);
  const r = l.redeem('alice', 'cafe', 'v1', 'mock:0');
  assert.equal(r.outpoint, 'mock:0');
  assert.equal(Object.keys(r).some((k) => /receipt|redemption/i.test(k)), false);
});
