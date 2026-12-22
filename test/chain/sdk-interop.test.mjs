// Requires the real, locked @bsv/sdk (runs in CI). Cross-checks the dependency-
// free core against the official SDK in both directions, offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrivateKey, PushDrop, LockingScript, Script, Transaction } from '@bsv/sdk';
import { nodeCrypto } from '../../dist/crypto/node.js';
import * as P from '../../dist/protocol/index.js';
import { sdkCrypto } from '../../dist/chain/sdk-crypto.js';
import { TestnetKey, buildIssueTx, buildRedeemTx, buildSplitTx, buildTransferTx, sdkScriptVerifier, toLockingScript, txView, verifyScriptsLocally } from '../../dist/chain/sdk.js';
import { fundingTx, issue, key, transfer, world } from '../core/fixtures.mjs';

const toSdk = (view) => Transaction.fromHex(P.bytesToHex(view.raw));

test('CryptoPort interop: node:crypto and @bsv/sdk agree on keys, hashes and signatures', () => {
  for (let i = 0; i < 20; i++) {
    const k = key();
    assert.deepEqual(sdkCrypto.publicKeyFromPrivate(k.priv), k.pub);
    assert.deepEqual(sdkCrypto.hash160(k.pub), nodeCrypto.hash160(k.pub));
    const msg = nodeCrypto.randomBytes(1 + i * 7);
    assert.deepEqual(sdkCrypto.sha256(msg), nodeCrypto.sha256(msg));
    assert.equal(sdkCrypto.verify(k.pub, msg, nodeCrypto.sign(k.priv, msg)), true, 'SDK verifies node signature');
    assert.equal(nodeCrypto.verify(k.pub, msg, sdkCrypto.sign(k.priv, msg)), true, 'node verifies SDK signature');
  }
});

test('TestnetKey: core address/WIF encoding matches the SDK', () => {
  const k = TestnetKey.generate();
  const sdkKey = k.sdk();
  assert.equal(k.address, sdkKey.toAddress([0x6f]));
  assert.equal(k.toWif(), sdkKey.toWif([0xef]));
  assert.equal(TestnetKey.fromWif(k.toWif()).address, k.address);
  assert.throws(() => TestnetKey.fromWif(PrivateKey.fromRandom().toWif()), (e) => e.code === 'NETWORK_GUARD');
});

test('voucher lock is decodable by the official PushDrop template', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  const decoded = PushDrop.decode(LockingScript.fromHex(P.bytesToHex(g.tx.outputs[0].lockingScript)));
  assert.equal(decoded.lockingPublicKey.toDER('hex'), P.bytesToHex(w.alice.pub));
  assert.deepEqual(decoded.fields.map((f) => P.bytesToHex(Uint8Array.from(f))), g.fields.map(P.bytesToHex));
});

test('core-signed transactions pass the SDK interpreter (independent check of the core sighash)', () => {
  const w = world();
  const g = issue(w, { owner: w.alice });
  const t = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  const verify = sdkScriptVerifier();
  assert.equal(verify(g.tx, 0, w.funding.outputs[0]), true, 'anchor P2PKH input');
  assert.equal(verify(t, 0, g.tx.outputs[0]), true, 'voucher input');
  const forged = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.eve, toPub: w.eve.pub, fields: g.fields });
  assert.equal(verify(forged, 0, g.tx.outputs[0]), false);
  for (const tx of [g.tx, t]) assert.equal(toSdk(tx).id('hex'), tx.txid, 'txid agreement');
});

async function sdkWorld() {
  const merchant = TestnetKey.generate();
  const sponsor = TestnetKey.generate();
  const alice = TestnetKey.generate();
  const bob = TestnetKey.generate();
  const eve = TestnetKey.generate();
  const fundingView = fundingTx({ pkh: merchant.pubKeyHash }, 2, 50_000n);
  const funding = toSdk(fundingView);
  const split = await buildSplitTx({ payer: merchant, source: { sourceTransaction: funding, vout: 0 }, recipients: [merchant, merchant, merchant, sponsor, sponsor, sponsor], satoshisEach: 1000 });
  const registry = new P.MerchantRegistry([{ merchantId: 'cafe-tick', displayName: 'Cafe', publicKey: merchant.publicKey, status: 'active' }], sdkCrypto);
  const index = new P.VoucherIndex({ crypto: nodeCrypto, registry, verifyScript: P.templateScriptVerifier(nodeCrypto) });
  return { merchant, sponsor, alice, bob, eve, funding, split, registry, index, slot: (vout) => ({ sourceTransaction: split, vout }) };
}

test('SDK-built lifecycle: split, issue, transfer, redeem — verified by the SDK interpreter AND the core index', async () => {
  const w = await sdkWorld();
  assert.equal(verifyScriptsLocally(w.split), true);
  const sources = [txView(w.split)];
  const { tx: genesis, voucher } = await buildIssueTx({ merchant: w.merchant, anchor: w.slot(0), recipientPubKey: w.alice.publicKey, cents: 2500, termsDigest: P.termsDigestOf(sdkCrypto, 'terms') });
  assert.equal(verifyScriptsLocally(genesis), true);
  const id = P.bytesToHex(voucher.voucherId);
  assert.deepEqual(w.index.admit(txView(genesis), { sources }).geneses, [id]);
  assert.equal(genesis.outputs[0].satoshis, 1);
  assert.ok(genesis.getFee() > 0);

  const t = await buildTransferTx({ voucher: { sourceTransaction: genesis, vout: 0 }, owner: w.alice, newOwnerPubKey: w.bob.publicKey, feeSource: w.slot(3), feePayer: w.sponsor });
  assert.equal(verifyScriptsLocally(t), true);
  assert.equal(w.index.admit(txView(t)).spends[0].kind, 'transfer');
  assert.deepEqual(w.index.lookup(id).current.ownerPubKey, w.bob.publicKey);

  const r = await buildRedeemTx({ voucher: { sourceTransaction: t, vout: 0 }, owner: w.bob, redeemer: w.merchant, feeSource: w.slot(1) });
  assert.equal(verifyScriptsLocally(r), true);
  assert.equal(w.index.admit(txView(r)).spends[0].kind, 'redeem');
  assert.equal(w.index.lookup(id).status, 'redeemed');
});

test('SDK-built attacks: unauthorized signer, double spend, duplicate redemption, altered value', async () => {
  const w = await sdkWorld();
  const sources = [txView(w.split)];
  const { tx: genesis, voucher } = await buildIssueTx({ merchant: w.merchant, anchor: w.slot(0), recipientPubKey: w.alice.publicKey, cents: 2500, termsDigest: P.termsDigestOf(sdkCrypto, 'terms') });
  const id = P.bytesToHex(voucher.voucherId);
  w.index.admit(txView(genesis), { sources });
  const v0 = { sourceTransaction: genesis, vout: 0 };

  const byEve = await buildTransferTx({ voucher: v0, owner: w.eve, newOwnerPubKey: w.eve.publicKey, feeSource: w.slot(3), feePayer: w.sponsor });
  assert.equal(verifyScriptsLocally(byEve), false);
  assert.equal(w.index.admit(txView(byEve)).rejected[0].code, 'SCRIPT_INVALID');

  const toBob = await buildTransferTx({ voucher: v0, owner: w.alice, newOwnerPubKey: w.bob.publicKey, feeSource: w.slot(3), feePayer: w.sponsor });
  const toEve = await buildTransferTx({ voucher: v0, owner: w.alice, newOwnerPubKey: w.eve.publicKey, feeSource: w.slot(4), feePayer: w.sponsor });
  w.index.admit(txView(toBob));
  w.index.admit(txView(toEve));
  assert.equal(w.index.lookup(id).status, 'conflicted');
  w.index.evict(toEve.id('hex'));

  const v1 = { sourceTransaction: toBob, vout: 0 };
  const r1 = await buildRedeemTx({ voucher: v1, owner: w.bob, redeemer: w.merchant, feeSource: w.slot(1) });
  const r2 = await buildRedeemTx({ voucher: v1, owner: w.bob, redeemer: w.merchant, feeSource: w.slot(2) });
  w.index.admit(txView(r1), { confirmation: { state: 'confirmed', height: 10, blockHash: 'ab'.repeat(32) } });
  w.index.admit(txView(r2));
  assert.equal(w.index.lookup(id).status, 'redeemed');
  assert.equal(w.index.lookup(id).history.at(-1).txid, r1.id('hex'));

  const w2 = await sdkWorld();
  const { tx: g2, voucher: v2 } = await buildIssueTx({ merchant: w2.merchant, anchor: w2.slot(0), recipientPubKey: w2.alice.publicKey, cents: 2500, termsDigest: P.termsDigestOf(sdkCrypto, 'terms') });
  w2.index.admit(txView(g2), { sources: [txView(w2.split)] });
  // Alter the value of THIS voucher (same id), not another voucher's fields.
  const fields = P.parseVoucherLockingScript(P.hexToBytes(g2.outputs[0].lockingScript.toHex())).fields;
  const inflated = fields.slice();
  inflated[4] = P.u64be(999999n);
  const altered = await buildTransferTx({ voucher: { sourceTransaction: g2, vout: 0 }, owner: w2.alice, newOwnerPubKey: w2.bob.publicKey, feeSource: w2.slot(3), feePayer: w2.sponsor, fieldsOverride: inflated });
  assert.equal(verifyScriptsLocally(altered), true, 'chain-valid: the script only checks the owner signature');
  w2.index.admit(txView(altered));
  const s2 = w2.index.lookup(P.bytesToHex(v2.voucherId));
  assert.equal(s2.status, 'burned');
  assert.equal(s2.history[0].burnReason, 'ALTERED_SUCCESSOR');
});

test('toLockingScript preserves bytes exactly', () => {
  const k = key();
  const bytes = P.buildVoucherLockingScript(k.pub, [P.utf8('TICK1'), P.utf8('test'), nodeCrypto.randomBytes(16)]);
  assert.equal(toLockingScript(bytes).toHex(), P.bytesToHex(bytes));
  assert.equal(Script.fromHex(P.bytesToHex(bytes)).toHex(), P.bytesToHex(bytes));
});
