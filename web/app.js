// TICK Entitlements demo UI. Keys are generated here, kept in this browser's
// localStorage (testnet only), and never sent anywhere. All network traffic
// goes to this origin's /api relay (enforced by CSP), which only talks to the
// official BSV testnet broadcaster and WhatsOnChain testnet.
import { DemoRun, MIN_FUNDING, ROLES } from './lib/chain/demo-flow.js';
import { politeFetch } from './lib/chain/polite-fetch.js';
import { TestnetKey } from './lib/chain/sdk.js';
import { TestnetClient } from './lib/chain/testnet.js';
import { bytesToHex } from './lib/protocol/bytes.js';
import { explorerTxUrl } from './lib/protocol/network.js';
import { runSelfTest } from './selftest.js';

document.documentElement.dataset.started = '1'; // boot.js stops watching
document.getElementById('not-started')?.remove();
const STORE = 'tick-demo-keys-v1';
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== undefined && c !== null) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

const short = (hex, n = 10) => (hex.length > 2 * n ? `${hex.slice(0, n)}…${hex.slice(-6)}` : hex);
const link = (txid) => el('a', { href: explorerTxUrl(txid), target: '_blank', rel: 'noreferrer' }, short(txid, 12));

function loadKeys() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORE) ?? 'null');
  } catch {
    saved = null;
  }
  if (!saved || saved.network !== 'test' || !ROLES.every((r) => typeof saved.keys?.[r] === 'string')) {
    saved = { network: 'test', createdAt: new Date().toISOString(), keys: Object.fromEntries(ROLES.map((r) => [r, TestnetKey.generate().toWif()])) };
    try {
      localStorage.setItem(STORE, JSON.stringify(saved));
    } catch {
      /* storage unavailable: keys live for this page only */
    }
  }
  return Object.fromEntries(ROLES.map((r) => [r, TestnetKey.fromWif(saved.keys[r])]));
}

const ROLE_INFO = {
  merchant: 'issues and redeems; fund this one',
  sponsor: 'pays transfer fees',
  alice: 'first holder',
  bob: 'receives from alice',
  eve: 'attacker',
};

const keys = loadKeys();
const client = new TestnetClient({ relay: '/api', fetch: politeFetch({ gapMs: 350, attempts: 4 }) });
let run = null;
let balance = 0;

function roleOf(pubKey) {
  const hex = typeof pubKey === 'string' ? pubKey : bytesToHex(pubKey);
  return ROLES.find((r) => bytesToHex(keys[r].publicKey) === hex) ?? short(hex);
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const old = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = old), 1200);
  } catch {
    window.prompt('Copy this address', text);
  }
}

function renderRoles() {
  const box = $('roles');
  box.replaceChildren(
    ...ROLES.map((r) => {
      const btn = el('button', { class: 'ghost copy', type: 'button' }, 'Copy');
      btn.addEventListener('click', () => copy(keys[r].address, btn));
      return el('div', { class: 'role' }, el('div', {}, el('div', { class: 'name' }, r), el('div', { class: 'tag' }, ROLE_INFO[r])), el('div', { class: 'addr' }, keys[r].address), btn);
    }),
  );
}

async function refreshBalance() {
  const fund = $('fund');
  fund.replaceChildren(el('p', { class: 'muted' }, 'Checking merchant balance…'));
  try {
    const utxos = await client.utxos(keys.merchant.address);
    balance = utxos.reduce((s, u) => s + u.satoshis, 0);
    const largest = utxos.reduce((m, u) => Math.max(m, u.satoshis), 0);
    const ready = largest >= MIN_FUNDING;
    fund.replaceChildren(
      ready
        ? el('div', { class: 'have' }, `Merchant holds ${balance.toLocaleString()} testnet satoshis in ${utxos.length} output(s). Ready.`)
        : el(
            'div',
            { class: 'need' },
            `Merchant holds ${balance.toLocaleString()} sat. Send at least ${MIN_FUNDING.toLocaleString()} testnet satoshis (one payment) to the merchant address, e.g. from `,
            el('a', { href: 'https://bsvfaucet.com/', target: '_blank', rel: 'noreferrer' }, 'bsvfaucet.com'),
            ', then refresh.',
          ),
    );
    $('runAll').disabled = !ready;
  } catch (e) {
    fund.replaceChildren(el('div', { class: 'need' }, `Could not reach the testnet explorer via the relay: ${e.message}`));
  }
}

function renderSteps() {
  const ol = $('steps');
  ol.replaceChildren(
    ...(run?.records ?? []).map((r) => {
      const meta = [];
      if (r.txid) meta.push(el('div', {}, 'txid ', r.outcome === 'accepted' ? link(r.txid) : short(r.txid, 12)));
      if (r.finalStatus) meta.push(el('div', {}, `broadcaster: ${r.finalStatus}${r.broadcast && !r.broadcast.ok ? ` · ${r.broadcast.detail}` : ''}`));
      if (r.localScriptCheck !== undefined) meta.push(el('div', {}, `local SDK script check: ${r.localScriptCheck ? 'valid' : 'INVALID'}`));
      if (r.indexVerdict) meta.push(el('div', {}, `verifier: ${r.indexVerdict}`));
      return el(
        'li',
        { class: `step ${r.passed ? 'pass' : 'fail'}` },
        el('div', { class: 'title' }, el('span', {}, r.step), el('span', { class: `chip ${r.passed ? 'ok' : 'bad'}` }, r.passed ? 'PASS' : 'FAIL')),
        el('div', { class: 'note' }, el('span', { class: 'chip exp' }, `expect ${r.expectation}`), ' ', `${r.outcome}. ${r.note}`),
        meta.length ? el('div', { class: 'meta' }, meta) : null,
      );
    }),
  );
}

function renderVoucher(label, state) {
  if (!state) return null;
  const items = [el('li', {}, 'issued by merchant · ', link(state.genesis.txid), ` · $${(state.voucher.cents / 100).toFixed(2)}`)];
  for (const h of state.history) {
    const what = h.kind === 'transfer' ? `transferred to ${roleOf(h.nextOwnerPubKey)}` : h.kind === 'redeem' ? `redeemed (consent by ${roleOf(h.redeemerPubKey)})` : `burned (${h.burnReason})`;
    items.push(el('li', { class: h.kind === 'burn' ? 'burn' : '' }, `${what} · `, link(h.txid), h.confirmation.state === 'confirmed' ? ` · block ${h.confirmation.height}` : ' · unconfirmed'));
  }
  const ok = state.status === 'active' || state.status === 'redeemed';
  return el(
    'div',
    { class: 'voucher' },
    el('h3', {}, el('span', {}, `Voucher ${label}`), el('span', { class: `chip ${ok ? 'ok' : 'bad'}` }, state.status.toUpperCase())),
    el('div', { class: 'mono' }, `id ${state.voucherId}`),
    state.current ? el('div', { class: 'mono' }, `held by ${roleOf(state.current.ownerPubKey)} at ${short(state.current.outpoint.txid, 8)}:${state.current.outpoint.vout}`) : null,
    el('ol', { class: 'chain' }, items),
  );
}

function renderLineage(states) {
  const s = states ?? { A: run?.voucherA && run.index.lookup(run.voucherA.id), B: run?.voucherB && run.index.lookup(run.voucherB.id) };
  const nodes = [renderVoucher('A', s.A), renderVoucher('B', s.B)].filter(Boolean);
  $('lineage').replaceChildren(...(nodes.length ? nodes : [el('p', { class: 'muted' }, 'No voucher yet.')]));
}

async function runAll() {
  $('runAll').disabled = true;
  run = new DemoRun(keys, client, (line) => console.info(line));
  const step = async (fn) => {
    $('steps').append(el('li', { class: 'step' }, 'Working… waiting for the network. This can take a minute.'));
    try {
      return await fn();
    } finally {
      renderSteps(); // also clears the line above when a step stops with an error
      renderLineage();
    }
  };
  try {
    const prep = await step(() => run.prepare());
    if (prep.outcome === 'accepted') {
      const a = await step(() => run.issueA());
      const t = a.outcome === 'accepted' ? await step(() => run.transferAtoBob()) : null;
      if (t?.outcome === 'accepted') {
        await step(() => run.unauthorizedTransfer());
        await step(() => run.doubleSpend());
        await step(() => run.presentation());
        const r = await step(() => run.redeemA());
        if (r.outcome === 'accepted') await step(() => run.duplicateRedemption());
      }
      await new Promise((res) => setTimeout(res, 6000));
      const v = await run.verifyFromExplorer();
      renderSteps();
      renderLineage(v.states);
    }
  } catch (e) {
    $('steps').append(el('li', { class: 'step fail' }, `Stopped: ${e.message}`));
  } finally {
    $('download').disabled = !run?.records.length;
    $('reverify').disabled = !run?.voucherA;
    await refreshBalance();
  }
}

function downloadEvidence() {
  const evidence = {
    kind: 'tick-entitlements testnet run (browser)',
    network: 'test',
    generatedAt: new Date().toISOString(),
    page: location.origin,
    roles: Object.fromEntries(ROLES.map((r) => [r, { address: keys[r].address, publicKey: bytesToHex(keys[r].publicKey) }])),
    steps: run?.records ?? [],
    vouchers: { A: run?.voucherA && run.index.lookup(run.voucherA.id), B: run?.voucherB && run.index.lookup(run.voucherB.id) },
  };
  const json = JSON.stringify(evidence, (_k, v) => (v instanceof Uint8Array ? bytesToHex(v) : typeof v === 'bigint' ? v.toString() : v), 2);
  const a = el('a', { href: URL.createObjectURL(new Blob([json], { type: 'application/json' })), download: `tick-testnet-evidence-${Date.now()}.json` });
  document.body.append(a);
  a.click();
  a.remove();
}

async function selfTest() {
  const ul = $('selftest-results');
  ul.replaceChildren(el('li', {}, 'Running…'));
  const rows = [];
  await runSelfTest((name, ok, detail) => {
    rows.push(el('li', { class: ok ? 'ok' : 'bad' }, el('span', { class: 'ico' }, ok ? '✓' : '✗'), el('span', {}, name, detail ? ` — ${detail}` : '')));
    ul.replaceChildren(...rows);
  });
  const passed = rows.filter((r) => r.className === 'ok').length;
  ul.append(el('li', { class: passed === rows.length ? 'ok' : 'bad' }, el('span', { class: 'ico' }, '∑'), el('strong', {}, `${passed}/${rows.length} checks passed`)));
}

async function init() {
  try {
    const b = await (await fetch('./lib/build.json')).json();
    $('build').textContent = `build ${b.commit.slice(0, 12)} · @bsv/sdk ${b.sdkVersion} · ${b.builtAt}`;
  } catch {
    $('build').textContent = 'build info unavailable';
  }
  renderRoles();
  $('refresh').addEventListener('click', refreshBalance);
  $('runAll').addEventListener('click', runAll);
  $('selftest').addEventListener('click', selfTest);
  $('download').addEventListener('click', downloadEvidence);
  $('reverify').addEventListener('click', async () => {
    const v = await run.verifyFromExplorer();
    renderSteps();
    renderLineage(v.states);
  });
  await refreshBalance();
}

init();
