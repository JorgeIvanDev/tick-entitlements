import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Store} from '../../core/store.mjs';
import {SimChain, simBuilder} from '../../sim/chain.mjs';
import {workOnce} from '../../core/worker.mjs';
export const terms = 'a'.repeat(64);
export function dirFor(t) { const d = mkdtempSync(join(tmpdir(), 'tick-')); t.after(() => rmSync(d, {recursive: true, force: true})); return d; }
export function world(t, opts = {}) {
  const dir = dirFor(t), path = join(dir, 'ledger.db'), chainPath = join(dir, 'chain.db');
  const store = new Store(path, {network: 'simulation', ...opts}), chain = new SimChain(chainPath), keys = {};
  t.after(() => { store.close(); chain.close(); });
  for (const [id, role] of [['cafe', 'merchant'], ['gym', 'merchant'], ['alice', 'holder'], ['bob', 'holder'], ['eve', 'holder']]) {
    const k = generateKeyPairSync('ed25519'); keys[id] = k.privateKey; store.addPrincipal(id, role, k.publicKey.export({type: 'spki', format: 'pem'}));
  }
  store.bindPaymentAccount('testpay', 'acct_cafe', 'cafe'); store.bindPaymentAccount('testpay', 'acct_gym', 'gym');
  const pay = (paymentId, cents = 5000, account = 'acct_cafe') => store.recordPayment({provider: 'testpay', account, paymentId, cents, currency: 'USD'}).identity;
  const issueReq = (n, over = {}) => ({voucherId: `v${n}`, owner: 'alice', cents: 5000, termsHash: terms, paymentIdentity: pay(`p${n}`), ...over});
  const work = (o = {}) => workOnce({store, chain, builder: simBuilder, worker: 'local', ...o});
  const drain = async () => { let r, n = 0; while ((r = await work())) { if (r.state === 'retry') throw Error(r.error); if (++n > 1000) throw Error('no progress'); } };
  const issued = async n => { store.reserveIssue('cafe', `issue-${n}`, issueReq(n)); await drain(); return store.voucher(`v${n}`); };
  return {dir, path, chainPath, store, chain, keys, pay, issueReq, work, drain, issued};
}
const child = fileURLToPath(new URL('./child.mjs', import.meta.url));
/** Spawn a separate OS process. `go()` releases its barrier; `done` resolves to {code, signal, out}. */
export function proc(t, mode, args) {
  const p = spawn(process.execPath, ['--no-warnings', child, mode, JSON.stringify(args)], {stdio: ['pipe', 'pipe', 'pipe']});
  t.after(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); });
  let out = '', err = '', wake; const lines = () => out.split('\n').filter(Boolean);
  const ready = new Promise((ok, no) => { wake = () => lines()[0] === 'ready' && ok(); p.on('exit', () => no(Error('exited before ready: ' + err))); });
  ready.catch(() => {});
  p.stdout.on('data', d => { out += d; wake(); }); p.stderr.on('data', d => { err += d; }); p.stdin.on('error', () => {});
  const done = new Promise(ok => p.on('close', (code, signal) => ok({code, signal, err, out: lines().slice(1).map(l => JSON.parse(l))})));
  return {p, ready, done, go: () => p.stdin.write('go\n'), lines};
}
/** Start every process at one barrier; return results plus proof of overlapping execution. */
export async function race(t, specs) {
  const ps = specs.map(([m, a]) => proc(t, m, a)); await Promise.all(ps.map(p => p.ready)); ps.forEach(p => p.go());
  const rs = await Promise.all(ps.map(p => p.done));
  for (const r of rs) if (r.code !== 0) throw Error(`child failed: ${r.err}`);
  const res = rs.map(r => r.out.at(-1));
  // CLOCK_MONOTONIC is shared by all processes on the host, so these windows are comparable.
  const overlap = Math.min(...res.map(r => r.end)) - Math.max(...res.map(r => r.start));
  return {res, overlap, pids: new Set(res.map(r => r.pid))};
}
