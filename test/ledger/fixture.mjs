import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { C, P, buildSigned, fundingTx, key } from '../core/fixtures.mjs'; import { Store, workOnce } from '../../dist/ledger/index.js'; import { SimChain } from '../../sim/chain.mjs';
export { C, P, buildSigned, fundingTx, key };
export const hex = P.bytesToHex, pub = (k) => hex(k.pub), terms = hex(P.termsDigestOf(C, 'Cafe voucher terms')), V = 'unused';
export const dirFor = (t) => { const d = mkdtempSync(join(tmpdir(), 'tick-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const at = (s) => { const [txid, vout] = s.split(':'); return { txid, vout: Number(vout) }; };
/** Real, fully signed TICK1 transactions. Every call uses its own funding transaction. */
export const sign = {
  issue({ merchant, owner, voucherId, cents = 5000, termsHash = terms, funding = fundingTx(merchant, 1), change = 9000n }) {
    const anchor = { txid: funding.txid, vout: 0 }, v = P.signVoucherTerms(C, merchant.priv, { network: 'test', voucherId: P.hexToBytes(voucherId), merchantPubKey: merchant.pub, cents, currency: 'USD', termsDigest: P.hexToBytes(termsHash), anchor });
    const tx = buildSigned({ inputs: [{ prevout: anchor, spent: funding.outputs[0], signer: merchant, kind: 'p2pkh' }], outputs: [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(owner.pub, P.encodeVoucherFields(v)) }, { satoshis: change, lockingScript: P.buildP2PKH(merchant.pkh) }] });
    return { tx, sources: [funding.raw] };
  },
  spend({ owner, from, parent, outputs, payer, funding = fundingTx(payer, 1), change = 9000n }) {
    const p = P.parseTx(Uint8Array.from(parent), C.sha256), o = at(from);
    const tx = buildSigned({ inputs: [{ prevout: o, spent: p.outputs[o.vout], signer: owner, kind: 'voucher' }, { prevout: { txid: funding.txid, vout: 0 }, spent: funding.outputs[0], signer: payer, kind: 'p2pkh' }], outputs: [...outputs(P.parseVoucherLockingScript(p.outputs[o.vout].lockingScript).fields, o), { satoshis: change, lockingScript: P.buildP2PKH(payer.pkh) }] });
    return { tx, sources: [funding.raw] };
  },
  /** Spends `funding` output 0 (and any `extra` funding transactions) back to its owner. */
  release: ({ owner, funding, extra = [], change = 9000n, outputs = [{ satoshis: change, lockingScript: P.buildP2PKH(owner.pkh) }] }) => ({ tx: buildSigned({ inputs: [funding, ...extra].map((f) => ({ prevout: { txid: f.txid, vout: 0 }, spent: f.outputs[0], signer: owner, kind: 'p2pkh' })), outputs }), sources: [funding, ...extra].map((f) => f.raw) }),
  transfer: (a) => sign.spend({ ...a, outputs: (f) => [{ satoshis: 1n, lockingScript: P.buildVoucherLockingScript(a.to.pub, a.fields?.(f) ?? f) }] }),
  redeem: (a) => sign.spend({ ...a, outputs: (f, o) => { const r = P.signRedemption(C, a.payer.priv, f[2], o); return [{ satoshis: 0n, lockingScript: P.buildRedemptionMarker(f[2], r.redeemerPubKey, r.signature) }]; } }),
};
export function world(t, opts = {}, chainOpts = {}) {
  const dir = dirFor(t), path = join(dir, 'ledger.db'), chainPath = join(dir, 'chain.db'), store = new Store(path, { network: 'simulation', ...opts }), chain = new SimChain(chainPath, chainOpts);
  t.after(() => { store.close(); chain.close(); });
  const k = { cafe: key(), gym: key(), alice: key(), bob: key(), eve: key() };
  store.addMerchantKey('cafe', pub(k.cafe)); store.addMerchantKey('gym', pub(k.gym)); store.bindPaymentAccount('testpay', 'acct_cafe', 'cafe'); store.bindPaymentAccount('testpay', 'acct_gym', 'gym');
  const pay = (paymentId, cents = 5000, account = 'acct_cafe') => store.recordPayment({ provider: 'testpay', account, paymentId: String(paymentId), cents, currency: 'USD' }).identity;
  const req = (n, over = {}) => ({ owner: pub(k.alice), cents: 5000, termsHash: terms, paymentIdentity: pay(`p${n}`), ...over });
  const fund = (s) => { for (const raw of s.sources) chain.fund(raw); return s; }, submit = async (op, s) => store.submit(op.id, s.tx.raw, fund(s).sources, chain);
  const prepare = async (n) => { const { operation: o } = store.reserveIssue('cafe', `issue-${n}`, req(n)); return submit(o, sign.issue({ merchant: k.cafe, owner: k.alice, voucherId: o.voucher_id })); };
  const work = (o = {}) => workOnce({ store, chain, worker: 'local', ...o });
  const drain = async () => { let r, n = 0; while ((r = await work())) { if (r.state === 'retry') throw Error(r.error); if (++n > 2000) throw Error('no progress'); } };
  const issued = async (n) => { const o = await prepare(n); await drain(); return store.voucher(o.voucher_id); };
  const parentOf = (v) => store.db.prepare('SELECT candidate c FROM operations WHERE txid=?').get(v.outpoint.split(':')[0]).c;
  const who = (v) => Object.values(k).find((x) => pub(x) === v.owner);
  const mkTransfer = (v, to, over = {}) => sign.transfer({ owner: who(v), from: v.outpoint, parent: parentOf(v), to, payer: k.eve, ...over });
  const mkRedeem = (v, over = {}) => sign.redeem({ owner: who(v), from: v.outpoint, parent: parentOf(v), payer: k.cafe, ...over });
  const move = async (v, to, idem = `t-${v.outpoint}`) => { const { operation: o } = store.reserveTransfer(v.owner, idem, { voucherId: v.id, outpoint: v.outpoint, newOwner: pub(to) }); await submit(o, mkTransfer(v, to)); await drain(); return store.voucher(v.id); };
  const redeemOp = async (v, idem = 'redeem') => { const { operation: o } = store.reserveRedeem(v.owner, 'cafe', idem, { voucherId: v.id, outpoint: v.outpoint }); return submit(o, mkRedeem(v)); };
  /** Undo blocks until the one that settled operation `id` is gone. Their transactions wait to be mined again. */
  const undo = (id) => { const { height } = JSON.parse(store.operation(id).evidence); while (chain.headers.tipHeight() >= height) chain.reorgTip(); };
  return { undo, fund, dir, path, chainPath, store, chain, k, pay, req, submit, prepare, work, drain, issued, parentOf, mkTransfer, mkRedeem, move, redeemOp };
}
const child = fileURLToPath(new URL('./child.mjs', import.meta.url)); let seq = 0;
/** Spawn a separate OS process. `go()` releases its barrier. */
export function proc(t, mode, args) {
  const file = join(args.dir, `args-${process.pid}-${seq++}.json`); writeFileSync(file, JSON.stringify(args));
  const p = spawn(process.execPath, ['--no-warnings', child, mode, file], { stdio: ['pipe', 'pipe', 'pipe'] }); t.after(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); });
  let out = '', err = '', wake; const lines = () => out.split('\n').filter(Boolean);
  const ready = new Promise((ok, no) => { wake = () => lines()[0] === 'ready' && ok(); p.on('exit', () => no(Error('exited before ready: ' + err))); }); ready.catch(() => {});
  p.stdout.on('data', (d) => { out += d; wake(); }); p.stderr.on('data', (d) => { err += d; }); p.stdin.on('error', () => {});
  const done = new Promise((ok) => p.on('close', (code, signal) => ok({ code, signal, err, out: lines().slice(1).map((l) => JSON.parse(l)) })));
  return { p, ready, done, go: () => p.stdin.write('go\n'), lines };
}
/** Release every process from one barrier; report how long ALL of them were running at once. */
export async function race(t, specs) {
  const ps = specs.map(([m, a]) => proc(t, m, a)); await Promise.all(ps.map((p) => p.ready)); ps.forEach((p) => p.go()); const rs = await Promise.all(ps.map((p) => p.done));
  for (const r of rs) if (r.code !== 0) throw Error(`child failed: ${r.err}`);
  const res = rs.map((r) => r.out.at(-1)); return { res, pids: new Set(res.map((r) => r.pid)), overlap: Math.min(...res.map((r) => r.end)) - Math.max(...res.map((r) => r.start)) };
}
