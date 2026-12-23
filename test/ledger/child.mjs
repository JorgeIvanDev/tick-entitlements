// Entry point for every independent test process.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { Fenced, Rejected, Store, createService, workOnce } from '../../dist/ledger/index.js'; import { SimChain } from '../../sim/chain.mjs';
const mode = process.argv[2], a = JSON.parse(readFileSync(process.argv[3], 'utf8')), bytes = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
const now = () => Number(process.hrtime.bigint() / 1000n); // microseconds on the host-wide monotonic clock
const say = (v) => process.stdout.write((typeof v === 'string' ? v : JSON.stringify(v)) + '\n'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (name) => { if (a.killAt === name) process.kill(process.pid, 'SIGKILL'); }, barrier = () => { say('ready'); return new Promise((r) => process.stdin.once('data', r)); };
const ids = (a.voucherIds ?? []).slice(), open = () => new Store(a.path, { network: 'simulation', hook: die, minFeePerKb: a.minFeePerKb ?? 50, ...(a.voucherIds ? { voucherId: () => ids[0] } : {}) });
if (mode === 'coldopen') { await barrier(); const start = now(); open().close(); say({ start, end: now(), pid: process.pid }); process.exit(0); }
const store = open(), chain = a.chainPath ? new SimChain(a.chainPath, { minFee: BigInt(a.minFee ?? 0) }) : null;
if (mode === 'requests') {
  await barrier(); const start = now(), results = [];
  for (const [method, ...args] of a.calls) {
    try { const r = method === 'submit' || method === 'submitRelease' ? { operation: await store[method](args[0], bytes(args[1]), args[2].map(bytes), chain), created: true } : store[method](...args); results.push({ id: r.operation.id, txid: r.operation.txid, created: r.created }); }
    catch (e) { if (!(e instanceof Rejected)) throw e; results.push({ rejected: e.message }); }
    ids.shift();
  }
  say({ start, end: now(), pid: process.pid, results }); process.exit(0);
}
if (mode === 'worker') {
  // With `meet`, a worker keeps its first job until that many workers hold one: they are then inside their jobs at the same time.
  let met = false, waited = !a.meet; const holders = () => readdirSync(a.dir).filter((f) => f.startsWith('holds-')).length;
  const hook = (name) => { die(name); if (name !== 'claimed' || waited) return; waited = true; writeFileSync(join(a.dir, `holds-${process.pid}`), ''); for (const until = Date.now() + 15_000; !(met = holders() >= a.meet) && Date.now() < until;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); };
  await barrier(); const start = now(); let done = 0, idle = 0;
  while (idle < (a.idle ?? 20)) { const r = await workOnce({ store, chain, worker: `w${process.pid}`, ttlMs: a.ttlMs ?? 30_000, retryMs: 5, hook }); if (!r) { idle++; await sleep(10); continue; } idle = 0; if (r.state === 'confirmed') done++; }
  say({ start, end: now(), pid: process.pid, done, met }); process.exit(0);
}
if (mode === 'stall') { // claim, then wait: the parent suspends this process past its lease
  const op = store.claim(`stalled-${process.pid}`, a.ttlMs); await barrier();
  try { store.beginBroadcast(op); say({ outcome: 'continued' }); } catch (e) { say({ outcome: e instanceof Fenced ? 'fenced' : e.message }); } process.exit(0);
}
if (mode === 'server') { const s = createService({ store, chain, audience: 'tick-test' }); s.listen(0, '127.0.0.1', () => { say('ready'); say({ port: s.address().port }); }); }
