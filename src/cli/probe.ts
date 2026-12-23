// Checks the live BSV testnet services the ledger depends on. Needs no coins and no stored keys; the
// only things it sends are two made-up transactions that no node can accept.
//   TICK_NETWORK=test node dist/cli/probe.js
import { Transaction } from '@bsv/sdk';
import { testnetLedgerChain } from '../chain/ledger-chain.js';
import { politeFetch } from '../chain/polite-fetch.js';
import { TestnetKey, buildReleaseTx, buildSplitTx } from '../chain/sdk.js';
import { TestnetClient } from '../chain/testnet.js';
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import { TESTNET_ENDPOINTS, assertTestnet, assertTestnetEndpoint, encodeTestnetAddress } from '../protocol/network.js';
import { buildP2PKH, parseP2PKH } from '../protocol/script.js';
import { finalizeTx, parseTx } from '../protocol/tx.js';
import { verifyInclusion } from '../ledger/proof.js';

assertTestnet(process.env.TICK_NETWORK);
const fetch = politeFetch();
const client = new TestnetClient({ fetch });
const chain = testnetLedgerChain({ fetch, broadcaster: { broadcast: () => { throw new Error('the connector is read-only here'); } } });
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
let txid = '', height = tip - 6, block: string[] = [];
for (; height > tip - 30 && !txid; height--) {
  block = ((await json(`block/height/${height}`)).body as { tx?: string[] }).tx ?? [];
  if (block.length > 1) { txid = block[1]!; break; }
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
// A ledger run finds its faucet payment by listing an address's coins, so check that on a coin known to exist.
await check('an unspent coin is listed at its address', async () => {
  for (const id of block.slice(1, 9)) {
    for (const [vout, out] of parseTx(hexToBytes(await client.rawTx(id)), nodeCrypto.sha256).outputs.entries()) {
      const owner = parseP2PKH(out.lockingScript);
      if (!owner || (await json(`tx/${id}/${vout}/spent`)).status !== 404) continue;
      const address = encodeTestnetAddress(owner, nodeCrypto.sha256), coins = await client.utxos(address);
      if (coins.some((c) => c.txid === id && c.vout === vout && c.satoshis === Number(out.satoshis))) return `${id}:${vout} at ${address}, one of ${coins.length}`;
      // Two misses are fine: a list cut off at 1,000 or more entries, and a coin that is being spent right now.
      const all = ((await json(`address/${address}/unspent/all`)).body as { result?: { tx_hash: string; tx_pos: number; isSpentInMempoolTx?: boolean }[] | null }).result ?? [];
      if (all.length < 1000 && !all.some((c) => c.tx_hash === id && c.tx_pos === vout && c.isSpentInMempoolTx)) throw new Error(`${id}:${vout} is unspent but missing from ${address}, which lists ${all.length}`);
    }
  }
  throw new Error('no unspent coin in the sampled block; run the probe again');
});
console.log('unknown tx:', JSON.stringify(await json(`tx/hash/${'ab'.repeat(32)}`)), '| broadcaster status:', JSON.stringify(await client.broadcastStatus(txid)).slice(0, 300));
// Does the broadcaster read our transaction format? This one spends an output that does not exist, so
// it can never be mined and moves nothing. A useful answer complains about the input, not the format.
const nobody = TestnetKey.generate();
const madeUp = finalizeTx({ version: 1, lockTime: 0, inputs: [{ prevout: { txid: bytesToHex(nodeCrypto.randomBytes(32)), vout: 0 }, unlockingScript: Uint8Array.of(0x51), sequence: 0xffffffff }], outputs: [{ satoshis: 9_000n, lockingScript: buildP2PKH(nobody.pubKeyHash) }] }, nodeCrypto.sha256);
const spend = await buildSplitTx({ payer: nobody, source: { sourceTransaction: Transaction.fromHex(bytesToHex(madeUp.raw)), vout: 0 }, recipients: [nobody], satoshisEach: 1_000 });
await check('an output the explorer has never seen is neither a conflict nor an outage', async () => {
  const { status } = await json(`tx/${madeUp.txid}/0/spent`);
  if (await chain.evidence(hexToBytes(spend.toHex()))) throw new Error('unexpected evidence');
  return `HTTP ${status}; the ledger would send its transaction again`;
});
const reply = await client.broadcast(spend);
console.log('INFO broadcaster reply to an unfundable transaction:', JSON.stringify(reply));
await new Promise((r) => setTimeout(r, 15_000));
console.log('INFO its status 15 seconds later:', JSON.stringify(await client.broadcastStatus(spend.id('hex'))).slice(0, 500));
// The same made-up coin, spent without a fee. If only this one is refused, the fee is the reason, and
// that is how a transaction gets stuck in a ledger run.
const free = await buildReleaseTx({ owner: nobody, input: { sourceTransaction: Transaction.fromHex(bytesToHex(madeUp.raw)), vout: 0 }, feeRate: 0 });
console.log('INFO broadcaster reply without a fee:', JSON.stringify(await client.broadcast(free)));
await new Promise((r) => setTimeout(r, 15_000));
console.log('INFO its status 15 seconds later:', JSON.stringify(await client.broadcastStatus(free.id('hex'))).slice(0, 500));
for (const path of ['policy', 'v1/policy']) {
  const r = await fetch(assertTestnetEndpoint(`${TESTNET_ENDPOINTS.broadcaster}/${path}`)).then(async (x) => `HTTP ${x.status} ${(await x.text()).slice(0, 300)}`, (e: Error) => e.message);
  console.log(`INFO broadcaster ${path}:`, r);
}
process.exitCode = failed ? 1 : 0;
