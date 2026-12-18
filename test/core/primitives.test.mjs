import { test } from 'node:test';
import assert from 'node:assert/strict';
import { C, P, key } from './fixtures.mjs';

const code = (c) => (e) => e instanceof P.ProtocolError && e.code === c;
const ONE = P.hexToBytes('0000000000000000000000000000000000000000000000000000000000000001');

test('secp256k1 known vector: private key 1', () => {
  const pub = C.publicKeyFromPrivate(ONE);
  assert.equal(P.bytesToHex(pub), '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
  assert.equal(P.bytesToHex(C.hash160(pub)), '751e76e8199196d454941c45d1b3a323f1433bd6');
  // Base58Check against the well-known mainnet encodings of key 1 (encoder check only).
  assert.equal(P.base58CheckEncode(P.concatBytes(Uint8Array.of(0x00), C.hash160(pub)), C.sha256), '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH');
  assert.equal(P.base58CheckEncode(P.concatBytes(Uint8Array.of(0x80), ONE, Uint8Array.of(1)), C.sha256), 'KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn');
  assert.equal(P.encodeTestnetAddress(C.hash160(pub), C.sha256), 'mrCDrCybB6J1vRfbwM5hemdJz73FwDBC8r');
});

test('signatures are strict DER, low-S, and verify only for the right key and message', () => {
  const k = key();
  const other = key();
  const msg = P.utf8('hello tick');
  for (let i = 0; i < 25; i++) {
    const sig = C.sign(k.priv, msg);
    assert.ok(P.parseDerSignature(sig));
    assert.ok(P.isLowS(sig));
    assert.equal(C.verify(k.pub, msg, sig), true);
    assert.equal(C.verify(other.pub, msg, sig), false);
    assert.equal(C.verify(k.pub, P.utf8('hello tock'), sig), false);
  }
});

test('high-S (malleated) and non-strict DER signatures are rejected', () => {
  const k = key();
  const msg = P.utf8('m');
  const sig = C.sign(k.priv, msg);
  const { r, s } = P.parseDerSignature(sig);
  const high = P.encodeDerSignature(r, P.SECP256K1_N - s);
  assert.equal(P.isLowS(high), false);
  assert.equal(C.verify(k.pub, msg, high), false);
  const padded = Uint8Array.from([0x30, sig[1] + 1, ...sig.slice(2, 4), 0x00, ...sig.slice(4)]);
  padded[3] = sig[3] + 1;
  assert.equal(P.parseDerSignature(padded), null);
  assert.equal(C.verify(k.pub, msg, padded), false);
  assert.equal(C.verify(k.pub, msg, sig.slice(0, -1)), false);
});

test('network guard: only the literal "test" network exists', () => {
  P.assertTestnet('test');
  for (const n of ['main', 'mainnet', 'stn', 'TEST', undefined, null, 1]) assert.throws(() => P.assertTestnet(n), code('NETWORK_GUARD'));
});

test('network guard: outbound endpoints are allowlisted and canonical', () => {
  const ok = [
    'https://arcade-v2-testnet-us-1.bsvblockchain.tech/tx',
    'https://api.whatsonchain.com/v1/bsv/test/tx/' + 'a'.repeat(64) + '/hex',
  ];
  for (const u of ok) assert.equal(P.assertTestnetEndpoint(u), u);
  const bad = [
    'https://arcade-us-1.bsvblockchain.tech/tx',
    'https://arc.gorillapool.io/v1/policy',
    'https://api.whatsonchain.com/v1/bsv/main/tx/raw',
    'https://api.whatsonchain.com/v1/bsv/test/../main/tx/raw',
    'https://api.whatsonchain.com/v1/bsv/test/%2e%2e/main/tx/raw',
    'http://api.whatsonchain.com/v1/bsv/test/tx/raw',
    'https://api.whatsonchain.com:8443/v1/bsv/test/tx/raw',
    'https://user:pw@api.whatsonchain.com/v1/bsv/test/tx/raw',
    'https://api.whatsonchain.com.evil.example/v1/bsv/test/tx/raw',
  ];
  for (const u of bad) assert.throws(() => P.assertTestnetEndpoint(u), code('NETWORK_GUARD'), u);
});

test('network guard: mainnet addresses and WIFs are refused on decode', () => {
  const k = key();
  const addr = P.encodeTestnetAddress(k.pkh, C.sha256);
  assert.ok(/^[mn]/.test(addr));
  assert.deepEqual(P.decodeTestnetAddress(addr, C.sha256), k.pkh);
  assert.throws(() => P.decodeTestnetAddress('1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH', C.sha256), code('NETWORK_GUARD'));
  assert.throws(() => P.decodeTestnetWif('KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn', C.sha256), code('NETWORK_GUARD'));
  const wif = P.encodeTestnetWif(k.priv, C.sha256);
  assert.ok(wif.startsWith('c'));
  assert.deepEqual(P.decodeTestnetWif(wif, C.sha256), k.priv);
  const corrupted = wif.slice(0, -1) + (wif.endsWith('a') ? 'b' : 'a');
  assert.throws(() => P.decodeTestnetWif(corrupted, C.sha256), code('BAD_ENCODING'));
});

test('raw transaction parser: Bitcoin genesis coinbase vector', () => {
  const hex =
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000';
  const tx = P.parseTxHex(hex, C.sha256);
  assert.equal(tx.txid, '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
  assert.equal(tx.outputs[0].satoshis, 5_000_000_000n);
  assert.equal(P.bytesToHex(P.serializeTx(tx)), hex);
  assert.throws(() => P.parseTxHex(hex + '00', C.sha256), code('BAD_TX'));
  // Non-canonical varint for the input count (0xfd 0x01 0x00 instead of 0x01).
  const nonCanonical = hex.slice(0, 8) + 'fd0100' + hex.slice(10);
  assert.throws(() => P.parseTxHex(nonCanonical, C.sha256), code('BAD_TX'));
});

test('voucher locking script round-trips and rejects non-canonical or extended shapes', () => {
  const k = key();
  const fields = [P.utf8('TICK1'), P.utf8('test'), C.randomBytes(16)];
  const script = P.buildVoucherLockingScript(k.pub, fields);
  const parsed = P.parseVoucherLockingScript(script);
  assert.deepEqual(parsed.ownerPubKey, k.pub);
  assert.deepEqual(parsed.fields, fields);
  assert.equal(P.parseVoucherLockingScript(P.concatBytes(script, Uint8Array.of(P.OP.OP_DROP))), null);
  // Same field pushed with PUSHDATA1 instead of a direct push: non-canonical, refused.
  const nonCanonical = P.concatBytes(script.slice(0, 35), Uint8Array.of(P.OP.OP_PUSHDATA1, 5), P.utf8('TICK1'), script.slice(41));
  assert.equal(P.parseVoucherLockingScript(nonCanonical), null);
  assert.equal(P.parseVoucherLockingScript(P.buildP2PKH(k.pkh)), null);
  assert.deepEqual(P.parseP2PKH(P.buildP2PKH(k.pkh)), k.pkh);
});

test('redemption marker round-trips exactly', () => {
  const k = key();
  const id = C.randomBytes(16);
  const sig = C.sign(k.priv, P.utf8('x'));
  const m = P.buildRedemptionMarker(id, k.pub, sig);
  const parsed = P.parseRedemptionMarker(m);
  assert.deepEqual(parsed.voucherId, id);
  assert.deepEqual(parsed.redeemerPubKey, k.pub);
  assert.equal(P.parseRedemptionMarker(P.concatBytes(m, Uint8Array.of(0x00))), null);
});
