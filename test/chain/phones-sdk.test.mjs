// Requires the real @bsv/sdk (runs in CI). What the two phones build with the protocol core is read back
// and checked by the official SDK: format, transaction id and every script, in its own interpreter.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { Transaction } from '@bsv/sdk';
import { sdkCrypto } from '../../dist/chain/sdk-crypto.js'; import { TestnetKey, buildIssueTx, buildTransferTx, txView, verifyScriptsLocally } from '../../dist/chain/sdk.js'; import * as T from '../../dist/phones/till.js'; import { FakeNet, P } from '../phones/net.mjs';

const crypto = sdkCrypto, fast = { pollMs: 1, waitMs: 200 };
function same(what, mine, theirs) { let i = 0; while (i < mine.length && mine[i] === theirs[i]) i++; assert.ok(mine === theirs, `${what} differs at byte ${i >> 1} of ${mine.length / 2}: mine ${mine.slice(Math.max(0, i - 24), i + 48)}, SDK ${theirs.slice(Math.max(0, i - 24), i + 48)}`); }
function sdkAgrees(built) { const hex = T.extendedHex(built), tx = Transaction.fromHexEF(hex); same('transaction', P.bytesToHex(built.tx.raw), tx.toHex()); same('Extended Format', hex, tx.toHexEF()); assert.equal(tx.id('hex'), built.tx.txid); assert.ok(verifyScriptsLocally(tx), 'the SDK interpreter rejects a script'); return tx; }
test('the SDK accepts the voucher the shop issues and the redemption both phones sign', async () => {
  const net = new FakeNet(), shop = TestnetKey.generate(), customer = TestnetKey.generate(); net.fund(shop.pubKeyHash);
  const issue = T.issueVoucher({ crypto, shop, coin: T.pickCoin(await net.utxos(shop.address), new Set()), customer: customer.publicKey, cents: 2500, parts: 4 }); sdkAgrees(issue); assert.equal((await T.deliver(net, issue.tx.txid, T.extendedHex(issue), fast)).verdict, 'accepted');
  const { found: [v] } = await T.findVouchers({ crypto, net, customer, address: customer.address, known: new Set() }), request = T.requestRedemption({ crypto, shop, voucher: v, coin: T.pickCoin(await net.utxos(shop.address), new Set()) }), paid = await T.approveRedemption({ crypto, net, customer, voucher: v, request });
  const tx = sdkAgrees(paid); tx.inputs[0].unlockingScript = Transaction.fromHexEF(T.extendedHex(issue)).inputs[0].unlockingScript; assert.equal(verifyScriptsLocally(tx), false, 'and it does reject a wrong signature');
});
test('a voucher issued and passed on by the SDK builders is honoured by the shop phone', async () => {
  const net = new FakeNet(), shop = TestnetKey.generate(), [alice, bob] = [TestnetKey.generate(), TestnetKey.generate()], coin = (k) => ({ sourceTransaction: Transaction.fromHex(P.bytesToHex(net.fund(k.pubKeyHash, 50_000n).raw)), vout: 0 }), put = (tx) => net.add({ tx: txView(tx), spent: tx.inputs.map((i) => { const o = i.sourceTransaction.outputs[i.sourceOutputIndex]; return { satoshis: BigInt(o.satoshis), lockingScript: P.hexToBytes(o.lockingScript.toHex()) }; }) });
  const { tx: issued } = await buildIssueTx({ merchant: shop, anchor: coin(shop), recipientPubKey: alice.publicKey, cents: 900, termsDigest: P.termsDigestOf(crypto, 'terms') }); put(issued);
  const moved = await buildTransferTx({ voucher: { sourceTransaction: issued, vout: 0 }, owner: alice, newOwnerPubKey: bob.publicKey, feeSource: coin(alice), feePayer: alice }); put(moved);
  const v = await T.readVoucher({ crypto, net, at: { txid: moved.id('hex'), vout: 0 }, shop: shop.publicKey }); assert.deepEqual([v.voucher.cents, v.steps.length, P.bytesToHex(v.owner)], [900, 2, P.bytesToHex(bob.publicKey)]);
});
