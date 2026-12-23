// Runs the full testnet demonstration and writes an evidence file.
//   TICK_NETWORK=test node dist/cli/lifecycle.js
import { mkdirSync, writeFileSync } from 'node:fs';
import { bytesToHex } from '../protocol/bytes.js';
import { assertTestnet } from '../protocol/network.js';
import { DemoRun, ROLES } from '../chain/demo-flow.js';
import type { DemoKeys } from '../chain/demo-flow.js';
import { TestnetKey } from '../chain/sdk.js';
import { TestnetClient } from '../chain/testnet.js';
import { readKeyFile } from './keys.js';

function loadKeys(): DemoKeys {
  const wifs = readKeyFile();
  return Object.fromEntries(ROLES.map((r) => [r, TestnetKey.fromWif(wifs[r] ?? '')])) as DemoKeys;
}

export function evidenceJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v instanceof Uint8Array ? bytesToHex(v) : typeof v === 'bigint' ? v.toString() : v), 2);
}

async function main(): Promise<void> {
  assertTestnet(process.env.TICK_NETWORK);
  const keys = loadKeys();
  const run = new DemoRun(keys, new TestnetClient(), (l) => console.log(l));
  const startedAt = new Date().toISOString();
  console.log(`merchant ${keys.merchant.address}; balance ${await run.balance()} sat`);

  const prep = await run.prepare();
  if (prep.outcome === 'accepted') {
    if ((await run.issueA()).outcome === 'accepted' && (await run.transferAtoBob()).outcome === 'accepted') {
      await run.unauthorizedTransfer();
      await run.doubleSpend();
      run.presentation();
      if ((await run.redeemA()).outcome === 'accepted') await run.duplicateRedemption();
    }
    await new Promise((r) => setTimeout(r, 8_000));
    await run.verifyFromExplorer();
  }

  const evidence = {
    kind: 'tick-entitlements testnet run',
    network: 'test',
    startedAt,
    finishedAt: new Date().toISOString(),
    roles: Object.fromEntries(ROLES.map((r) => [r, { address: keys[r].address, publicKey: bytesToHex(keys[r].publicKey) }])),
    steps: run.records,
    vouchers: { A: run.voucherA && run.index.lookup(run.voucherA.id), B: run.voucherB && run.index.lookup(run.voucherB.id) },
    allPassed: run.records.length > 0 && run.records.every((r) => r.passed),
  };
  mkdirSync('evidence', { recursive: true });
  const path = `evidence/testnet-run-${startedAt.replace(/[:.]/g, '-')}.json`;
  writeFileSync(path, evidenceJson(evidence));
  console.log(`\nevidence written to ${path}; all passed: ${evidence.allPassed}`);
  process.exitCode = evidence.allPassed ? 0 : 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 2;
});
