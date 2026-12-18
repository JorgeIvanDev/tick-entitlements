import { test } from 'node:test';
import assert from 'node:assert/strict';
import { C, P, key, randomTxid } from './fixtures.mjs';

const code = (c) => (e) => e instanceof P.ProtocolError && e.code === c;

function terms(merchant, over = {}) {
  return {
    network: 'test',
    voucherId: C.randomBytes(16),
    merchantPubKey: merchant.pub,
    cents: 2500,
    currency: 'USD',
    termsDigest: P.termsDigestOf(C, 'terms v1'),
    anchor: { txid: randomTxid(), vout: 3 },
    ...over,
  };
}

test('merchant signature over canonical fields verifies and fields round-trip', () => {
  const m = key();
  const v = P.signVoucherTerms(C, m.priv, terms(m));
  assert.equal(P.verifyVoucherSignature(C, v), true);
  const decoded = P.decodeVoucherFields(P.encodeVoucherFields(v));
  assert.deepEqual(decoded, v);
  assert.equal(P.encodeVoucherFields(v).length, P.FIELD_COUNT);
});

test('every signed field is covered: changing any of them breaks the signature', () => {
  const m = key();
  const v = P.signVoucherTerms(C, m.priv, terms(m));
  const variants = [
    { ...v, cents: 2501 },
    { ...v, voucherId: C.randomBytes(16) },
    { ...v, termsDigest: P.termsDigestOf(C, 'terms v2') },
    { ...v, anchor: { ...v.anchor, vout: 4 } },
    { ...v, merchantPubKey: key().pub },
  ];
  for (const x of variants) assert.equal(P.verifyVoucherSignature(C, x), false);
});

test('only the merchant key can sign for itself', () => {
  const m = key();
  const imposter = key();
  assert.throws(() => P.signVoucherTerms(C, imposter.priv, terms(m)), code('BAD_KEY'));
});

test('denomination: integer cents in 1..MAX_CENTS', () => {
  const m = key();
  for (const cents of [0, -1, 1.5, P.MAX_CENTS + 1, Number.MAX_SAFE_INTEGER, NaN]) {
    assert.throws(() => P.signVoucherTerms(C, m.priv, terms(m, { cents })), code('BAD_AMOUNT'), String(cents));
  }
  assert.equal(P.signVoucherTerms(C, m.priv, terms(m, { cents: P.MAX_CENTS })).cents, P.MAX_CENTS);
});

test('wrong network cannot be signed, and a mainnet field is refused on decode', () => {
  const m = key();
  assert.throws(() => P.signVoucherTerms(C, m.priv, terms(m, { network: 'main' })), code('NETWORK_GUARD'));
  const v = P.signVoucherTerms(C, m.priv, terms(m));
  const fields = P.encodeVoucherFields(v);
  fields[1] = P.utf8('main');
  assert.throws(() => P.decodeVoucherFields(fields), code('NETWORK_GUARD'));
});

test('decode rejects wrong tags, sizes and currencies', () => {
  const m = key();
  const v = P.signVoucherTerms(C, m.priv, terms(m));
  const base = P.encodeVoucherFields(v);
  const mutate = (i, value) => {
    const f = base.slice();
    f[i] = value;
    return f;
  };
  assert.throws(() => P.decodeVoucherFields(base.slice(0, 8)), code('BAD_FIELD'));
  assert.throws(() => P.decodeVoucherFields(mutate(0, P.utf8('TICK2'))), code('BAD_FIELD'));
  assert.throws(() => P.decodeVoucherFields(mutate(2, C.randomBytes(15))), code('BAD_FIELD'));
  assert.throws(() => P.decodeVoucherFields(mutate(5, P.utf8('EUR'))), code('BAD_FIELD'));
  assert.throws(() => P.decodeVoucherFields(mutate(4, P.u64be(BigInt(P.MAX_CENTS + 1)))), code('BAD_AMOUNT'));
  assert.throws(() => P.decodeVoucherFields(mutate(8, Uint8Array.of(1, 2, 3))), code('BAD_SIGNATURE'));
});

test('redemption consent is bound to one exact voucher state (outpoint)', () => {
  const m = key();
  const id = C.randomBytes(16);
  const at = { txid: randomTxid(), vout: 0 };
  const { redeemerPubKey, signature } = P.signRedemption(C, m.priv, id, at);
  assert.equal(P.verifyRedemptionSignature(C, redeemerPubKey, id, at, signature), true);
  assert.equal(P.verifyRedemptionSignature(C, redeemerPubKey, id, { ...at, vout: 1 }, signature), false);
  assert.equal(P.verifyRedemptionSignature(C, redeemerPubKey, C.randomBytes(16), at, signature), false);
});

test('domain separation: an issuance signature is not a redemption or presentation signature', () => {
  const m = key();
  const v = P.signVoucherTerms(C, m.priv, terms(m));
  assert.equal(P.verifyRedemptionSignature(C, m.pub, v.voucherId, v.anchor, v.merchantSignature), false);
  const ch = { network: 'test', merchantPubKey: m.pub, voucherId: v.voucherId, nonce: C.randomBytes(16), expiresAt: 2_000_000_000 };
  assert.equal(C.verify(m.pub, P.presentationPreimage(ch, v.anchor), v.merchantSignature), false);
});

test('voucher ids are 128-bit random', () => {
  const ids = new Set();
  for (let i = 0; i < 200; i++) ids.add(P.bytesToHex(P.newVoucherId(C)));
  assert.equal(ids.size, 200);
});
