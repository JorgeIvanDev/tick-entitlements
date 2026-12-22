// Entry point for every independent test process.
import {Store, Rejected, Fenced} from '../../core/store.mjs';
import {SimChain, simBuilder} from '../../sim/chain.mjs';
import {workOnce} from '../../core/worker.mjs';
import {createService} from '../../core/service.mjs';
const mode = process.argv[2], a = JSON.parse(process.argv[3]);
const now = () => Number(process.hrtime.bigint() / 1000n);           // microseconds, host-wide
const say = v => process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v)) + '\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const die = name => { if (a.killAt === name) process.kill(process.pid, 'SIGKILL'); };
const barrier = () => { say('ready'); return new Promise(r => process.stdin.once('data', r)); };
const open = () => new Store(a.path, {network: 'simulation', hook: die});
if (mode === 'coldopen') { await barrier(); const start = now(); const s = open(); s.close(); say({start, end: now(), pid: process.pid}); process.exit(0); }
const store = open();
if (mode === 'requests') {
  await barrier(); const start = now(), results = [];
  for (const [method, ...args] of a.calls) {
    try { const r = store[method](...args); results.push({id: r.operation.id, created: r.created}); }
    catch (e) { if (!(e instanceof Rejected)) throw e; results.push({rejected: e.message}); }
  }
  say({start, end: now(), pid: process.pid, results}); process.exit(0);
}
const chain = new SimChain(a.chainPath);
if (mode === 'worker') {
  await barrier(); const start = now(); let done = 0, claims = 0, idle = 0;
  while (idle < (a.idle ?? 20)) {
    const r = await workOnce({store, chain, builder: simBuilder, worker: `w${process.pid}`, ttlMs: a.ttlMs ?? 30_000, retryMs: 5, hook: die});
    if (!r) { idle++; await sleep(10); continue; }
    idle = 0; claims++; if (r.state === 'confirmed') done++;
  }
  say({start, end: now(), pid: process.pid, done, claims}); process.exit(0);
}
if (mode === 'stall') {   // claim, build, then wait: the parent suspends this process past its lease
  const op = store.claim(`stalled-${process.pid}`, a.ttlMs), c = simBuilder.build(op, store.requirements(op));
  await barrier();
  try { store.persist(op, c.rawTx, c.vout); say({outcome: 'persisted'}); } catch (e) { say({outcome: e instanceof Fenced ? 'fenced' : e.message}); }
  process.exit(0);
}
if (mode === 'server') {
  const s = createService({store, audience: 'tick-test'}); s.listen(0, '127.0.0.1', () => { say('ready'); say({port: s.address().port}); });
}
