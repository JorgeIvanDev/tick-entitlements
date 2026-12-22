import {test} from 'node:test'; import assert from 'node:assert/strict';
import {parseTx, serializeTx, hash256, displayHash} from '../core/tx.mjs'; import {merkleRoot, parseHeader, verifyInclusion} from '../core/proof.mjs';
// Public historical data, used only as known-answer vectors: Bitcoin block 170 and the testnet genesis header.
const A = 'b1fea52486ce0c62bb442b530a3f0132b826c74e473d1f2c220bfa78111c5082', B = 'f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16', ROOT = '7dac2c5666815c17a3b36427de37bb9d2e2c5ccec3f8633eb91a4205cb4c10ff';
const GENESIS_TX = '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000';
const TESTNET_GENESIS = '01000000' + '00'.repeat(32) + '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' + 'dae5494d' + 'ffff001d' + '1aa4ae18';
test('real two-transaction block merkle root matches from both leaves', () => {
  assert.equal(merkleRoot(A, 0, [B]), ROOT); assert.equal(merkleRoot(B, 1, [A]), ROOT);
  assert.notEqual(merkleRoot(B, 0, [A]), ROOT); assert.throws(() => merkleRoot(A, 2, [B]), /index/);
});
test('real transaction id and byte-exact round trip', () => {
  const t = parseTx(Buffer.from(GENESIS_TX, 'hex')); assert.equal(t.txid, '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
  assert.equal(serializeTx(t).toString('hex'), GENESIS_TX);
});
test('real BSV testnet genesis proof accepted; tampering, wrong network and weak work refused', async () => {
  const headers = {headerAt: () => TESTNET_GENESIS, tipHeight: () => 0}, rawTx = Buffer.from(GENESIS_TX, 'hex'), proof = {height: 0, index: 0, nodes: []};
  const ok = await verifyInclusion({network: 'testnet', rawTx, proof, headers}); assert.equal(ok.blockHash, '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943');
  await assert.rejects(verifyInclusion({network: 'mainnet', rawTx, proof, headers}), /not permitted/);
  const bad = Buffer.from(rawTx); bad[100] ^= 1; await assert.rejects(verifyInclusion({network: 'testnet', rawTx: bad, proof, headers}), /root mismatch/);
  assert.throws(() => parseHeader(TESTNET_GENESIS.slice(0, -2) + '19', 0x1d00ffff), /proof of work/); assert.throws(() => parseHeader(TESTNET_GENESIS.replace('ffff001d', 'ffff7f20'), 0x1d00ffff), /below network limit/);
  await assert.rejects(verifyInclusion({network: 'testnet', rawTx, proof, headers: {headerAt: () => null, tipHeight: () => 9}}), /unavailable/);
});
test('malformed transactions are refused', () => {
  const g = Buffer.from(GENESIS_TX, 'hex'); assert.throws(() => parseTx(g.subarray(0, -1)), /truncated/); assert.throws(() => parseTx(Buffer.concat([g, Buffer.from([0])])), /trailing/); assert.throws(() => parseTx(Buffer.alloc(64)), /64-byte/);
  const o = {outpoint: `${A}:0`}; assert.throws(() => parseTx(serializeTx({inputs: [o, o], outputs: [{satoshis: 1, script: Buffer.from([0x51])}]})), /duplicate input/);
});
test('duplicate marker is only valid for a left-hand node', () => { assert.equal(merkleRoot(A, 0, ['*']), displayHash(hash256(Buffer.concat([Buffer.from(A, 'hex').reverse(), Buffer.from(A, 'hex').reverse()])))); assert.throws(() => merkleRoot(A, 1, ['*']), /duplicate/); });
