// Read-only check of the live BSV testnet services the ledger depends on. No keys, no transactions.
//   TICK_NETWORK=test node dist/cli/probe.js
import { testnetLedgerChain } from '../chain/ledger-chain.js';
import { politeFetch } from '../chain/polite-fetch.js';
import { TestnetClient } from '../chain/testnet.js';
import { hexToBytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import { TESTNET_ENDPOINTS, assertTestnet, assertTestnetEndpoint } from '../protocol/network.js';
import { parseTx } from '../protocol/tx.js';
import { verifyInclusion } from '../ledger/proof.js';

assertTestnet(process.env.TICK_NETWORK);
const fetch = politeFetch();
const client = new TestnetClient({ fetch });
const chain = testnetLedgerChain({ fetch, broadcaster: { broadcast: () => { throw new Error('the probe never broadcasts'); } } });
const json = async (path: string): Promise<{ status: number; body: unknown }> => {
  const r = await fetch(assertTestnetEndpoint(`${TESTNET_ENDPOINTS.whatsOnChainApi}/${path}`));
  const t = await r.text();
  try { return { status: r.status, body: JSON.parse(t) as unknown }; } catch { return { status: r.status, body: t.slice(0, 200) }; }
};
let failed = 0;
const check = async (name: string, fn: () => Promise<string>): Promise<void> => {
  try { console.log(`PASS ${name}: ${await fn()}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); }
};
const tip = await chain.headers.tipHeight();
console.log(`testnet tip ${tip}`);
let txid = '', height = tip - 6;
for (; height > tip - 30 && !txid; height--) {
  const list = ((await json(`block/height/${height}`)).body as { tx?: string[] }).tx ?? [];
  if (list.length > 1) { txid = list[1]!; break; }
}
const raw = hexToBytes(await client.rawTx(txid)), tx = parseTx(raw, nodeCrypto.sha256), prev = tx.inputs[0]!.prevout;
await check('connector evidence for a real mined transaction verifies', async () => {
  const e = await chain.evidence(raw);
  const s = await verifyInclusion({ network: 'testnet', rawTx: raw, proof: e?.proof, headers: chain.headers, minConfirmations: 2 });
  if (s.txid !== txid || s.height !== height) throw new Error('unexpected result');
  return `${txid} in block ${s.height} ${s.blockHash}, ${s.confirmations} confirmations`;
});
console.log('spent endpoint:', JSON.stringify(await json(`tx/${prev.txid}/${prev.vout}/spent`)));
await check('a transaction whose input was spent by another is reported as a conflict that verifies', async () => {
  const altered = raw.slice();
  altered[altered.length - 1] = altered[altered.length - 1]! ^ 1; // new locktime: same inputs, different txid
  const c = (await chain.evidence(altered))?.conflict;
  if (!c) throw new Error('no conflict found');
  const s = await verifyInclusion({ network: 'testnet', rawTx: c.rawTx, proof: c.proof, headers: chain.headers, minConfirmations: 2 });
  if (s.txid !== txid) throw new Error('wrong spender');
  return `${prev.txid}:${prev.vout} was spent by ${s.txid}`;
});
console.log('unknown tx:', JSON.stringify(await json(`tx/hash/${'ab'.repeat(32)}`)), '| broadcaster status:', JSON.stringify(await client.broadcastStatus(txid)).slice(0, 300));
process.exitCode = failed ? 1 : 0;
