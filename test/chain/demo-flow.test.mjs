// The browser demonstration, end to end, against a stand-in network that answers the way the live
// broadcaster does: every submission is "RECEIVED" first and is only judged afterwards.
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { Transaction } from '@bsv/sdk'; import { P, fundingTx } from '../core/fixtures.mjs'; import { DemoRun, ROLES } from '../../dist/chain/demo-flow.js'; import { TestnetKey, txView, verifyScriptsLocally } from '../../dist/chain/sdk.js';
function network({ good = 'SEEN_MULTIPLE_NODES', badScript = 'REJECTED', doubleSpend = 'DOUBLE_SPEND_ATTEMPTED', overloads = 0 } = {}) {
  const keys = Object.fromEntries(ROLES.map((r) => [r, TestnetKey.generate()])), funding = fundingTx({ pkh: keys.merchant.pubKeyHash }, 1, 20_000n), known = new Map([[funding.txid, Transaction.fromHex(P.bytesToHex(funding.raw))]]), spent = new Set(), status = new Map(), polls = new Map(), sends = [];
  const client = {
    utxos: async () => [{ txid: funding.txid, vout: 0, satoshis: 20_000, height: 0 }],
    transaction: async (id) => { if (!known.has(id)) throw Error('HTTP 404'); return known.get(id); },
    broadcast: async (tx) => { const id = tx.id('hex'); sends.push(id); if (overloads-- > 0) return { ok: false, status: 'HTTP_503', detail: 'backpressure' };
      const ins = txView(tx).inputs.map((i) => P.outpointKey(i.prevout)); let s = good; if (!verifyScriptsLocally(tx)) s = badScript; else if (ins.some((o) => spent.has(o))) s = doubleSpend; else if (good.startsWith('SEEN')) { ins.forEach((o) => spent.add(o)); known.set(id, tx); }
      status.set(id, s); return { ok: true, txid: id, status: 'RECEIVED', detail: '' }; },
    broadcastStatus: async (id) => { const n = (polls.get(id) ?? 0) + 1; polls.set(id, n); return n === 1 ? { txStatus: 'RECEIVED' } : { txStatus: status.get(id), extraInfo: '' }; },
  };
  return { run: new DemoRun(keys, client, () => {}, { pollMs: 1, waitMs: 40 }), sends };
}
async function all(run) { if ((await run.prepare()).outcome !== 'accepted') return; await run.issueA(); await run.transferAtoBob(); await run.unauthorizedTransfer(); await run.doubleSpend(); run.presentation(); await run.redeemA(); await run.duplicateRedemption(); return run.verifyFromExplorer(); }
for (const good of ['SEEN_MULTIPLE_NODES', 'SEEN_ON_NETWORK']) test(`demo passes every step when the network reports ${good}`, async () => { const { run } = network({ good }), v = await all(run); assert.deepEqual(run.records.filter((r) => !r.passed), []); assert.equal(run.records.length, 13); assert.equal(v.states.A.status, 'redeemed'); assert.equal(v.states.B.status, 'active'); assert.equal(run.txs.size, 6); });
test('demo: queued is not accepted, so a transaction nobody accepts fails its step', async () => { for (const good of ['RECEIVED', 'PENDING_RETRY', 'SENT_TO_NETWORK']) { const { run } = network({ good }); await all(run); assert.equal(run.records.length, 1); assert.deepEqual([run.records[0].passed, run.records[0].outcome], [false, 'error']); assert.match(run.records[0].note, new RegExp(good)); assert.equal(run.txs.size, 0); } });
test('demo: an attack passes only when it is refused, not when it is merely undecided', async () => { const attacks = (r) => r.records.filter((x) => x.txid && x.expectation === 'reject'); const a = network({ badScript: 'PENDING_RETRY' }); await all(a.run); assert.ok(attacks(a.run).every((x) => x.passed)); const b = network({ badScript: 'RECEIVED' }); await all(b.run); assert.equal(attacks(b.run)[0].passed, false); const c = network({ doubleSpend: 'SEEN_ON_NETWORK' }); await all(c.run); assert.equal(attacks(c.run).filter((x) => !x.passed).length, 2); });
test('demo: an overloaded broadcaster gets the same bytes again', async () => { const { run, sends } = network({ overloads: 2 }), r = await run.prepare(); assert.equal(r.outcome, 'accepted'); assert.equal(sends.length, 3); assert.equal(new Set(sends).size, 1); });
