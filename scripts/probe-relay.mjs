// Live check of the demo's own sending path: page client -> relay (api/*) -> BSV TESTNET broadcaster.
// It sends one transaction that tries to spend a coin with the wrong key, as an attacker would. The
// coin is left over from ledger run 51257391800, whose keys no longer exist, so nobody can spend it.
import { createServer } from 'node:http'; import { TestnetClient } from '../dist/chain/testnet.js'; import { politeFetch } from '../dist/chain/polite-fetch.js'; import { TestnetKey, buildSplitTx, verifyScriptsLocally } from '../dist/chain/sdk.js'; import { refusedOutright, verdictOf } from '../dist/chain/tx-status.js';
const VOUCHER = '1842d8bdcb4ee0fd552c77d876257a2570496d3bd6157adb01c7fecd8f005220', COIN = 'e94d3ae36fad84511d00ff087aa6dee3b7a3e51163908d020cbd30ec48b6c789';
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), name = /^\/api\/(woc|tx-status|broadcast)$/.exec(u.pathname)?.[1]; if (!name) { res.writeHead(404); return res.end(); }
  const parts = []; for await (const c of req) parts.push(c); const text = Buffer.concat(parts).toString();
  req.query = Object.fromEntries(u.searchParams); req.body = text ? JSON.parse(text) : undefined; res.status = (c) => { res.statusCode = c; return res; }; res.send = (b) => res.end(b); return (await import(`../api/${name}.js`)).default(req, res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r)); let failed = 0;
const check = async (name, fn) => { try { console.log(`PASS ${name}: ${await fn()}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } }, client = new TestnetClient({ relay: `http://127.0.0.1:${server.address().port}/api`, fetch: politeFetch() });
await check('the first Tick voucher is recognised as accepted', async () => { const { txStatus } = await client.broadcastStatus(VOUCHER); if (verdictOf(String(txStatus)) !== 'accepted') throw Error(String(txStatus)); return `${VOUCHER} ${txStatus}`; });
await check('a transaction signed with the wrong key is refused', async () => {
  const thief = TestnetKey.generate(), tx = await buildSplitTx({ payer: thief, source: { sourceTransaction: await client.transaction(COIN), vout: 0 }, recipients: [thief], satoshisEach: 1_000 }); if (verifyScriptsLocally(tx)) throw Error('the attack should fail the local script check');
  const first = await client.broadcast(tx); console.log('INFO first reply:', JSON.stringify(first)); let s = { txStatus: first.status };
  for (let i = 0; first.ok && i < 20 && verdictOf(String(s.txStatus)) === 'undecided'; i++) { await new Promise((r) => setTimeout(r, 3000)); s = await client.broadcastStatus(tx.id('hex')); }
  console.log('INFO last status:', JSON.stringify({ ...s, rawTx: undefined }).slice(0, 600)); if (first.ok ? verdictOf(String(s.txStatus)) !== 'refused' : !refusedOutright(first.status)) throw Error(`not refused: ${s.txStatus}`); return `${tx.id('hex')} ${s.txStatus}`;
});
server.close(); process.exit(failed ? 1 : 0);
