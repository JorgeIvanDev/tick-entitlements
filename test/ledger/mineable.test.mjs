// Transactions whose signatures are all valid but which nodes would not mine. Saving one would lock the
// voucher until its fee payer agreed to release it, so the ledger must refuse them at submission.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { C, P, fundingTx, pub, sign, world } from './fixture.mjs';

const FINAL = 0xffffffff, p2pkh = (k) => P.buildP2PKH(k.pkh), parse = (raw) => P.parseTx(Uint8Array.from(raw), C.sha256);
/** Signs every input, then lets `encode` write the unlocking script, which no signature covers. */
function build({ inputs, outputs, version = 1, lockTime = 0, sequence = FINAL, encode = (sig, k) => P.concatBytes(P.encodePush(sig), P.encodePush(k)) }) {
  const tx = { version, lockTime, outputs, inputs: inputs.map((i) => ({ prevout: i.prevout, unlockingScript: new Uint8Array(), sequence })) };
  const signed = inputs.map((i, n) => { const sig = P.signInput(C, i.signer.priv, tx, n, i.spent); return { ...tx.inputs[n], unlockingScript: i.voucher ? P.encodePush(sig) : encode(sig, i.signer.pub) }; });
  return P.finalizeTx({ ...tx, inputs: signed }, C.sha256);
}
const coinbase = (k, n) => P.finalizeTx({ version: 1, lockTime: 0, inputs: [{ prevout: { txid: '0'.repeat(64), vout: FINAL }, unlockingScript: Uint8Array.of(2, n, n), sequence: FINAL }], outputs: [{ satoshis: 10_000n, lockingScript: p2pkh(k) }] }, C.sha256);
const input = (tx, signer) => ({ prevout: { txid: tx.txid, vout: 0 }, spent: tx.outputs[0], signer });
/** An output that looks like a voucher, in a transaction that was never sent. */
const madeUpVoucher = (k) => { const tx = P.finalizeTx({ version: 1, lockTime: 0, inputs: [{ prevout: { txid: 'ab'.repeat(32), vout: 0 }, unlockingScript: new Uint8Array(), sequence: FINAL }], outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(k.pub, [Uint8Array.of(1, 2, 3)]) }] }, C.sha256); return { raw: tx.raw, input: { ...input(tx, k), voucher: true } }; };

/** Alice's transfer to Bob with Eve paying the fee. `change` alters it before it is signed. */
async function transfer(t, change) {
  const w = world(t), v = await w.issued(1), { eve, bob, alice } = w.k, [txid, vout] = v.outpoint.split(':'), spent = parse(w.parentOf(v)).outputs[+vout], fee = fundingTx(eve, 1); w.chain.fund(fee.raw);
  const parts = { inputs: [{ prevout: { txid, vout: +vout }, spent, signer: alice, voucher: true }, input(fee, eve)], outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(bob.pub, P.parseVoucherLockingScript(spent.lockingScript).fields) }, { satoshis: 9000n, lockingScript: p2pkh(eve) }] };
  const { extra = [], ...over } = change(parts, w), tx = build({ ...parts, ...over }), { operation } = w.store.reserveTransfer(v.owner, 'k', { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(bob) });
  return { w, id: operation.id, submit: () => w.store.submit(operation.id, tx.raw, [fee.raw, ...extra], w.chain) };
}
const refused = {
  'it is not final until a time in the future': [() => ({ lockTime: 4_000_000_000, sequence: FINAL - 1 }), /not final/],
  'its version is not 1': [() => ({ version: 2 }), /version/],
  'the fee payer padded their unlocking script': [() => ({ encode: (sig, k) => P.concatBytes(Uint8Array.of(0x4c, sig.length), sig, P.encodePush(k)) }), /input 1 is not in its shortest encoding/],
  'it creates an output type that is no longer valid': [({ outputs }, w) => ({ outputs: [outputs[0], { satoshis: 9000n, lockingScript: P.concatBytes(Uint8Array.of(0xa9, 0x14), w.k.eve.pkh, Uint8Array.of(0x87)) }] }), /outputs must be/],
  'it creates an ordinary output worth nothing': [({ outputs }, w) => ({ outputs: [...outputs, { satoshis: 0n, lockingScript: p2pkh(w.k.eve) }] }), /worth nothing/],
  'it also spends a made-up output that looks like a voucher': [({ inputs }, w) => { const m = madeUpVoucher(w.k.eve); return { inputs: [...inputs, m.input], extra: [m.raw] }; }, /only the reserved voucher and ordinary coins/],
};
for (const [why, [change, error]] of Object.entries(refused)) test(`refused, although every signature is valid: ${why}`, async (t) => {
  const { w, id, submit } = await transfer(t, change); await assert.rejects(submit(), error); assert.deepEqual([w.store.operation(id).state, w.store.operation(id).candidate], ['reserved', null]);
});
test('the same transfer is accepted unaltered, with a lock time or a sequence that has no effect alone, and with a data output', async (t) => {
  const data = P.concatBytes(Uint8Array.of(0x00, 0x6a), P.encodePush(P.utf8('receipt')));
  for (const change of [() => ({}), () => ({ lockTime: 4_000_000_000 }), () => ({ sequence: 0 }), ({ outputs }) => ({ outputs: [...outputs, { satoshis: 0n, lockingScript: data }] })]) assert.equal((await (await transfer(t, change)).submit()).state, 'prepared');
});
test('a block reward pays a fee only after 100 confirmations', async (t) => {
  let reward; const { w, submit } = await transfer(t, ({ inputs }, w) => { reward = coinbase(w.k.eve, 1); w.chain.fund(reward.raw); return { inputs: [inputs[0], input(reward, w.k.eve)], extra: [reward.raw] }; });
  const height = w.chain.headers.tipHeight(); while (w.chain.headers.tipHeight() < height + 98) w.chain.mine(); await assert.rejects(submit(), /needs 100 confirmations first/); w.chain.mine(); assert.equal((await submit()).state, 'prepared');
});
test('an issue and a release are held to the same rules', async (t) => {
  const w = world(t), { cafe, alice } = w.k, { operation: o } = w.store.reserveIssue('cafe', 'k', w.req(1)), funding = fundingTx(cafe, 1); w.chain.fund(funding.raw);
  const good = sign.issue({ merchant: cafe, owner: alice, voucherId: o.voucher_id, funding }), inputs = [input(funding, cafe)], { outputs } = good.tx, made = madeUpVoucher(cafe), submit = (x, extra = []) => w.store.submit(o.id, build({ inputs, outputs, ...x }).raw, [funding.raw, ...extra], w.chain);
  await assert.rejects(submit({ inputs: [...inputs, made.input] }, [made.raw]), /ordinary coins/); await assert.rejects(submit({ version: 2 }), /version/); assert.equal((await submit({})).state, 'prepared');
  const release = (x, extra = []) => w.store.submitRelease(o.id, build({ inputs, outputs: [{ satoshis: 9000n, lockingScript: p2pkh(cafe) }], ...x }).raw, [funding.raw, ...extra], w.chain), reward = coinbase(cafe, 2); w.chain.fund(reward.raw);
  await assert.rejects(release({ lockTime: 4_000_000_000, sequence: 0 }), /not final/); await assert.rejects(release({ encode: (sig, k) => P.concatBytes(P.encodePush(sig), Uint8Array.of(0x4c, 33), k) }), /shortest encoding/); await assert.rejects(release({ inputs: [...inputs, input(reward, cafe)] }, [reward.raw]), /100 confirmations/);
  assert.equal(w.store.releasesOf(o).length, 0); await release({}); assert.equal(w.store.releasesOf(o).length, 1);
});
