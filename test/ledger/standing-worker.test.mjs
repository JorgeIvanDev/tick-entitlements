// The standing worker settles submitted operations, notices reorganized blocks and recovers, with
// nobody calling it. Runs on the simulated chain (sim/chain.mjs), whose blocks can be dropped.
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { Store, auditOnce, runWorker } from '../../dist/ledger/index.js';
import { P, buildSigned, fundingTx, pub, world } from './fixture.mjs';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, ms = 8000) { for (const end = Date.now() + ms; !ok(); await pause(2)) if (Date.now() > end) throw Error(`timed out waiting until ${what}`); }
/** Runs `body` beside a worker with short timers, then stops the worker before the database closes. */
async function beside(w, over, body) {
  const stop = new AbortController(), events = [];
  const done = runWorker({ store: w.store, chain: w.chain, worker: 'standing', signal: stop.signal, onEvent: (e) => events.push(e), idleMs: 2, retryMs: 2, auditMs: 4, auditRetryMs: 4, ...over });
  done.catch(() => {});
  try { return await body({ events, stop, done }); } finally { stop.abort(); await done.catch(() => {}); }
}
const history = (w, id) => w.store.db.prepare('SELECT * FROM operations WHERE voucher_id=? ORDER BY rowid').all(id);
const evidenceFor = (w, op) => w.chain.evidence(Uint8Array.from(op.candidate));
const submitTransfer = (w, v, to, idem) => w.submit(w.store.reserveTransfer(v.owner, idem, { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(to) }).operation, w.mkTransfer(v, to));

test('settles on its own, freezes a voucher whose block is reorganized away, and thaws it once mined again', async (t) => {
  const w = world(t);
  await beside(w, {}, async ({ events }) => {
    const op = await w.prepare(1), voucher = () => w.store.voucher(op.voucher_id);
    await until('the issue settles', () => w.store.operation(op.id).state === 'confirmed');
    const first = JSON.parse(w.store.operation(op.id).evidence).blockHash;
    w.chain.reorgTip();
    await until('the voucher is frozen', () => voucher().frozen === 1);
    assert.throws(() => w.store.reserveTransfer(voucher().owner, 'while-frozen', { voucherId: op.voucher_id, outpoint: voucher().outpoint, newOwner: pub(w.k.bob) }), /frozen/);
    w.chain.mine();
    await until('the voucher is usable again', () => voucher().frozen === 0);
    assert.notEqual(JSON.parse(w.store.operation(op.id).evidence).blockHash, first);
    assert.ok(events.some((e) => e.kind === 'audit' && e.result.renewed.includes(op.id)));
    await submitTransfer(w, voucher(), w.k.bob, 'after');
    await until('the transfer settles', () => voucher().owner === pub(w.k.bob));
  });
  const names = w.store.events(history(w, history(w, w.store.db.prepare('SELECT id FROM vouchers').get().id)[0].voucher_id)[0].id).map((e) => e.event);
  assert.deepEqual(names.filter((n) => n.startsWith('proof-')), ['proof-invalidated', 'proof-renewed']);
});

test('a voucher thaws only when every step of its history is proven again', async (t) => {
  const w = world(t), v = await w.move(await w.issued(1), w.k.bob), [issue, transfer] = history(w, v.id), frozen = () => w.store.voucher(v.id).frozen, renew = (op) => w.store.renewProof(op.id, evidenceFor(w, op).proof, w.chain.headers, 1);
  w.undo(issue.id);
  assert.equal((await w.store.auditProofs(w.chain.headers, 1)).length, 2); assert.equal(frozen(), 1);
  w.chain.mine();
  assert.equal((await renew(transfer)).proof_ok, 1); assert.equal(frozen(), 1);
  assert.equal((await renew(issue)).proof_ok, 1); assert.equal(frozen(), 0);
  assert.deepEqual(await w.store.auditProofs(w.chain.headers, 1), []);
  assert.deepEqual([w.store.voucher(v.id).owner, w.store.voucher(v.id).revision], [v.owner, v.revision]);
});

test('a proof is renewed only for an unproven operation, and only by a valid proof of that same transaction', async (t) => {
  const w = world(t), a = await w.issued(1), b = await w.issued(2), [opA] = history(w, a.id), [opB] = history(w, b.id), renew = (id, proof, min = 1) => w.store.renewProof(id, proof, w.chain.headers, min);
  await assert.rejects(renew(opA.id, evidenceFor(w, opA).proof), /nothing to renew/); await assert.rejects(renew('missing', undefined), /nothing to renew/);
  w.chain.reorgTip(); await w.store.auditProofs(w.chain.headers, 1); assert.deepEqual(w.store.unproven().map((o) => o.id), [opB.id]);
  await assert.rejects(renew(opB.id, undefined), /invalid proof/); await assert.rejects(renew(opB.id, JSON.parse(opB.evidence)), /header unavailable/); await assert.rejects(renew(opB.id, evidenceFor(w, opA).proof), /merkle/);
  w.chain.mine(); await assert.rejects(renew(opB.id, evidenceFor(w, opB).proof, 2), /insufficient confirmations/);
  assert.equal(w.store.voucher(b.id).frozen, 1); assert.equal(w.store.voucher(a.id).frozen, 0);
});

test('when another transaction takes its place, the voucher stays frozen', async (t) => {
  const w = world(t), v = await w.issued(1), [op] = history(w, v.id), anchor = P.parseTx(Uint8Array.from(op.candidate), (await import('./fixture.mjs')).C.sha256).inputs[0].prevout;
  w.chain.reorgTip(); w.chain.db.prepare('DELETE FROM spends WHERE txid=?').run(op.txid); w.chain.db.prepare('DELETE FROM txs WHERE txid=?').run(op.txid);
  const funding = fundingTx(w.k.cafe, 1); w.chain.broadcast(buildSigned({ inputs: [{ prevout: anchor, spent: funding.outputs[0], signer: w.k.cafe, kind: 'p2pkh' }], outputs: [{ satoshis: 1n, lockingScript: P.buildP2PKH(w.k.cafe.pkh) }] }).raw);
  assert.ok(evidenceFor(w, op).conflict);
  for (let i = 0; i < 2; i++) assert.deepEqual(await auditOnce({ store: w.store, chain: w.chain }), { renewed: [], unproven: [op.id] });
  assert.equal(w.store.voucher(v.id).frozen, 1);
});

test('an explorer outage freezes nothing and loses nothing; work resumes when it ends', async (t) => {
  const w = world(t), old = await w.issued(1); let down = true;
  const gate = (f) => (...a) => { if (down) throw Error('explorer offline'); return f(...a); };
  const chain = { broadcast: (raw) => w.chain.broadcast(raw), evidence: gate((raw) => w.chain.evidence(raw)), headers: { headerAt: gate(w.chain.headers.headerAt), tipHeight: w.chain.headers.tipHeight } }; // the tip is known, but no block can be read
  await beside(w, { chain }, async ({ events }) => {
    const op = await w.prepare(2);
    await until('both loops have met the outage', () => ['settle', 'audit'].every((k) => events.filter((e) => e.kind === k && /explorer offline/.test(e.result.error)).length > 2));
    assert.equal(w.store.operation(op.id).state, 'unknown'); assert.equal(w.store.voucher(old.id).frozen, 0);
    down = false;
    await until('the operation settles', () => w.store.operation(op.id).state === 'confirmed');
    const seen = events.length; await until('an audit completes', () => events.slice(seen).some((e) => e.kind === 'audit' && e.result.error === undefined));
  });
});

test('a slow audit does not hold up settlement', async (t) => {
  const w = world(t); await w.issued(1); let release, calls = 0; const held = new Promise((r) => { release = r; });
  const chain = { broadcast: (raw) => w.chain.broadcast(raw), evidence: (raw) => w.chain.evidence(raw), headers: { headerAt: async (h) => { if (++calls === 1) await held; return w.chain.headers.headerAt(h); }, tipHeight: () => w.chain.headers.tipHeight() } };
  await beside(w, { chain }, async ({ events }) => {
    await until('the audit is waiting for a block', () => calls === 1);
    const op = await w.prepare(2); await until('the operation settles meanwhile', () => w.store.operation(op.id).state === 'confirmed');
    assert.equal(events.some((e) => e.kind === 'audit'), false); release();
    await until('the audit finishes', () => events.some((e) => e.kind === 'audit'));
  });
});

test('it stops when told to, and a database failure ends it with an error instead of silence', async (t) => {
  const w = world(t);
  await beside(w, { idleMs: 60_000, auditMs: 60_000 }, async ({ stop, done }) => { await pause(20); const began = Date.now(); stop.abort(); await done; assert.ok(Date.now() - began < 2000); });
  const op = await w.prepare(1); await pause(20); assert.equal(w.store.operation(op.id).state, 'prepared');
  await runWorker({ store: w.store, chain: w.chain, worker: 'late', signal: AbortSignal.abort() }); assert.equal(w.store.operation(op.id).state, 'prepared');
  for (const over of [{ auditMs: Infinity }, { idleMs: -1 }, { retryMs: NaN }, { auditRetryMs: 2 ** 31 }]) await assert.rejects(runWorker({ store: w.store, chain: w.chain, worker: 'x', signal: AbortSignal.abort(), ...over }), /invalid interval/);
  const second = new Store(w.path, { network: 'simulation' });
  await beside(w, { store: second }, async ({ events, done }) => { await until('it is running', () => events.length > 0); second.close(); await assert.rejects(done, /not open|closed/i); });
});

test('a voucher that stays frozen does not keep the explorer busy: audits rest as long as they run', async (t) => {
  const w = world(t), v = await w.issued(1); w.chain.reorgTip(); const began = [], ended = [];
  const chain = { broadcast: () => {}, evidence: async () => { await pause(40); ended.push(Date.now()); return null; }, headers: { headerAt: () => null, tipHeight: () => { began.push(Date.now()); return 5; } } };
  await beside(w, { chain, auditRetryMs: 1 }, () => until('three audits have run', () => ended.length >= 3));
  assert.equal(w.store.voucher(v.id).frozen, 1); for (const i of [1, 2]) assert.ok(began[i] - ended[i - 1] >= 35, `rested ${began[i] - ended[i - 1]} ms after ${ended[i - 1] - began[i - 1]} ms`);
});

test('a failure in one loop stops both', async (t) => {
  const w = world(t); let audits = 0;
  const done = runWorker({ store: w.store, chain: w.chain, worker: 'one', signal: new AbortController().signal, idleMs: 2, auditMs: 2, onEvent: (e) => { if (e.kind === 'audit' && ++audits === 2) throw Error('the log is full'); } });
  await assert.rejects(done, /the log is full/); const op = await w.prepare(1); await pause(30); assert.equal(w.store.operation(op.id).state, 'prepared');
});

test('a slow audit cannot undo a proof that another worker renewed meanwhile', async (t) => {
  const w = world(t), v = await w.issued(1); let release; const held = new Promise((r) => { release = r; });
  w.chain.reorgTip(); w.chain.mine();
  const slow = w.store.auditProofs({ tipHeight: () => w.chain.headers.tipHeight(), headerAt: async (h) => { await held; return w.chain.headers.headerAt(h); } }, 1); await pause(5);
  assert.equal((await auditOnce({ store: w.store, chain: w.chain })).renewed.length, 1); release(); await slow;
  assert.equal(w.store.voucher(v.id).frozen, 0); assert.deepEqual(w.store.unproven(), []);
});

test('an audit fetches each block once and leaves deeply buried ones alone, but always re-checks a frozen voucher', async (t) => {
  const w = world(t), a = await w.issued(1), b = await w.issued(2), fetched = [], at = (v) => JSON.parse(history(w, v.id)[0].evidence).height, headers = { headerAt: (h) => { fetched.push(h); return w.chain.headers.headerAt(h); }, tipHeight: () => w.chain.headers.tipHeight() };
  const audit = async (depth) => { fetched.length = 0; await w.store.auditProofs(headers, 1, depth); return [...fetched]; };
  w.undo(history(w, a.id)[0].id); w.chain.mine(); // both issues are now in one block
  assert.deepEqual((await auditOnce({ store: w.store, chain: w.chain })).renewed.length, 2); assert.deepEqual(await audit(), [at(a)]);
  const c = await w.issued(3), deep = at(c) - at(a) + 1; assert.deepEqual(await audit(deep - 1), [at(c)]); assert.deepEqual(await audit(deep), [at(a), at(c)]);
  w.store.db.prepare('UPDATE operations SET proof_ok=0 WHERE voucher_id=?').run(a.id); w.store.db.prepare('UPDATE vouchers SET frozen=1 WHERE id=?').run(a.id);
  assert.deepEqual(await audit(1), [at(a), at(c)]); assert.deepEqual([a, b, c].map((v) => w.store.voucher(v.id).frozen), [0, 0, 0]);
});
