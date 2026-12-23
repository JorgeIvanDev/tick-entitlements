// Shared by the shop page and the wallet page: elements, codes, storage and the testnet connection.
// Keys are made in this browser, kept in its localStorage (testnet only) and never sent anywhere.
import { politeFetch } from './lib/chain/polite-fetch.js';
import { sdkCrypto } from './lib/chain/sdk-crypto.js';
import { TestnetKey } from './lib/chain/sdk.js';
import { TestnetClient } from './lib/chain/testnet.js';
import { Refused } from './lib/phones/till.js';
import { explorerTxUrl } from './lib/protocol/network.js';
import { encodeQr, qrPath } from './lib/qr/index.js';

document.documentElement.dataset.started = '1'; // boot.js stops watching
export const crypto = sdkCrypto;
export const net = new TestnetClient({ relay: '/api', fetch: politeFetch({ gapMs: 350, attempts: 4 }) });

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== undefined && c !== null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
export const money = (cents) => `$${(cents / 100).toFixed(2)}`;
export const shortKey = (hex) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;
export const txLink = (txid) => el('a', { href: explorerTxUrl(txid), target: '_blank', rel: 'noreferrer' }, 'See it on the testnet explorer');
/** What to tell the person. Only messages written for them are shown as they are. */
export const say = (e) => (e instanceof Refused || /^This code is damaged/.test(e?.message ?? '') ? e.message : 'Testnet could not be reached. Check your connection and try again.');

const SVG = 'http://www.w3.org/2000/svg';
/** A code for a phone camera, with a button that copies the same text. */
export function codeFor(text, label, copyLabel = 'Copy link') {
  const modules = encodeQr(text), size = modules.length + 8;
  const svg = document.createElementNS(SVG, 'svg'), path = document.createElementNS(SVG, 'path');
  for (const [k, v] of Object.entries({ viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' })) svg.setAttribute(k, v);
  path.setAttribute('d', qrPath(modules));
  svg.append(path);
  const copy = el('button', { class: 'ghost', type: 'button' }, copyLabel);
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = copyLabel; }, 1500); } catch { window.prompt('Copy this', text); }
  });
  return el('figure', { class: 'code', 'data-link': text }, svg, copy);
}
export const linkTo = (page, code) => `${new URL(page, location.href).href}#${code}`;

/**
 * This phone's saved data. Every scan opens a new tab, so several tabs share it: changes are made to the
 * newest saved copy, never to one remembered from earlier, and `onChange` runs when another tab saves.
 * Do not keep items across an `await`; look them up again by id.
 */
export function openStore(name, start, onChange) {
  const read = () => { try { const s = JSON.parse(localStorage.getItem(name) ?? 'null'); return s?.network === 'test' && typeof s.key === 'string' ? s : null; } catch { return null; } };
  let state = read() ?? { network: 'test', key: TestnetKey.generate().toWif(), ...start }, kept = true;
  const db = {
    get state() { return state; },
    change(edit) {
      state = read() ?? state;
      const result = edit(state);
      try { localStorage.setItem(name, JSON.stringify(state)); } catch { kept = false; }
      return result;
    },
    keeps: () => kept,
  };
  db.change(() => {});
  db.keys = TestnetKey.fromWif(state.key);
  window.addEventListener('storage', (e) => { if (e.key === name) { state = read() ?? state; onChange(); } });
  return db;
}
export const notKept = () => el('p', { class: 'note bad' }, 'This browser does not keep data (private mode?). Closing this page would lose the key and the vouchers.');

/** Repeats `job` while the page is visible. Failures are left to the next round. */
export function whileVisible(ms, job) {
  let busy = false;
  const tick = async () => { if (busy || document.hidden) return; busy = true; try { await job(); } catch { /* next time */ } finally { busy = false; } };
  document.addEventListener('visibilitychange', tick);
  void tick();
  return setInterval(tick, ms);
}
/** Disables a button and shows progress while `job` runs, so that a second tap does nothing. */
export async function during(button, text, job) {
  const before = button.textContent;
  button.disabled = true; button.textContent = text;
  try { return await job(); } finally { button.disabled = false; button.textContent = before; }
}
/** The code in this page's address, removed at once so that a reload does not repeat the scan. */
export function takeHash() {
  const h = location.hash;
  if (h) history.replaceState(null, '', location.pathname);
  return h;
}
