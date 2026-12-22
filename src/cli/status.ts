// Prints the five testnet addresses and the merchant balance. Never prints keys.
//   TICK_NETWORK=test node dist/cli/status.js
import { assertTestnet } from '../protocol/network.js';
import { DemoRun, ROLES, MIN_FUNDING } from '../chain/demo-flow.js';
import type { DemoKeys } from '../chain/demo-flow.js';
import { TestnetKey } from '../chain/sdk.js';
import { TestnetClient } from '../chain/testnet.js';
import { readKeyFile } from './keys.js';

async function main(): Promise<void> {
  assertTestnet(process.env.TICK_NETWORK);
  const wifs = readKeyFile();
  const keys = Object.fromEntries(ROLES.map((r) => [r, TestnetKey.fromWif(wifs[r] ?? '')])) as DemoKeys;
  for (const r of ROLES) console.log(`${r.padEnd(9)} ${keys[r].address}`);
  const balance = await new DemoRun(keys, new TestnetClient(), () => undefined).balance();
  console.log(`merchant balance: ${balance} sat (needs at least ${MIN_FUNDING})`);
  process.exitCode = balance >= MIN_FUNDING ? 0 : 3;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 2;
});
