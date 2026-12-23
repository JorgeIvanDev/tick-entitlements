// Issue, transfer and redeem on BSV TESTNET through the durable ledger. Writes evidence JSON.
//   TICK_NETWORK=test TICK_KEY_FILE=... node dist/cli/ledger-lifecycle.js
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROLES } from '../chain/demo-flow.js';
import type { DemoKeys } from '../chain/demo-flow.js';
import { testnetLedgerChain } from '../chain/ledger-chain.js';
import { runLedgerLifecycle } from '../chain/ledger-run.js';
import { politeFetch } from '../chain/polite-fetch.js';
import { TestnetKey } from '../chain/sdk.js';
import { TestnetClient } from '../chain/testnet.js';
import { assertTestnet } from '../protocol/network.js';
import { readKeyFile } from './keys.js';

assertTestnet(process.env.TICK_NETWORK);
const minutes = (name: string, fallback: number): number => {
  const n = Number(process.env[name] ?? fallback);
  if (!(n > 0 && n <= 350)) throw new Error(`${name} must be 1..350 minutes`);
  return n * 60_000;
};
const wifs = readKeyFile(), log = (l: string): void => console.log(`${new Date().toISOString()} ${l}`);
const keys = Object.fromEntries(ROLES.map((r) => [r, TestnetKey.fromWif(wifs[r] ?? '')])) as DemoKeys;
const fetch = politeFetch(); // one queue for every explorer request
const client = new TestnetClient({ fetch });
let last = '';
const chain = testnetLedgerChain({ fetch, broadcaster: { broadcast: async (tx) => {
  const r = await client.broadcast(tx), line = `broadcast ${tx.id('hex')}: ${r.status} ${r.detail}`;
  if (line !== last) log(last = line);
  return r;
} } });
const evidence = await runLedgerLifecycle({ network: 'testnet', keys, client, chain, dbPath: join(mkdtempSync(join(tmpdir(), 'tick-ledger-')), 'ledger.db'), pollMs: 20_000, fundingTimeoutMs: minutes('TICK_FUNDING_MINUTES', 60), settleTimeoutMs: minutes('TICK_SETTLE_MINUTES', 60), totalTimeoutMs: minutes('TICK_TOTAL_MINUTES', 340), log });
mkdirSync('evidence', { recursive: true });
writeFileSync('evidence/ledger-run.json', JSON.stringify(evidence, null, 2));
log(`evidence written; all passed: ${evidence.allPassed}`);
process.exitCode = evidence.allPassed ? 0 : 1;
