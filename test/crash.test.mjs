// Real SIGKILL of separate processes. This proves recovery from process death, NOT from power loss.
import {test} from 'node:test'; import assert from 'node:assert/strict'; import {world, proc} from './helpers/fixture.mjs';
const n = (s, sql) => s.db.prepare(sql).get().n, sleep = ms => new Promise(r => setTimeout(r, ms));
const healthy = w => { assert.equal(w.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); assert.equal(w.store.db.prepare('PRAGMA foreign_key_check').all().length, 0); };
const run = async (t, mode, args) => { const p = proc(t, mode, args); await p.ready; p.go(); return p.done; };
// failpoint -> [state left behind, transactions already on the chain]
const points = {claimed: ['reserved', 0], built: ['reserved', 0], persisted: ['prepared', 0], intent: ['unknown', 0], sent: ['unknown', 1], evidence: ['unknown', 1], 'reconcile:in-tx': ['unknown', 1]};
for (const [killAt, [state, onChain]] of Object.entries(points)) test(`SIGKILL at "${killAt}": issue then redeem recover to exactly one effect`, async t => {
  const w = world(t), base = {path: w.path, chainPath: w.chainPath, ttlMs: 400};
  const step = async (kind, before) => {
    const dead = await run(t, 'worker', {...base, killAt}); assert.equal(dead.signal, 'SIGKILL'); healthy(w);
    const op = w.store.db.prepare('SELECT * FROM operations WHERE kind=?').get(kind); assert.equal(op.state, state); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs'), before + onChain);
    if (kind === 'issue') assert.equal(w.store.voucher('v1'), undefined); else assert.equal(w.store.voucher('v1').status, 'active');
    const ok = await run(t, 'worker', {...base, idle: 80}); assert.equal(ok.code, 0); const after = w.store.operation(op.id);
    assert.equal(after.state, 'confirmed'); if (op.txid) assert.equal(after.txid, op.txid); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs'), before + 1); healthy(w);
  };
  w.store.reserveIssue('cafe', 'k', w.issueReq(1)); await step('issue', 0); assert.equal(w.store.outstanding('cafe'), 5000n);
  w.store.reserveRedeem('alice', 'cafe', 'r', {voucherId: 'v1', outpoint: w.store.voucher('v1').outpoint}); await step('redeem', 1); assert.equal(w.store.outstanding('cafe'), 0n);
});
test('SIGKILL inside a reservation transaction leaves nothing behind; retry succeeds', async t => {
  const w = world(t), calls = [['reserveIssue', 'cafe', 'k', w.issueReq(1)]]; assert.equal((await run(t, 'requests', {path: w.path, calls, killAt: 'reserve:in-tx'})).signal, 'SIGKILL');
  assert.equal(n(w.store, 'SELECT (SELECT count(*) FROM operations)+(SELECT count(*) FROM voucher_reservations) n'), 0); const r = await run(t, 'requests', {path: w.path, calls}); assert.equal(r.out[0].results[0].created, true);
});
test('process suspended past its lease is fenced after another process takes over', async t => {
  const w = world(t); w.store.reserveIssue('cafe', 'k', w.issueReq(1)); const p = proc(t, 'stall', {path: w.path, chainPath: w.chainPath, ttlMs: 300}); await p.ready; p.p.kill('SIGSTOP'); await sleep(400);
  assert.equal((await w.work()).state, 'confirmed'); const {txid} = w.store.db.prepare('SELECT txid FROM operations').get(); p.p.kill('SIGCONT'); p.go(); assert.equal((await p.done).out[0].outcome, 'fenced'); assert.equal(w.store.db.prepare('SELECT txid FROM operations').get().txid, txid);
});
test('repeated random SIGKILL of three concurrent workers never duplicates or loses an issue', async t => {
  const w = world(t), N = 400; for (let i = 0; i < N; i++) w.store.reserveIssue('cafe', `k${i}`, w.issueReq(i));
  const args = {path: w.path, chainPath: w.chainPath, ttlMs: 150, idle: 40}; let kills = 0, midway = 0; const seed = Number(process.env.TICK_SEED ?? Date.now() % 1e6); let x = seed; const rnd = m => (x = (x * 48271) % 2147483647) % m; t.diagnostic(`seed ${seed}`);
  for (let round = 0; round < 12; round++) { const ps = [0, 1, 2].map(() => proc(t, 'worker', args)); await Promise.all(ps.map(p => p.ready)); ps.forEach(p => p.go());
    await Promise.all(ps.map(async p => { await sleep(rnd(60)); p.p.kill('SIGKILL'); if ((await p.done).signal === 'SIGKILL') kills++; })); if (n(w.store, 'SELECT count(*) n FROM operations WHERE lease_until>0 AND state IN (\'reserved\',\'prepared\',\'unknown\')')) midway++; healthy(w); }
  const last = await run(t, 'worker', {...args, idle: 60}); assert.equal(last.code, 0); healthy(w); t.diagnostic(`${kills} SIGKILLs; ${midway}/12 rounds left an operation mid-flight; ${last.out[0].done} finished by the last worker`);
  assert.ok(kills >= 30 && midway > 0); assert.equal(n(w.store, "SELECT count(*) n FROM operations WHERE state='confirmed'"), N); assert.equal(n(w.store, 'SELECT count(*) n FROM vouchers'), N); assert.equal(n(w.chain, 'SELECT count(*) n FROM txs'), N); assert.equal(w.store.outstanding('cafe'), BigInt(N * 5000));
});
