// The complete lifecycle through the DURABLE ledger and its signed HTTP API: issue, transfer and
// redeem, each settled only by a verified block proof, plus attacks that must fail, plus two
// transactions that pay no fee, get stuck, and are released. The same code runs on BSV testnet
// (src/cli/ledger-lifecycle.ts) and, in CI, on the simulated chain.
// The payment event is a TEST event signed with a throwaway secret: no money moves.
import type { AddressInfo } from 'node:net';
import type { Transaction } from '@bsv/sdk';
import { nodeCrypto } from '../crypto/node.js';
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { VoucherIndex } from '../protocol/voucher-index.js';
import { termsDigestOf } from '../protocol/voucher.js';
import { signIntent, signPaymentEvent } from '../ledger/auth.js';
import { verifyInclusion } from '../ledger/proof.js';
import type { LedgerNetwork } from '../ledger/proof.js';
import { createService } from '../ledger/service.js';
import { Store } from '../ledger/store.js';
import type { VoucherRow } from '../ledger/store.js';
import { auditOnce, workOnce } from '../ledger/worker.js';
import type { ChainPort } from '../ledger/worker.js';
import { DEMO_TERMS } from './demo-flow.js';
import type { DemoKeys, Role } from './demo-flow.js';
import { buildIssueTx, buildRedeemTx, buildReleaseTx, buildSplitTx, buildTransferTx, sdkScriptVerifier, txView } from './sdk.js';
import type { SourceUtxo, TestnetKey } from './sdk.js';
import type { TestnetClient } from './testnet.js';

export const LEDGER_MIN_FUNDING = 10_000;
const CENTS = 2500;
const MERCHANT = 'cafe-tick';
const AUDIENCE = 'tick-ledger-run';
/** This run has one worker. Its lease must outlast every explorer retry (politeFetch), or a finished check is thrown away. */
const LEASE_MS = 15 * 60_000;

export interface LedgerStep { readonly step: string; readonly expected: 'accept' | 'refuse'; readonly passed: boolean; readonly note: string; readonly txid?: string }
export interface LedgerTx { readonly what: string; readonly txid: string; readonly blockHash?: string; readonly height?: number; /** Set when a reorganization replaced the block: where the ledger found the transaction again. */ readonly movedTo?: { readonly blockHash: string; readonly height: number } }
export interface LedgerEvidence {
  readonly kind: string; readonly network: LedgerNetwork; readonly startedAt: string; readonly finishedAt: string; readonly allPassed: boolean;
  readonly steps: readonly LedgerStep[]; readonly transactions: readonly LedgerTx[]; readonly voucher: VoucherRow | null; readonly roles: Record<string, { address: string; publicKey: string }>;
}
export interface LedgerRunOptions {
  readonly network: LedgerNetwork; readonly keys: DemoKeys; readonly client: Pick<TestnetClient, 'utxos' | 'transaction' | 'broadcast' | 'broadcastStatus'>; readonly chain: ChainPort; readonly dbPath: string;
  readonly pollMs: number; readonly fundingTimeoutMs: number; readonly settleTimeoutMs: number;
  /** Hard limit for the whole run, so that evidence is always written before a CI job is killed. */
  readonly totalTimeoutMs?: number;
  readonly minConfirmations?: number; readonly log?: (line: string) => void;
}
class Stop extends Error {}
type Json = Record<string, never> & { operation: { id: string; voucherId: string; state: string } };

export async function runLedgerLifecycle(o: LedgerRunOptions): Promise<LedgerEvidence> {
  const { keys, client, chain, log = () => {}, minConfirmations = 1 } = o;
  const startedAt = new Date().toISOString(), steps: LedgerStep[] = [], transactions: LedgerTx[] = [];
  const secret = bytesToHex(nodeCrypto.randomBytes(32)), pub = (r: Role): string => bytesToHex(keys[r].publicKey), raw = (tx: Transaction): Bytes => txView(tx).raw;
  const deadline = Date.now() + (o.totalTimeoutMs ?? Number.MAX_SAFE_INTEGER / 2);
  const sleep = (): Promise<void> => new Promise((r) => setTimeout(r, o.pollMs));
  const record = (step: string, expected: LedgerStep['expected'], passed: boolean, note: string, txid?: string): void => {
    steps.push({ step, expected, passed, note, ...(txid ? { txid } : {}) });
    log(`${passed ? 'PASS' : 'FAIL'} ${step}: ${note}${txid ? ` [${txid}]` : ''}`);
  };
  const must = (step: string, ok: boolean, note: string, txid?: string): void => { record(step, 'accept', ok, note, txid); if (!ok) throw new Stop(step); };

  /** Repeat a read that a busy explorer may refuse for a while. */
  const patient = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let n = 1; ; n++) {
      try { return await fn(); } catch (e) { if (n >= 15 || Date.now() > deadline) throw e; log(`retrying: ${(e as Error).message}`); await sleep(); }
    }
  };

  // No minimum fee here, so that two transactions can get stuck on purpose. By default the ledger refuses them.
  const open = (): Store => new Store(o.dbPath, { network: o.network, minFeePerKb: 0 });
  let store = open(), base = '', stop = async (): Promise<void> => {};
  const serve = async (): Promise<void> => {
    const s = createService({ store, chain, minConfirmations, audience: AUDIENCE, paymentSecrets: new Map([['testpay/acct_cafe', secret]]) });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    stop = () => new Promise((r) => { s.close(() => r()); s.closeAllConnections(); });
  };
  const post = async (path: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Json & { error?: string } }> => {
    const r = await fetch(base + path, { method: 'POST', body, headers });
    return { status: r.status, body: (await r.json()) as Json };
  };
  let seq = 0;
  const intent = (action: string, payload: Record<string, unknown>, signers: readonly TestnetKey[]): Promise<{ status: number; body: Json & { error?: string } }> => {
    const now = Date.now(), i = { action, audience: AUDIENCE, network: o.network, issuedAt: now, expiresAt: now + 60_000, idempotencyKey: `ledger-run-${action}-${String(seq++).padStart(6, '0')}`, payload };
    return post(`/v1/${action}`, JSON.stringify({ intent: i, signatures: Object.fromEntries(signers.map((k) => [bytesToHex(k.publicKey), signIntent(i, k.privateKeyBytes)])) }));
  };
  /** Post a signed transaction. 503 means that the ledger could not reach the explorer, so nothing was decided: ask again. */
  const send = async (path: string, id: string, tx: Transaction, sources: readonly Transaction[]): ReturnType<typeof post> => {
    for (let n = 1; ; n++) {
      const r = await post(path, JSON.stringify({ operationId: id, rawTx: bytesToHex(raw(tx)), sources: sources.map((s) => bytesToHex(raw(s))) }));
      if (r.status !== 503 || n >= 15 || Date.now() > deadline) return r;
      log(`asking again: ${r.body.error ?? ''}`);
      await sleep();
    }
  };
  const submit = (id: string, tx: Transaction, split: Transaction) => send('/v1/submit', id, tx, [split]);
  const work = () => workOnce({ store, chain, worker: 'ledger-run', ttlMs: LEASE_MS, minConfirmations, retryMs: o.pollMs });
  /** Drive the worker until this operation is final. Only a verified block proof can end the wait. */
  const settle = async (what: string, id: string, txid: string, outcome: 'confirmed' | 'conflict' = 'confirmed'): Promise<void> => {
    const began = Date.now(), until = Math.min(began + o.settleTimeoutMs, deadline);
    let last = '';
    for (;;) {
      const r = await work();
      const op = store.operation(id)!;
      const line = `${what}: ${op.state}${r?.error ? ` (${r.error})` : r?.state === 'fenced' ? ' (lease lost, trying again)' : ''}`;
      if (line !== last) log(last = line);
      if (op.state === outcome) {
        const e = JSON.parse(op.evidence!) as { blockHash: string; height: number; txid: string };
        if (e.txid !== txid) return must(what, false, `settled by ${e.txid} instead`, txid);
        transactions.push({ what, txid, blockHash: e.blockHash, height: e.height });
        return must(what, true, `verified in block ${e.height} (${e.blockHash})`, txid);
      }
      if (op.state === 'conflict' || op.state === 'confirmed' || Date.now() > until) return must(what, false, op.state === 'conflict' ? 'another transaction spent an input' : op.state === 'confirmed' ? 'the stuck transaction was mined after all' : `still ${op.state} after ${Math.round((Date.now() - began) / 60_000)} minutes`, txid);
      await sleep();
    }
  };
  /** Wait until a plain transaction is in a block, sending the same bytes again now and then. */
  const inBlock = async (what: string, tx: Transaction): Promise<void> => {
    const began = Date.now(), until = Math.min(began + o.settleTimeoutMs, deadline), rawTx = raw(tx);
    for (let n = 1; ; n++) {
      try {
        const proof = (await chain.evidence(rawTx))?.proof;
        if (proof) {
          const { txid, blockHash, height } = await verifyInclusion({ network: o.network, rawTx, proof, headers: chain.headers, minConfirmations });
          transactions.push({ what, txid, blockHash, height });
          return must(what, true, `verified in block ${height} (${blockHash})`, txid);
        }
      } catch (e) { log(`${what}: ${(e as Error).message}`); }
      if (Date.now() > until) return must(what, false, `not in a block after ${Math.round((Date.now() - began) / 60_000)} minutes`, tx.id('hex'));
      await sleep();
      if (n % 15 === 0) await client.broadcast(tx).catch(() => undefined);
    }
  };
  const statusOf = (txid: string): Promise<string> => client.broadcastStatus(txid).then((x) => String(x.txStatus ?? x.error ?? 'no status'), (e: Error) => e.message);
  /** Send a submitted transaction that pays no fee, then submit a release that spends one of its inputs. */
  const release = async (what: string, opId: string, owner: TestnetKey, input: SourceUtxo): Promise<string> => {
    await work();
    const seen = store.stuck(0).find((x) => x.id === opId);
    must(`${what} is stuck`, seen !== undefined, seen ? `sent without a fee; first reply: ${seen.lastReply}; status now: ${await statusOf(seen.txid)}` : 'it was mined at once', seen?.txid);
    const tx = await buildReleaseTx({ owner, input }), r = await send('/v1/release', opId, tx, []);
    must(`submit release for ${what}`, r.status === 202 && r.body.operation.state === 'unknown', `HTTP ${r.status} ${r.body.error ?? 'still locked until a block proves which one won'}`, tx.id('hex'));
    return tx.id('hex');
  };
  let id = '';
  try {
    // Funding: wait for one faucet payment, then split it into anchor and fee outputs.
    const until = Math.min(Date.now() + o.fundingTimeoutMs, deadline);
    let coin;
    log(`waiting for one payment of at least ${LEDGER_MIN_FUNDING} testnet satoshis to ${keys.merchant.address}`);
    for (;;) {
      try { coin = (await client.utxos(keys.merchant.address)).sort((a, b) => b.satoshis - a.satoshis)[0]; } catch (e) { log(`balance check failed: ${(e as Error).message}`); }
      if (coin && coin.satoshis >= LEDGER_MIN_FUNDING) break;
      if (Date.now() > until) must('funding', false, `no funding of at least ${LEDGER_MIN_FUNDING} satoshis arrived at ${keys.merchant.address}`);
      await sleep();
    }
    const paidBy = coin!.txid;
    must('funding', true, `${coin!.satoshis} testnet satoshis received`, paidBy);
    const split = await buildSplitTx({ payer: keys.merchant, source: { sourceTransaction: await patient(() => client.transaction(paidBy)), vout: coin!.vout }, recipients: [keys.merchant, keys.merchant, keys.sponsor, keys.sponsor, keys.sponsor, keys.merchant, keys.merchant], satoshisEach: 1_000 });
    let sent = await client.broadcast(split);
    for (let n = 1; !sent.ok && n < 6; n++) { log(`split not accepted yet: ${sent.status} ${sent.detail}`); await sleep(); sent = await client.broadcast(split); } // same bytes each time
    must('split funding', sent.ok, `${sent.status} ${sent.detail}`.trim(), split.id('hex'));
    const slot = (vout: number): SourceUtxo => ({ sourceTransaction: split, vout });

    store.addMerchantKey(MERCHANT, pub('merchant'), 'Cafe Tick (testnet)');
    store.bindPaymentAccount('testpay', 'acct_cafe', MERCHANT);
    await serve();

    // Issue.
    const event = JSON.stringify({ paymentId: 'test-payment-1', cents: CENTS, currency: 'USD', status: 'succeeded' });
    const forged = await post('/v1/payments/testpay/acct_cafe', event, { 'tick-signature': signPaymentEvent(event, 'wrong') });
    record('forged payment event', 'refuse', forged.status === 401, `HTTP ${forged.status}`);
    const pay = async (body: string): Promise<string> => {
      const paid = await post('/v1/payments/testpay/acct_cafe', body, { 'tick-signature': signPaymentEvent(body, secret) });
      must('signed TEST payment event', paid.status === 200, 'recorded (no real payment)');
      return (paid.body as unknown as { paymentIdentity: string }).paymentIdentity;
    };
    const terms = termsDigestOf(nodeCrypto, DEMO_TERMS), paymentIdentity = await pay(event);
    const issue = { merchantKey: pub('merchant'), owner: pub('alice'), cents: CENTS, termsHash: bytesToHex(terms), paymentIdentity };
    const r1 = await intent('issue', issue, [keys.merchant]);
    must('reserve issue', r1.status === 202, `HTTP ${r1.status} ${r1.body.error ?? ''}`.trim());
    id = r1.body.operation.voucherId;
    const again = await intent('issue', issue, [keys.merchant]);
    record('same payment used twice', 'refuse', again.status === 200 && again.body.operation.id === r1.body.operation.id, 'returned the first reservation; no second voucher');
    const { tx: genesis } = await buildIssueTx({ merchant: keys.merchant, anchor: slot(0), recipientPubKey: keys.alice.publicKey, cents: CENTS, termsDigest: terms, voucherId: hexToBytes(id) });
    const early = await submit(r1.body.operation.id, genesis, split);
    // Once in a while a block arrives within these few seconds. Then this check has nothing to refuse.
    const quick = early.status === 202 && (await patient(async () => chain.evidence(raw(split))))?.proof !== undefined;
    record('spend a coin that is not in a block yet', 'refuse', early.status === 409 || quick, quick ? 'not tested: a block arrived first' : `HTTP ${early.status} ${early.body.error ?? ''}`.trim());
    await inBlock('split funding in a block', split);
    const s1 = await submit(r1.body.operation.id, genesis, split);
    must('submit issue', s1.status === 202, `HTTP ${s1.status} ${s1.body.error ?? ''}`.trim(), genesis.id('hex'));
    await work();

    // A second paid voucher gets stuck. It is released while the first one is being mined, then reissued.
    const issue2 = { ...issue, paymentIdentity: await pay(event.replace('test-payment-1', 'test-payment-2')) };
    const mint = async (step: string, anchor: number, feeRate?: number): Promise<{ op: string; voucherId: string; tx: Transaction }> => {
      const r = await intent('issue', issue2, [keys.merchant]);
      must(`reserve ${step}`, r.status === 202, `HTTP ${r.status} ${r.body.error ?? ''}`.trim());
      const { id: op, voucherId } = r.body.operation, { tx } = await buildIssueTx({ merchant: keys.merchant, anchor: slot(anchor), recipientPubKey: keys.alice.publicKey, cents: CENTS, termsDigest: terms, voucherId: hexToBytes(voucherId), ...(feeRate === undefined ? {} : { feeRate }) });
      const sub = await submit(op, tx, split);
      must(`submit ${step}`, sub.status === 202, `HTTP ${sub.status} ${sub.body.error ?? ''}`.trim(), tx.id('hex'));
      return { op, voucherId, tx };
    };
    const jammed = await mint('second voucher without a fee', 5, 0), freed = await release('the second voucher', jammed.op, keys.merchant, slot(5));
    const early2 = await intent('issue', issue2, [keys.merchant]);
    record('reissue before the release is in a block', 'refuse', early2.status === 200 && early2.body.operation.id === jammed.op, 'returned the stuck reservation; no second voucher');
    await settle('issue $25.00 voucher to alice', r1.body.operation.id, genesis.id('hex'));
    await settle('release of the second voucher', jammed.op, freed, 'conflict');
    const again2 = await mint('reissue for the same payment', 6);
    must('reissue has a new voucher id', again2.voucherId !== jammed.voucherId, again2.voucherId);
    await work();

    // Theft through the API.
    const v1 = store.voucher(id)!, from1 = { voucherId: id, outpoint: v1.outpoint };
    const eve = await intent('transfer', { ...from1, owner: pub('eve'), newOwner: pub('eve') }, [keys.eve]);
    record('eve asks for alice\'s voucher', 'refuse', eve.status === 409, `HTTP ${eve.status} ${eve.body.error ?? ''}`.trim());
    const at = { sourceTransaction: genesis, vout: 0 }, theft = await buildTransferTx({ voucher: at, owner: keys.eve, newOwnerPubKey: keys.eve.publicKey, feeSource: slot(3), feePayer: keys.sponsor });

    // Alice's first transfer pays no fee and gets stuck. The sponsor releases it; the voucher stays hers.
    const r6 = await intent('transfer', { ...from1, owner: pub('alice'), newOwner: pub('bob') }, [keys.alice]);
    must('reserve transfer without a fee', r6.status === 202, `HTTP ${r6.status} ${r6.body.error ?? ''}`.trim());
    const crawl = await buildTransferTx({ voucher: at, owner: keys.alice, newOwnerPubKey: keys.bob.publicKey, feeSource: slot(4), feePayer: keys.sponsor, feeRate: 0 }), s6 = await submit(r6.body.operation.id, crawl, split);
    must('submit transfer without a fee', s6.status === 202, `HTTP ${s6.status} ${s6.body.error ?? ''}`.trim(), crawl.id('hex'));
    const loose = await release("alice's transfer", r6.body.operation.id, keys.sponsor, slot(4));
    const jump = await intent('redeem', { ...from1, owner: pub('alice'), merchantKey: pub('merchant') }, [keys.alice, keys.merchant]);
    record('use the voucher before the release is in a block', 'refuse', jump.status === 409, `HTTP ${jump.status} ${jump.body.error ?? ''}`.trim());
    await settle("release of alice's transfer", r6.body.operation.id, loose, 'conflict');
    await settle('reissue $25.00 voucher to alice', again2.op, again2.tx.id('hex'));
    const kept = store.voucher(id)!;
    must('the released voucher is still alice\'s and usable', kept.owner === pub('alice') && kept.outpoint === v1.outpoint && kept.frozen === 0, 'unchanged');

    // Transfer.
    const r2 = await intent('transfer', { ...from1, owner: pub('alice'), newOwner: pub('bob') }, [keys.alice]);
    must('reserve transfer', r2.status === 202, `HTTP ${r2.status} ${r2.body.error ?? ''}`.trim());
    const bad = await submit(r2.body.operation.id, theft, split);
    record('eve submits a theft for alice\'s transfer', 'refuse', bad.status === 409, `HTTP ${bad.status} ${bad.body.error ?? ''}`.trim());
    const moved = await buildTransferTx({ voucher: at, owner: keys.alice, newOwnerPubKey: keys.bob.publicKey, feeSource: slot(2), feePayer: keys.sponsor });
    const s2 = await submit(r2.body.operation.id, moved, split);
    must('submit transfer', s2.status === 202, `HTTP ${s2.status} ${s2.body.error ?? ''}`.trim(), moved.id('hex'));
    // Send alice's transfer first, then eve's theft of the same output straight to the network, so
    // that the attack cannot delay the real transfer.
    await work();
    const net = await client.broadcast(theft);
    log(`eve broadcasts a theft directly; first reply: ${net.status} ${net.detail}`);
    await settle('transfer alice -> bob', r2.body.operation.id, moved.id('hex'));
    // The broadcaster may accept a transaction for delivery and reject it later, so its first reply
    // proves little. Alice's transfer spends the same output and is now in a block: the theft cannot be.
    const later = await statusOf(theft.id('hex'));
    record('eve broadcasts a theft directly', 'refuse', true, `never mined: alice's transfer spent the same output. First reply: ${net.ok ? 'accepted for delivery' : 'refused'} (${net.status}); later: ${later}`, theft.id('hex'));
    const stale = await intent('transfer', { ...from1, owner: pub('alice'), newOwner: pub('eve') }, [keys.alice]);
    record('alice spends the voucher again', 'refuse', stale.status === 409, `HTTP ${stale.status} ${stale.body.error ?? ''}`.trim());

    // Redeem, with the ledger closed and reopened between submission and settlement.
    const v2 = store.voucher(id)!, redeem = { voucherId: id, outpoint: v2.outpoint, owner: pub('bob'), merchantKey: pub('merchant') };
    const alone = await intent('redeem', redeem, [keys.merchant]);
    record('merchant redeems without bob', 'refuse', alone.status === 401, `HTTP ${alone.status} ${alone.body.error ?? ''}`.trim());
    const r3 = await intent('redeem', redeem, [keys.bob, keys.merchant]);
    must('reserve redemption', r3.status === 202, `HTTP ${r3.status} ${r3.body.error ?? ''}`.trim());
    const used = await buildRedeemTx({ voucher: { sourceTransaction: moved, vout: 0 }, owner: keys.bob, redeemer: keys.merchant, feeSource: slot(1) });
    const s3 = await submit(r3.body.operation.id, used, split);
    must('submit redemption', s3.status === 202, `HTTP ${s3.status} ${s3.body.error ?? ''}`.trim(), used.id('hex'));
    await stop();
    store.close();
    store = open();
    await serve();
    must('reopen the ledger', store.operation(r3.body.operation.id)?.txid === used.id('hex'), 'the submitted redemption survived');
    await settle('redeem at the merchant', r3.body.operation.id, used.id('hex'));
    const twice = await intent('redeem', redeem, [keys.bob, keys.merchant]);
    record('second redemption', 'refuse', twice.status === 409, `HTTP ${twice.status} ${twice.body.error ?? ''}`.trim());

    // Independent check: fetch everything back and replay it with the SDK's script interpreter.
    // A block may have been replaced since its transactions settled. The ledger has to notice that, and find them again by itself.
    const renewed = new Set<string>(), limit = Math.min(Date.now() + o.settleTimeoutMs, deadline);
    let audit = await auditOnce({ store, chain, minConfirmations });
    for (;;) {
      for (const op of audit.renewed) renewed.add(op);
      if ((!audit.error && audit.unproven.length === 0) || Date.now() > limit) break;
      log(`audit: ${audit.unproven.length} without a valid block proof${audit.error ? `; ${audit.error}` : ''}; looking again`);
      await sleep();
      audit = await auditOnce({ store, chain, minConfirmations });
    }
    for (const op of renewed) {
      const now = JSON.parse(store.operation(op)!.evidence!) as { txid: string; blockHash: string; height: number }, i = transactions.findIndex((t) => t.txid === now.txid);
      if (i >= 0) transactions[i] = { ...transactions[i]!, movedTo: { blockHash: now.blockHash, height: now.height } };
      log(`reorganization: ${now.txid} is now proven in block ${now.height} (${now.blockHash})`);
    }
    record('all block proofs re-verified', 'accept', !audit.error && audit.unproven.length === 0, audit.error ?? (audit.unproven.length ? `${audit.unproven.length} without a valid proof` : renewed.size ? `all valid; ${renewed.size} renewed after a reorganization` : 'all valid'));
    const fresh = new VoucherIndex({ crypto: nodeCrypto, registry: store.registry(), verifyScript: sdkScriptVerifier() });
    for (const t of [genesis, again2.tx, moved, used]) fresh.admit(txView(await patient(() => client.transaction(t.id('hex')))), { sources: [txView(split)] });
    const status = fresh.lookup(id)?.status, second = fresh.lookup(again2.voucherId)?.status, owed = store.outstanding(MERCHANT);
    record('independent replay from the explorer', 'accept', status === 'redeemed' && second === 'active' && fresh.lookup(jammed.voucherId) === undefined && store.voucher(id)?.status === 'redeemed' && owed === BigInt(CENTS) && fresh.outstandingCents(MERCHANT) === owed, `first voucher ${status}, reissued voucher ${second}; the ledger and the chain both say ${owed} cents outstanding`);
  } catch (e) {
    if (!(e instanceof Stop)) record('run', 'accept', false, `stopped: ${(e as Error).message}`);
  }
  const voucher = (id && store.voucher(id)) || null;
  await stop();
  store.close();
  return {
    kind: 'tick-entitlements durable ledger run', network: o.network, startedAt, finishedAt: new Date().toISOString(), allPassed: voucher?.status === 'redeemed' && steps.every((s) => s.passed), steps, transactions, voucher,
    roles: Object.fromEntries((Object.keys(keys) as Role[]).map((r) => [r, { address: keys[r].address, publicKey: pub(r) }])),
  };
}
