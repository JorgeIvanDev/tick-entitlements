// Generates the demo's testnet keys into .secrets/testnet-keys.json (mode 600,
// git-ignored). Uses only node:crypto + the core encoders, so it works offline.
// Prints only public data. Never prints a WIF.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { nodeCrypto } from '../crypto/node.js';
import { SECP256K1_N, bytesToBigInt } from '../protocol/crypto.js';
import { assertTestnet, decodeTestnetWif, encodeTestnetAddress, encodeTestnetWif } from '../protocol/network.js';

export const ROLE_NAMES = ['merchant', 'sponsor', 'alice', 'bob', 'eve'] as const;
export const KEY_FILE = process.env.TICK_KEY_FILE ?? '.secrets/testnet-keys.json';
const MIN_FUNDING_HINT = 12_000;

function freshPrivateKey(): Uint8Array {
  for (;;) {
    const k = nodeCrypto.randomBytes(32);
    const d = bytesToBigInt(k);
    if (d > 0n && d < SECP256K1_N) return k;
  }
}

export function readKeyFile(path = KEY_FILE): Record<string, string> {
  const j = JSON.parse(readFileSync(path, 'utf8')) as { network: string; keys: Record<string, string> };
  assertTestnet(j.network);
  return j.keys;
}

export function addressOfWif(wif: string): string {
  const priv = decodeTestnetWif(wif, nodeCrypto.sha256);
  return encodeTestnetAddress(nodeCrypto.hash160(nodeCrypto.publicKeyFromPrivate(priv)), nodeCrypto.sha256);
}

function main(): void {
  assertTestnet(process.env.TICK_NETWORK ?? 'test');
  if (!existsSync(KEY_FILE)) {
    mkdirSync(dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    const keys = Object.fromEntries(ROLE_NAMES.map((r) => [r, encodeTestnetWif(freshPrivateKey(), nodeCrypto.sha256)]));
    writeFileSync(KEY_FILE, JSON.stringify({ network: 'test', createdAt: new Date().toISOString(), keys }, null, 2), { mode: 0o600, flag: 'wx' });
    chmodSync(KEY_FILE, 0o600);
    console.log(`created ${KEY_FILE} (mode 600, git-ignored)`);
  }
  const keys = readKeyFile();
  for (const r of ROLE_NAMES) console.log(`${r.padEnd(8)} ${addressOfWif(keys[r] ?? '')}`);
  console.log(`\nFund the merchant address with at least ${MIN_FUNDING_HINT} testnet satoshis in ONE payment (e.g. https://bsvfaucet.com/).`);
}

if (process.argv[1]?.endsWith('keys.js')) main();
