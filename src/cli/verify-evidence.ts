// Checks recorded testnet runs against the public chain, trusting neither the record nor the run that
// made it. Needs no keys and no coins, so anyone can repeat it.
//   TICK_NETWORK=test node dist/cli/verify-evidence.js docs/evidence/ledger-testnet-run-*.json
// For every recorded transaction: the id is recomputed from its bytes, every input's script is run by
// two independent checkers, and its block is proven down to the header's proof of work. Then the headers
// are followed from the first of those blocks to the last, so they are known to be on one chain.
import { readFileSync } from 'node:fs';
import { testnetLedgerChain } from '../chain/ledger-chain.js';
import { politeFetch } from '../chain/polite-fetch.js';
import { sdkScriptVerifier } from '../chain/sdk.js';
import { TestnetClient } from '../chain/testnet.js';
import { nodeCrypto } from '../crypto/node.js';
import { POW_LIMITS, parseHeader, verifyInclusion } from '../ledger/proof.js';
import { assertTestnet } from '../protocol/network.js';
import { templateScriptVerifier } from '../protocol/scriptcheck.js';
import { parseTxHex } from '../protocol/tx.js';
import type { TxView } from '../protocol/tx.js';

interface Recorded { readonly startedAt: string; readonly transactions: readonly { readonly what: string; readonly txid: string; readonly blockHash?: string; readonly movedTo?: { readonly blockHash: string } }[] }

assertTestnet(process.env.TICK_NETWORK);
const files = process.argv.slice(2);
if (files.length === 0) throw new Error('name at least one file from docs/evidence');
const fetch = politeFetch(), client = new TestnetClient({ fetch }), chain = testnetLedgerChain({ fetch, broadcaster: client });
const known = new Map<string, TxView>(), core = templateScriptVerifier(nodeCrypto), sdk = sdkScriptVerifier();
const get = async (txid: string): Promise<TxView> => {
  const tx = known.get(txid) ?? parseTxHex(await client.rawTx(txid), nodeCrypto.sha256);
  if (tx.txid !== txid) throw new Error(`the explorer returned ${tx.txid} instead`);
  known.set(txid, tx);
  return tx;
};
let failed = 0;
const check = async (name: string, run: () => Promise<string>): Promise<void> => {
  try { console.log(`PASS ${name}: ${await run()}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); }
};
for (const file of files) {
  const run = JSON.parse(readFileSync(file, 'utf8')) as Recorded, heights: number[] = [];
  console.log(`${file}, run of ${run.startedAt}`);
  for (const t of run.transactions) await check(t.what, async () => {
    const tx = await get(t.txid);
    for (const [i, input] of tx.inputs.entries()) {
      const spent = (await get(input.prevout.txid)).outputs[input.prevout.vout];
      if (!spent || !core(tx, i, spent) || !sdk(tx, i, spent)) throw new Error(`input ${i} is not authorized`);
    }
    const proof = (await chain.evidence(tx.raw))?.proof;
    if (!proof) throw new Error(`${t.txid} is not in a block`);
    const now = await verifyInclusion({ network: 'testnet', rawTx: tx.raw, proof, headers: chain.headers, minConfirmations: 1 });
    heights.push(now.height);
    const last = t.movedTo?.blockHash ?? t.blockHash;
    return `${t.txid}, ${tx.inputs.length} input(s) authorized, block ${now.height} ${now.blockHash}, ${now.confirmations} confirmations${last && last !== now.blockHash ? `; recorded in ${last}, which a reorganization has replaced since` : ''}`;
  });
  await check('those blocks are on one chain', async () => {
    const [from, to] = [Math.min(...heights), Math.max(...heights)];
    if (!Number.isFinite(from) || to - from > 200) throw new Error('no usable range of blocks');
    let prev = '';
    for (let h = from; h <= to; h++) {
      const raw = await chain.headers.headerAt(h);
      if (!raw) throw new Error(`no header at height ${h}`);
      const header = parseHeader(raw, POW_LIMITS.testnet);
      if (prev && header.prev !== prev) throw new Error(`block ${h} does not follow the one before it`);
      prev = header.hash;
    }
    return `${from} to ${to}, each header names the one before it`;
  });
}
console.log(failed ? `${failed} check(s) failed` : 'every recorded transaction verified');
process.exitCode = failed ? 1 : 0;
