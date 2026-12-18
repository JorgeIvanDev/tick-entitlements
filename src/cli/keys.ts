// Generates the demo's testnet keys into .secrets/testnet-keys.json (mode 600,
// git-ignored). Prints only public data. Never prints a WIF.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertTestnet } from '../protocol/network.js';
import { MIN_FUNDING, ROLES } from '../chain/demo-flow.js';
import type { DemoKeys } from '../chain/demo-flow.js';
import { TestnetKey } from '../chain/sdk.js';

export const KEY_FILE = process.env.TICK_KEY_FILE ?? '.secrets/testnet-keys.json';

export function loadKeys(path = KEY_FILE): DemoKeys {
  const j = JSON.parse(readFileSync(path, 'utf8')) as { network: string; keys: Record<string, string> };
  assertTestnet(j.network);
  return Object.fromEntries(ROLES.map((r) => [r, TestnetKey.fromWif(j.keys[r] ?? '')])) as DemoKeys;
}

function main(): void {
  assertTestnet(process.env.TICK_NETWORK ?? 'test');
  if (!existsSync(KEY_FILE)) {
    mkdirSync(dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    const keys = Object.fromEntries(ROLES.map((r) => [r, TestnetKey.generate().toWif()]));
    writeFileSync(KEY_FILE, JSON.stringify({ network: 'test', createdAt: new Date().toISOString(), keys }, null, 2), { mode: 0o600, flag: 'wx' });
    chmodSync(KEY_FILE, 0o600);
    console.log(`created ${KEY_FILE} (mode 600, git-ignored)`);
  }
  const keys = loadKeys();
  for (const r of ROLES) console.log(`${r.padEnd(8)} ${keys[r].address}`);
  console.log(`\nFund the merchant address with at least ${MIN_FUNDING} testnet satoshis in ONE output, e.g. from https://bsvfaucet.com/`);
}

if (process.argv[1]?.endsWith('keys.js')) main();
