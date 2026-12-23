// Replays the recorded testnet voucher through a fresh ledger driven by the standing worker, against
// the live services. Needs no coins or keys: those signed transactions are public and already mined,
// so the only thing sent is the same bytes again.
//   TICK_NETWORK=test node dist/cli/ledger-replay.js
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testnetLedgerChain } from '../chain/ledger-chain.js';
import { politeFetch } from '../chain/polite-fetch.js';
import { TestnetClient } from '../chain/testnet.js';
import { runWorker } from '../ledger/worker.js';
import type { WorkerEvent } from '../ledger/worker.js';
import { Store } from '../ledger/store.js';
import type { Operation } from '../ledger/store.js';
import { hexToBytes } from '../protocol/bytes.js';
import { assertTestnet } from '../protocol/network.js';

interface Recorded {
  readonly voucher: { readonly id: string; readonly merchant: string; readonly cents: number; readonly terms_hash: string };
  readonly roles: Readonly<Record<'merchant' | 'alice' | 'bob', { readonly publicKey: string }>>;
  readonly transactions: readonly { readonly what: string; readonly txid: string; readonly blockHash?: string }[];
}
assertTestnet(process.env.TICK_NETWORK);
const recorded = JSON.parse(readFileSync('docs/evidence/ledger-testnet-run-51257391800.json', 'utf8')) as Recorded;
const { voucher: v, roles, transactions } = recorded;
if (transactions.length !== 4) throw new Error('unexpected record');
const fetch = politeFetch(), client = new TestnetClient({ fetch }), chain = testnetLedgerChain({ fetch, broadcaster: client });
const log = (l: string): void => console.log(`${new Date().toISOString()} ${l}`);
const [split, ...steps] = await Promise.all(transactions.map(async (t) => ({ ...t, raw: hexToBytes(await client.rawTx(t.txid)) })));

const store = new Store(join(mkdtempSync(join(tmpdir(), 'tick-replay-')), 'ledger.db'), { network: 'testnet', voucherId: () => v.id });
store.addMerchantKey(v.merchant, roles.merchant.publicKey);
store.bindPaymentAccount('testpay', 'replay', v.merchant);
const paymentIdentity = store.recordPayment({ provider: 'testpay', account: 'replay', paymentId: 'replay', cents: v.cents, currency: 'USD' }).identity;

const deadline = Date.now() + 10 * 60_000, stop = new AbortController(), audits: Extract<WorkerEvent, { kind: 'audit' }>['result'][] = [];
const worker = runWorker({ store, chain, worker: 'replay', signal: stop.signal, idleMs: 200, retryMs: 5_000, auditMs: 5_000, auditRetryMs: 2_000, auditDepth: Number.MAX_SAFE_INTEGER, onEvent: (e) => {
  if (e.kind === 'audit') audits.push(e.result);
  log(`worker ${e.kind}: ${JSON.stringify(e.result)}`);
} });
/** Waits for the worker to bring something about. Nothing here settles or audits by itself. */
const until = async (what: string, ok: () => boolean): Promise<void> => {
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await Promise.race([worker, new Promise((r) => setTimeout(r, 200))]);
    if (stop.signal.aborted) throw new Error('the worker stopped');
  }
  log(`PASS ${what}`);
};
const blockOf = (id: string): string => (JSON.parse(store.operation(id)!.evidence ?? '{}') as { blockHash?: string }).blockHash ?? '';
const settle = async (step: (typeof steps)[number], operation: Operation): Promise<string> => {
  await store.submit(operation.id, step.raw, [split!.raw], chain);
  await until(`${step.what}: settled in the recorded block`, () => store.operation(operation.id)!.state === 'confirmed' && blockOf(operation.id) === step.blockHash);
  return operation.id;
};
const at = (): { voucherId: string; outpoint: string } => ({ voucherId: v.id, outpoint: store.voucher(v.id)!.outpoint });
let failed = false;
try {
  const [issue, transfer, redeem] = steps, { alice, bob } = roles;
  await settle(issue!, store.reserveIssue(v.merchant, 'issue', { owner: alice.publicKey, cents: v.cents, termsHash: v.terms_hash, paymentIdentity }).operation);
  const moved = await settle(transfer!, store.reserveTransfer(alice.publicKey, 'transfer', { ...at(), newOwner: bob.publicKey }).operation);
  await settle(redeem!, store.reserveRedeem(bob.publicKey, v.merchant, 'redeem', at()).operation);
  if (store.voucher(v.id)!.status !== 'redeemed' || store.outstanding(v.merchant) !== 0n) throw new Error('the ledger does not show the voucher as redeemed');
  let seen = audits.length + 1; // skip one that may have started before the last settlement
  await until('an audit finds every block proof valid', () => audits.slice(seen).some((a) => !a.error && a.unproven.length === 0));
  // Stand in for a reorganization: in this throwaway database only, claim that the transfer was mined one block earlier.
  store.db.prepare("UPDATE operations SET evidence=json_set(evidence,'$.height',json_extract(evidence,'$.height')-1) WHERE id=?").run(moved);
  const events = (): string[] => store.events(moved).map((e) => e.event);
  await until('a wrong block is noticed and the real one is found again', () => events().includes('proof-invalidated') && events().includes('proof-renewed') && blockOf(moved) === transfer!.blockHash && store.voucher(v.id)!.frozen === 0);
  seen = audits.length + 1;
  await until('the next audit is clean', () => audits.slice(seen).some((a) => !a.error && a.unproven.length === 0));
} catch (e) {
  failed = true;
  log(`FAIL ${(e as Error).message}`);
}
stop.abort();
await worker.catch((e: unknown) => { failed = true; log(`FAIL worker: ${(e as Error).message}`); });
store.close();
log(failed ? 'replay failed' : 'replay passed');
process.exitCode = failed ? 1 : 0;
