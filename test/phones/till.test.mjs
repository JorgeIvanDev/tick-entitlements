// The shop phone and the customer phone, with everything they pass to each other going through the text
// of a code, exactly as a camera would read it. Runs on a stand-in network (net.mjs) with real signatures.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { decodeCode, encodeCode } from '../../dist/phones/links.js'; import * as T from '../../dist/phones/till.js';
import { C, FakeNet, P, parseExtended, person } from './net.mjs';

const scan = (code) => decodeCode(`#${encodeCode(code)}`), fast = { pollMs: 1, waitMs: 200 };
function shopAndCustomer(coins = 1) { const net = new FakeNet(), shop = person(), customer = person(); for (let i = 0; i < coins; i++) net.fund(shop.pubKeyHash); return { net, shop, customer }; }
const coinFor = async (w, held = new Set()) => T.pickCoin(await w.net.utxos(w.shop.address), held), send = (w, b) => T.deliver(w.net, b.tx.txid, T.extendedHex(b), fast);
async function give(w, cents = 2500, over = {}) { const b = T.issueVoucher({ crypto: C, shop: w.shop, coin: await coinFor(w), customer: scan({ kind: 'customer', key: w.customer.publicKey }).key, cents, ...over }); assert.equal((await send(w, b)).verdict, 'accepted'); return b; }
const arrived = async (w, who = w.customer, known = new Set()) => (await T.findVouchers({ crypto: C, net: w.net, customer: who, address: who.address, known })).found;
/** The shop scans the voucher and accepts it; the customer scans the reply. */
async function ask(w, held) { const { at } = scan({ kind: 'voucher', at: held.at }), seen = await T.readVoucher({ crypto: C, net: w.net, at, shop: w.shop.publicKey }), request = T.requestRedemption({ crypto: C, shop: w.shop, voucher: seen, coin: await coinFor(w) }); return { seen, request: scan({ kind: 'request', request }).request }; }
const approve = (w, voucher, request, who = w.customer) => T.approveRedemption({ crypto: C, net: w.net, customer: who, voucher, request });
const outcome = (w, voucher) => T.whatHappened({ crypto: C, net: w.net, voucher });

/** `from` signs the voucher over to `to` with a transfer of their own making, outside both pages. */
function handOver(w, held, from, to) {
  const coin = w.net.fund(from.pubKeyHash), out = held.steps.at(-1).outputs[held.at.vout], un = { version: 1, lockTime: 0, inputs: [held.at, { txid: coin.txid, vout: 0 }].map((prevout) => ({ prevout, unlockingScript: new Uint8Array(), sequence: 0xffffffff })), outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(to.publicKey, P.parseVoucherLockingScript(out.lockingScript).fields) }, { satoshis: 1n, lockingScript: P.buildP2PKH(to.pubKeyHash) }] };
  const sig = (n, o) => P.encodePush(P.signInput(C, from.privateKeyBytes, un, n, o)), tx = P.finalizeTx({ ...un, inputs: [{ ...un.inputs[0], unlockingScript: sig(0, out) }, { ...un.inputs[1], unlockingScript: P.concatBytes(sig(1, coin.outputs[0]), P.encodePush(from.publicKey)) }] }, C.sha256);
  w.net.add({ tx, spent: [out, coin.outputs[0]] }); return tx.txid;
}

test('a voucher goes from the shop to the customer and back, and the shop sees it paid on its own phone', async () => {
  const w = shopAndCustomer(); await give(w); const [v] = await arrived(w); assert.deepEqual([v.voucher.cents, P.bytesToHex(v.owner)], [2500, P.bytesToHex(w.customer.publicKey)]);
  const { seen, request } = await ask(w, v); assert.deepEqual(await outcome(w, seen), { state: 'waiting' });
  const signed = await approve(w, v, request); assert.equal((await send(w, signed)).verdict, 'accepted'); assert.deepEqual(await outcome(w, seen), { state: 'redeemed', txid: signed.tx.txid });
  assert.equal(await w.net.spentBy(v.at.txid, v.at.vout), signed.tx.txid);
});
test('what is sent is the standard transaction plus the spent outputs, as the broadcaster expects', async () => {
  const w = shopAndCustomer(); const issue = await give(w), [v] = await arrived(w), paid = await approve(w, v, (await ask(w, v)).request);
  for (const b of [issue, paid]) { const back = parseExtended(T.extendedHex(b)); assert.equal(P.bytesToHex(back.tx.raw), P.bytesToHex(b.tx.raw)); assert.equal(back.tx.txid, b.tx.txid); assert.deepEqual(back.spent, b.spent); }
});
test('the customer needs no coins: the shop pays both fees and gets its change back', async () => {
  const w = shopAndCustomer(), before = 100_000; const i = await give(w), [v] = await arrived(w), { request } = await ask(w, v), r = await approve(w, v, request); await send(w, r);
  const left = (await w.net.utxos(w.shop.address)).reduce((n, u) => n + u.satoshis, 0), bytes = i.tx.raw.length + r.tx.raw.length; assert.ok(before - left < 120 && before - left >= bytes / 10, `${before - left} satoshis for ${bytes} bytes`);
  assert.deepEqual((await w.net.utxos(w.customer.address)).map((u) => u.satoshis), [1]);
});
test('codes survive the trip and stay small enough to scan; damaged or foreign ones are refused', async () => {
  const w = shopAndCustomer(); await give(w); const [v] = await arrived(w), { request } = await ask(w, v), text = encodeCode({ kind: 'request', request }); assert.deepEqual(scan({ kind: 'request', request }).request, request); assert.ok(text.length <= 254, `${text.length} characters`);
  const raw = Buffer.from(text.slice(2), 'base64url'); raw[0] = 2; assert.throws(() => decodeCode(`r=${raw.toString('base64url')}`), /damaged/, 'a later version'); assert.equal(decodeCode(''), null); assert.equal(decodeCode('#top'), null); for (const t of ['c=', 'c=AAAA', 'v=AAAA', 'r=AAAA', 'c=%00', `r=${'A'.repeat(252)}`, `r=${'A'.repeat(500)}`, `${text}A`, text.slice(0, -1)]) assert.throws(() => decodeCode(t), /damaged/, t);
});
test('two vouchers can wait for approval at once, each with its own coin', async () => {
  const w = shopAndCustomer(), held = new Set(); await give(w, 500, { parts: 4 }); await give(w, 1000); const vs = await arrived(w); assert.deepEqual(vs.map((v) => v.voucher.cents).sort((a, b) => a - b), [500, 1000]);
  const asks = []; for (const v of vs) { const coin = await coinFor(w, held); held.add(P.outpointKey(coin)); asks.push([v, T.requestRedemption({ crypto: C, shop: w.shop, voucher: v, coin })]); }
  for (const [v, request] of asks) assert.equal((await send(w, await approve(w, v, request))).verdict, 'accepted');
});
test('the shop refuses vouchers of another shop, made-up ones, and things that are not vouchers', async () => {
  const w = shopAndCustomer(), rival = person(); w.net.fund(rival.pubKeyHash); const read = (at) => T.readVoucher({ crypto: C, net: w.net, at, shop: w.shop.publicKey });
  const other = T.issueVoucher({ crypto: C, shop: rival, coin: T.pickCoin(await w.net.utxos(rival.address), new Set()), customer: w.customer.publicKey, cents: 2500 }); await send(w, other); await assert.rejects(read({ txid: other.tx.txid, vout: 0 }), /another shop/);
  const b = await give(w); await assert.rejects(read({ txid: b.tx.txid, vout: 1 }), /not point to a voucher/); await assert.rejects(read({ txid: b.tx.txid, vout: 9 }), /not point to a voucher/);
  // A copy of a real voucher's terms, locked to a thief, in a transaction the shop never signed.
  const thief = person(), coin = w.net.fund(thief.pubKeyHash), fields = P.parseVoucherLockingScript(b.tx.outputs[0].lockingScript).fields, un = { version: 1, lockTime: 0, inputs: [{ prevout: { txid: coin.txid, vout: 0 }, unlockingScript: new Uint8Array(), sequence: 0xffffffff }], outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(thief.publicKey, fields) }] };
  const copy = P.finalizeTx({ ...un, inputs: [{ ...un.inputs[0], unlockingScript: P.concatBytes(P.encodePush(P.signInput(C, thief.privateKeyBytes, un, 0, coin.outputs[0])), P.encodePush(thief.publicKey)) }] }, C.sha256); w.net.add({ tx: copy, spent: [coin.outputs[0]] }); await assert.rejects(read({ txid: copy.txid, vout: 0 }), /not issued by the shop/);
});
test('the customer refuses to sign anything but a redemption of that voucher at the shop that issued it', async () => {
  const w = shopAndCustomer(2); await give(w); await give(w, 900); const [a, b] = await arrived(w), { request } = await ask(w, a), evil = person(), over = (x) => ({ ...request, ...x });
  await assert.rejects(approve(w, b, request), /another voucher/); await assert.rejects(approve(w, a, request, evil), /another voucher/);
  const forged = P.signRedemption(C, evil.privateKeyBytes, a.voucher.voucherId, a.at).signature; await assert.rejects(approve(w, a, over({ consent: forged })), /not made by the shop/);
  const wrongOutput = P.signRedemption(C, w.shop.privateKeyBytes, a.voucher.voucherId, b.at).signature; await assert.rejects(approve(w, a, over({ consent: wrongOutput })), /not made by the shop/);
  await assert.rejects(approve(w, a, over({ change: request.change - 1n })), /shop's part/); await assert.rejects(approve(w, a, over({ coinSignature: forged })), /shop's part/); await assert.rejects(approve(w, a, over({ coin: { ...request.coin, vout: 40 } })), /could not be found/);
});
test('a voucher works once: after it is used, or moved away, the shop is told', async () => {
  const w = shopAndCustomer(2); await give(w); const [v] = await arrived(w), first = await ask(w, v), second = await ask(w, v); await send(w, await approve(w, v, first.request));
  const again = await send(w, await approve(w, v, second.request)); assert.equal(again.verdict, 'refused'); assert.match(again.detail, /double spend/); assert.equal((await outcome(w, second.seen)).state, 'redeemed');
  // The customer signs the voucher over to someone else instead of approving.
  await give(w, 700); const x = (await arrived(w)).find((h) => h.voucher.cents === 700), friend = person(), { seen } = await ask(w, x), txid = handOver(w, x, w.customer, friend); assert.deepEqual(await outcome(w, seen), { state: 'moved', txid });
  // The friend's phone finds it, and the shop still honours it: it can be followed back to its issue.
  const [mine] = await arrived(w, friend), r = await ask(w, mine); assert.equal(mine.steps.length, 2); assert.equal((await send(w, await approve(w, mine, r.request, friend))).verdict, 'accepted'); assert.equal((await outcome(w, r.seen)).state, 'redeemed');
});
test('the shop refuses a forged voucher that names it, a raised amount, and one voucher copied into two', async () => {
  const w = shopAndCustomer(), thief = w.customer, read = (txid, vout = 0) => T.readVoucher({ crypto: C, net: w.net, at: { txid, vout }, shop: w.shop.publicKey }); await give(w, 500); const [v] = await arrived(w);
  /** Puts a transaction of the thief's own making on the chain; every signature on it is valid. */
  const mine = (inputs, outputs) => { const un = { version: 1, lockTime: 0, inputs: inputs.map((i) => ({ prevout: i.prevout, unlockingScript: new Uint8Array(), sequence: 0xffffffff })), outputs }, tx = P.finalizeTx({ ...un, inputs: un.inputs.map((x, n) => { const sig = P.encodePush(P.signInput(C, thief.privateKeyBytes, un, n, inputs[n].out)); return { ...x, unlockingScript: inputs[n].voucher ? sig : P.concatBytes(sig, P.encodePush(thief.publicKey)) }; }) }, C.sha256); w.net.add({ tx, spent: inputs.map((i) => i.out) }); return tx.txid; };
  const coin = () => { const c = w.net.fund(thief.pubKeyHash); return { prevout: { txid: c.txid, vout: 0 }, out: c.outputs[0] }; }, voucherOutput = (fields) => ({ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(thief.publicKey, fields) });
  const a = coin(), forged = { ...v.voucher, cents: 50_000, anchor: a.prevout, voucherId: C.randomBytes(16) }; forged.merchantSignature = P.signVoucherTerms(C, thief.privateKeyBytes, { ...forged, merchantPubKey: thief.publicKey }).merchantSignature; // the shop's name, the thief's signature
  await assert.rejects(read(mine([a], [voucherOutput(P.encodeVoucherFields(forged))])), /not a valid voucher/);
  const real = { prevout: v.at, out: v.steps.at(-1).outputs[0], voucher: true }, fields = P.parseVoucherLockingScript(real.out.lockingScript).fields, copies = mine([real, coin()], [voucherOutput(fields), voucherOutput(fields)]);
  await assert.rejects(read(copies, 0), /not a valid voucher/); await assert.rejects(read(copies, 1), /not a valid voucher/);
  await give(w, 700); const x = (await arrived(w)).find((h) => h.voucher.cents === 700), raised = P.encodeVoucherFields({ ...x.voucher, cents: 70_000 }); await assert.rejects(read(mine([{ prevout: x.at, out: x.steps[0].outputs[0], voucher: true }, coin()], [voucherOutput(raised)])), /not issued by the shop|not a valid voucher/);
});
test('a voucher that changed hands 29 times is still followed back to its issue; one more is too many', async () => {
  const w = shopAndCustomer(); await give(w); let [v] = await arrived(w), from = w.customer; const read = (at) => T.readVoucher({ crypto: C, net: w.net, at, shop: w.shop.publicKey });
  for (let i = 0; i < 29; i++) { const to = person(), txid = handOver(w, v, from, to); from = to; v = await read({ txid, vout: 0 }); } assert.equal(v.steps.length, 30); await assert.rejects(read({ txid: handOver(w, v, from, person()), vout: 0 }), /too many times/);
});
test('an explorer that answers with a different transaction is caught', async () => {
  const w = shopAndCustomer(), b = await give(w), [v] = await arrived(w), { seen, request } = await ask(w, v), other = P.bytesToHex(w.net.fund(w.shop.pubKeyHash).raw), liar = { rawTx: async () => other, spentBy: async () => 'ab'.repeat(32) };
  await assert.rejects(T.readVoucher({ crypto: C, net: liar, at: { txid: b.tx.txid, vout: 0 } }), /different transaction/); await assert.rejects(T.whatHappened({ crypto: C, net: liar, voucher: seen }), /different transaction/);
  await assert.rejects(T.approveRedemption({ crypto: C, net: liar, customer: w.customer, voucher: v, request }), /could not be found/); const unrelated = [...w.net.txs.keys()].at(-1); await assert.rejects(T.whatHappened({ crypto: C, net: { rawTx: (t) => w.net.rawTx(t), spentBy: async () => unrelated }, voucher: seen }), /does not spend this voucher/);
});
test('a voucher that belongs to someone else is not shown, even if the customer is notified of it', async () => {
  const w = shopAndCustomer(), other = person(), b = T.issueVoucher({ crypto: C, shop: w.shop, coin: await coinFor(w), customer: other.publicKey, cents: 2500 }), outputs = b.tx.outputs.map((o, i) => (i === 1 ? { ...o, lockingScript: P.buildP2PKH(w.customer.pubKeyHash) } : o)), un = { version: 1, lockTime: 0, inputs: [{ ...b.tx.inputs[0], unlockingScript: new Uint8Array() }], outputs };
  w.net.add({ spent: b.spent, tx: P.finalizeTx({ ...un, inputs: [{ ...un.inputs[0], unlockingScript: P.concatBytes(P.encodePush(P.signInput(C, w.shop.privateKeyBytes, un, 0, b.spent[0])), P.encodePush(w.shop.publicKey)) }] }, C.sha256) }); assert.equal((await w.net.utxos(w.customer.address)).length, 1); assert.deepEqual(await arrived(w), []);
});
test('a request the shop withdrew by using its coin elsewhere can no longer take the voucher', async () => {
  const w = shopAndCustomer(); await give(w); const [v] = await arrived(w), { request } = await ask(w, v); const signed = await approve(w, v, request); await give(w, 100);
  assert.equal((await send(w, signed)).verdict, 'refused'); assert.equal(await w.net.spentBy(v.at.txid, v.at.vout), null); const retry = await ask(w, v); assert.equal((await send(w, await approve(w, v, retry.request))).verdict, 'accepted');
});
test('a lost reply or an outage never makes a second voucher: the same bytes are sent again', async () => {
  const w = shopAndCustomer(), b = T.issueVoucher({ crypto: C, shop: w.shop, coin: await coinFor(w), customer: w.customer.publicKey, cents: 2500 }), hex = T.extendedHex(b); w.net.loseReplies = 2; assert.equal((await T.deliver(w.net, b.tx.txid, hex, fast)).verdict, 'accepted'); assert.equal((await arrived(w)).length, 1);
  w.net.offline = true; const r = await T.deliver(w.net, b.tx.txid, hex, { pollMs: 1, waitMs: 20 }); assert.deepEqual([r.verdict, r.status], ['undecided', 'UNREACHABLE']); w.net.offline = false; assert.equal((await T.deliver(w.net, b.tx.txid, hex, fast)).verdict, 'accepted'); assert.equal((await arrived(w)).length, 1); assert.deepEqual([...new Set(w.net.sends)], [b.tx.txid]);
  w.net.refuseKnown = true; assert.equal((await T.deliver(w.net, b.tx.txid, hex, fast)).verdict, 'accepted', 'refused only because it had already got through');
});
test('spam sent to the customer is skipped, and an outage is an error rather than "no vouchers"', async () => {
  const w = shopAndCustomer(); w.net.fund(w.customer.pubKeyHash, 1n); const fake = P.finalizeTx({ version: 1, lockTime: 0, inputs: [{ prevout: { txid: '11'.repeat(32), vout: 0 }, unlockingScript: Uint8Array.of(0x51), sequence: 0xffffffff }], outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(w.customer.publicKey, [P.utf8('not'), P.utf8('a voucher')]) }, { satoshis: 1n, lockingScript: P.buildP2PKH(w.customer.pubKeyHash) }] }, C.sha256); w.net.txs.set(fake.txid, fake);
  await give(w); const r = await T.findVouchers({ crypto: C, net: w.net, customer: w.customer, address: w.customer.address, known: new Set() }); assert.equal(r.found.length, 1); assert.equal(r.looked.length, 3); assert.deepEqual(await arrived(w, w.customer, new Set(r.looked)), []); w.net.offline = true; await assert.rejects(arrived(w), /network down/);
});
test('a shop without enough coins is told so before anything is signed', async () => {
  const w = shopAndCustomer(0); assert.equal(await coinFor(w), undefined); const c = w.net.fund(w.shop.pubKeyHash, 40n), coin = { txid: c.txid, vout: 0, satoshis: 40 }; assert.throws(() => T.issueVoucher({ crypto: C, shop: w.shop, coin, customer: w.customer.publicKey, cents: 1 }), /enough test coins/); assert.throws(() => T.issueVoucher({ crypto: C, shop: w.shop, coin: { ...coin, satoshis: 9000 }, customer: new Uint8Array(33), cents: 1 }), /not a valid customer code/);
  const id = (x) => x.repeat(64); assert.equal(T.pickCoin([{ txid: id('a'), vout: 0, satoshis: 5000, height: 0 }, { txid: id('b'), vout: 0, satoshis: 9000, height: 7 }, { txid: id('c'), vout: 1, satoshis: 800, height: 7 }, { txid: id('d'), vout: 0, satoshis: 299, height: 7 }], new Set([`${id('c')}:1`])).txid, id('b'));
});
