// Live check of the demo's own sending path: page client -> relay (api/*) -> BSV TESTNET broadcaster.
// It sends one transaction that tries to spend a coin with the wrong key, as an attacker would. The
// coin is left over from ledger run 51257391800, whose keys no longer exist, so nobody can spend it.
// It also sends a voucher and a redemption that are built on a made-up coin.
import { createServer } from 'node:http'; import { TestnetClient } from '../dist/chain/testnet.js'; import { politeFetch } from '../dist/chain/polite-fetch.js'; import { TestnetKey, buildSplitTx, verifyScriptsLocally } from '../dist/chain/sdk.js'; import { refusedOutright, verdictOf } from '../dist/chain/tx-status.js';
import { sdkCrypto } from '../dist/chain/sdk-crypto.js'; import * as T from '../dist/phones/till.js'; import { C, FakeNet, P } from '../test/phones/net.mjs';
const VOUCHER = '1842d8bdcb4ee0fd552c77d876257a2570496d3bd6157adb01c7fecd8f005220', TRANSFER = 'd82b95965444801e28c7da4bfd6be97a755b0ec980e0aee93e8dcaa786700907', COIN = 'e94d3ae36fad84511d00ff087aa6dee3b7a3e51163908d020cbd30ec48b6c789';
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), name = /^\/api\/(woc|tx-status|broadcast)$/.exec(u.pathname)?.[1]; if (!name) { res.writeHead(404); return res.end(); }
  const parts = []; for await (const c of req) parts.push(c); const text = Buffer.concat(parts).toString();
  req.query = Object.fromEntries(u.searchParams); req.body = text ? JSON.parse(text) : undefined; res.status = (c) => { res.statusCode = c; return res; }; res.send = (b) => res.end(b); return (await import(`../api/${name}.js`)).default(req, res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r)); let failed = 0;
const check = async (name, fn) => { try { console.log(`PASS ${name}: ${await fn()}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } }, client = new TestnetClient({ relay: `http://127.0.0.1:${server.address().port}/api`, fetch: politeFetch() });
await check('the first Tick voucher is recognised as accepted', async () => { const { txStatus } = await client.broadcastStatus(VOUCHER); if (verdictOf(String(txStatus)) !== 'accepted') throw Error(String(txStatus)); return `${VOUCHER} ${txStatus}`; });
await check('the relay tells which transaction spent a voucher', async () => { const by = await client.spentBy(VOUCHER, 0); if (by !== TRANSFER) throw Error(String(by)); if ((await client.spentBy(COIN, 0)) !== null) throw Error('an unspent coin is reported as spent'); return `${VOUCHER}:0 was spent by ${by}`; });
// The shop's phone says "paid" when it sees the redemption, which must not have to wait for a block.
await check('a spend that is not in a block yet is reported too', async () => {
  const waiting = await (await politeFetch()('https://api.whatsonchain.com/v1/bsv/test/mempool/raw')).json(); let looked = 0;
  for (const id of waiting.slice(0, 12)) { const tx = await client.transaction(id).catch(() => null); if (!tx || (await client.txInfo(id)).blockHeight) continue; looked++; const { sourceTXID, sourceOutputIndex } = tx.inputs[0], by = await client.spentBy(sourceTXID, sourceOutputIndex); if (by === id) return `${sourceTXID}:${sourceOutputIndex} was spent by ${id}, still unconfirmed`; console.log(`INFO ${sourceTXID}:${sourceOutputIndex} is spent by unconfirmed ${id}, but the explorer says ${by}`); }
  if (!looked) return `not checked: no usable unconfirmed transaction right now (${waiting.length} listed)`; throw Error(`${looked} unconfirmed spends were not reported`);
});
await check('a transaction signed with the wrong key is refused', async () => {
  const thief = TestnetKey.generate(), tx = await buildSplitTx({ payer: thief, source: { sourceTransaction: await client.transaction(COIN), vout: 0 }, recipients: [thief], satoshisEach: 1_000 }); if (verifyScriptsLocally(tx)) throw Error('the attack should fail the local script check');
  const first = await client.broadcast(tx); console.log('INFO first reply:', JSON.stringify(first)); let s = { txStatus: first.status };
  for (let i = 0; first.ok && i < 20 && verdictOf(String(s.txStatus)) === 'undecided'; i++) { await new Promise((r) => setTimeout(r, 3000)); s = await client.broadcastStatus(tx.id('hex')); }
  console.log('INFO last status:', JSON.stringify({ ...s, rawTx: undefined }).slice(0, 600)); if (first.ok ? verdictOf(String(s.txStatus)) !== 'refused' : !refusedOutright(first.status)) throw Error(`not refused: ${s.txStatus}`); return `${tx.id('hex')} ${s.txStatus}`;
});
// The broadcaster runs the network's own script checker before it sends anything on. A voucher and its
// redemption are built on a coin that does not exist: they are judged in full, but can never be mined.
await check('the network\'s own checker accepts what the two phones sign, and refuses it with a wrong signature', async () => {
  const net = new FakeNet(), shop = TestnetKey.generate(), customer = TestnetKey.generate(), crypto = sdkCrypto; net.fund(shop.pubKeyHash);
  const issue = T.issueVoucher({ crypto, shop, coin: T.pickCoin(await net.utxos(shop.address), new Set()), customer: customer.publicKey, cents: 2500 }); net.add(issue);
  const [v] = (await T.findVouchers({ crypto, net, customer, address: customer.address, known: new Set() })).found, request = T.requestRedemption({ crypto, shop, voucher: v, coin: T.pickCoin(await net.utxos(shop.address), new Set()) }), paid = await T.approveRedemption({ crypto, net, customer, voucher: v, request });
  const bad = { spent: paid.spent, tx: P.finalizeTx({ ...paid.tx, inputs: [{ ...paid.tx.inputs[0], unlockingScript: P.encodePush(P.signInput(C, TestnetKey.generate().privateKeyBytes, paid.tx, 0, paid.spent[0])) }, paid.tx.inputs[1]] }, C.sha256) }, replies = [];
  for (const [what, b] of [['issue', issue], ['redemption', paid], ['redemption with a wrong signature', bad]]) { const r = await client.broadcastEf(T.extendedHex(b)); replies.push(r); console.log(`INFO ${what}: ${JSON.stringify(r).slice(0, 260)}`); }
  if (!replies[0].ok || !replies[1].ok || replies[2].ok || !/script/i.test(replies[2].detail)) throw Error('unexpected answers'); return `issue ${issue.tx.raw.length} bytes, redemption ${paid.tx.raw.length} bytes`;
});
server.close(); process.exit(failed ? 1 : 0);
