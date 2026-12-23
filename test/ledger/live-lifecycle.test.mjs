// The first Tick voucher issued, transferred and redeemed on BSV TESTNET, replayed from the raw
// transactions and block headers in docs/evidence. No network. Every future version must still accept it.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import { C, P } from './fixture.mjs'; import { verifyInclusion } from '../../dist/ledger/index.js';
const live = JSON.parse(readFileSync(new URL('../../docs/evidence/live-lifecycle-2026-12-23.json', import.meta.url), 'utf8')), tx = (what) => { const t = live.transactions.find((x) => x.what === what); return { ...t, view: P.parseTxHex(t.raw, C.sha256) }; };
const [split, issue, transfer, redeem] = ['split', 'issue', 'transfer', 'redeem'].map(tx), voucher = P.decodeVoucherFields(P.parseVoucherLockingScript(issue.view.outputs[0].lockingScript).fields), address = (key) => P.encodeTestnetAddress(C.hash160(key), C.sha256);
const index = () => new P.VoucherIndex({ crypto: C, registry: new P.MerchantRegistry([{ merchantId: 'cafe-tick', displayName: 'Cafe Tick', publicKey: voucher.merchantPubKey, status: 'active' }], C), verifyScript: P.templateScriptVerifier(C) });
test('live testnet: every transaction id and block proof verifies', async () => {
  for (const t of [split, issue, transfer, redeem]) { assert.equal(t.view.txid, t.txid, t.what); const s = await verifyInclusion({ network: 'testnet', rawTx: t.view.raw, proof: t.proof, headers: { headerAt: (h) => (h === t.proof.height ? t.header : null), tipHeight: () => t.proof.height }, minConfirmations: 1 }); assert.equal(s.blockHash, t.blockHash, t.what); }
  assert.ok(issue.proof.height < transfer.proof.height && transfer.proof.height < redeem.proof.height);
});
test('live testnet: the TICK1 rules replay issue, transfer and redeem, and nothing is left outstanding', () => {
  const ix = index(), id = P.bytesToHex(voucher.voucherId); assert.deepEqual(ix.admit(issue.view, { sources: [split.view] }).geneses, [id]); assert.equal(voucher.cents, 2500); assert.equal(address(ix.lookup(id).current.ownerPubKey), live.addresses.alice); assert.equal(address(voucher.merchantPubKey), live.addresses.merchant);
  assert.equal(ix.admit(transfer.view).spends[0].kind, 'transfer'); assert.equal(address(ix.lookup(id).current.ownerPubKey), live.addresses.bob); assert.equal(ix.outstandingCents('cafe-tick'), 2500n);
  assert.equal(ix.admit(redeem.view).spends[0].kind, 'redeem'); assert.equal(ix.lookup(id).status, 'redeemed'); assert.equal(ix.outstandingCents('cafe-tick'), 0n);
});
test('live testnet: changing one byte of the real transfer or its proof is refused', async () => {
  const bad = transfer.view.raw.slice(); bad[60] ^= 1; const ix = index(); ix.admit(issue.view, { sources: [split.view] }); assert.equal(ix.admit(P.parseTx(bad, C.sha256)).admitted, false);
  const headers = { headerAt: () => transfer.header, tipHeight: () => transfer.proof.height }; await assert.rejects(verifyInclusion({ network: 'testnet', rawTx: transfer.view.raw, proof: { ...transfer.proof, index: transfer.proof.index ^ 1 }, headers, minConfirmations: 1 }), /merkle root mismatch/);
});
