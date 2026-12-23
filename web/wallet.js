// The customer's phone. It holds vouchers and approves their use. It needs no coins: the shop pays.
import { approveRedemption, deliver, extendedHex, findVouchers, readVoucher, whatHappened } from './lib/phones/till.js';
import { decodeCode, encodeCode } from './lib/phones/links.js';
import { bytesToHex } from './lib/protocol/bytes.js';
import { codeFor, crypto, during, el, linkTo, money, net, notKept, openStore, say, shortKey, takeHash, txLink, whileVisible } from './phone.js';

const db = openStore('tick-wallet-v1', { vouchers: [], looked: [] }, () => { if (view === 'home') render(); }), { keys, keeps } = db;
const main = document.querySelector('main');
let view = 'home', using = null, request = null, showing = '';
const show = (...cards) => { main.replaceChildren(...cards.flat().filter(Boolean)); };
const find = (id) => db.state.vouchers.find((v) => v.id === id);
const mark = (id, changes) => db.change((s) => Object.assign(s.vouchers.find((v) => v.id === id), changes));
const shopName = (v) => `Test shop ${shortKey(v.shop)}`;
const ticket = (v, ...more) => el('div', { class: `ticket ${v.state}`, 'data-voucher': v.id }, el('p', { class: 'amount' }, money(v.cents)), el('p', { class: 'from' }, shopName(v)), ...more);
const back = (label = 'Back') => el('button', { class: 'ghost wide', type: 'button', onclick: () => go('home') }, label);

function go(next, voucher = null) { view = next; using = voucher; if (next !== 'approve') request = null; render(true); }
function render(force = false) {
  const now = JSON.stringify([view, using, db.state.vouchers, Boolean(request), keeps()]);
  if (!force && now === showing) return; // do not redraw a code that someone is scanning
  showing = now;
  if (view === 'use') return drawUse(find(using));
  if (view === 'approve') return drawApprove();
  const ready = db.state.vouchers.filter((v) => v.state === 'ready' || v.state === 'sending'), past = db.state.vouchers.filter((v) => !ready.includes(v));
  const code = codeFor(linkTo('./shop.html', encodeCode({ kind: 'customer', key: keys.publicKey })), 'My code');
  show(
    !keeps() && notKept(),
    ready.map((v) => ticket(v, v.state === 'sending'
      ? el('button', { class: 'primary', type: 'button', onclick: (e) => during(e.currentTarget, 'Sending…', () => finish(v.id)) }, 'Finish using it')
      : el('button', { class: 'primary', type: 'button', onclick: () => go('use', v.id) }, 'Use it'))),
    el('section', { class: 'card center' }, el('h2', {}, ready.length ? 'Get another voucher' : 'Show this to the shop'), el('p', { class: 'hint' }, 'The shop scans it with the camera and sends you a voucher. It appears here by itself.'), code),
    past.length > 0 && el('section', { class: 'card' }, el('h2', {}, 'Past vouchers'), el('ul', { class: 'log' }, past.map((v) => el('li', {}, el('span', {}, money(v.cents)), el('span', { class: 'muted' }, v.state === 'used' ? 'Used' : 'No longer yours'))))),
  );
}
function drawUse(v) {
  if (!v || v.state !== 'ready') return go('home');
  show(el('section', { class: 'card center' }, el('h2', {}, `Use ${money(v.cents)}`), el('ol', { class: 'how' }, el('li', {}, 'Let the shop scan this code.'), el('li', {}, 'The shop\'s phone then shows a code. Scan it with your camera and approve.')),
    codeFor(linkTo('./shop.html', encodeCode({ kind: 'voucher', at: v.at })), 'Voucher code'), back('Not now')));
}
const problem = (title, text, ...more) => show(el('section', { class: 'card center', 'data-result': 'problem' }, el('p', { class: 'mark bad' }, '!'), el('h2', {}, title), el('p', {}, text), ...more, back('My vouchers')));
function drawApprove() {
  const v = find(using);
  show(el('section', { class: 'card center' }, el('h2', {}, `Use your ${money(v.cents)} voucher now?`), ticket(v), el('p', {}, 'Approve only if you are at the shop. You cannot undo this.'),
    el('button', { class: 'primary', type: 'button', 'data-do': 'approve', onclick: (e) => during(e.currentTarget, 'Approving…', () => approve(v)) }, 'Approve'), back('Not now')));
}
async function approve(v) {
  try {
    const voucher = await readVoucher({ crypto, net, at: v.at });
    const signed = await approveRedemption({ crypto, net, customer: keys, voucher, request });
    // Saved before it is sent, so that a lost connection can be repaired with the same bytes.
    mark(v.id, { state: 'sending', hex: extendedHex(signed), txid: signed.tx.txid });
  } catch (e) { return problem('Not approved', say(e)); }
  return finish(v.id);
}
async function finish(id) {
  view = 'working';
  const { hex, txid, cents } = find(id), r = await deliver(net, txid, hex);
  if (r.verdict === 'undecided') return problem('Not finished yet', 'The network has not answered. Your approval is saved. Open your vouchers and tap "Finish using it".');
  mark(id, r.verdict === 'accepted' ? { state: 'used', hex: undefined } : { state: 'ready', hex: undefined, txid: undefined });
  if (r.verdict === 'refused') return problem('Not used', 'The shop withdrew this request, or the voucher was already used. If you still see it in your vouchers, ask the shop to scan it again.');
  return show(el('section', { class: 'card center ok', 'data-result': 'used' }, el('p', { class: 'mark ok' }, '✓'), el('h2', {}, `${money(cents)} used`), el('p', {}, 'The shop\'s own phone now shows it as paid.'), txLink(txid), back('My vouchers')));
}
async function refresh() {
  const { found, looked } = await findVouchers({ crypto, net, customer: keys, address: keys.address, known: new Set(db.state.looked) });
  if (looked.length) db.change((s) => {
    for (const h of found) if (!s.vouchers.some((v) => v.id === h.id)) s.vouchers.unshift({ id: h.id, at: h.at, cents: h.voucher.cents, shop: bytesToHex(h.voucher.merchantPubKey), state: 'ready' });
    s.looked = [...new Set([...s.looked, ...looked])];
  });
  if (view === 'home') render();
}
let turn = 0;
/** One ready voucher per round: has it been used from another phone or browser with the same key? */
async function check() {
  const ready = db.state.vouchers.filter((v) => v.state === 'ready'), v = view === 'use' ? find(using) : ready[turn++ % (ready.length || 1)];
  if (!v || v.state !== 'ready') return;
  const r = await whatHappened({ crypto, net, voucher: await readVoucher({ crypto, net, at: v.at }) });
  if (r.state === 'waiting' || find(v.id).state !== 'ready') return;
  mark(v.id, { state: r.state === 'redeemed' ? 'used' : 'gone' });
  if (view === 'home' || view === 'use') go('home');
}
async function open(hash) {
  if (!hash) return go('home');
  let code;
  try { code = decodeCode(hash); } catch (e) { return problem('Not a Tick code', say(e)); }
  if (code?.kind !== 'request') return go('home');
  view = 'working';
  show(el('section', { class: 'card center' }, el('p', { class: 'muted' }, 'Reading the shop\'s request…')));
  const id = bytesToHex(code.request.voucherId);
  if (!find(id)) await refresh().catch(() => {});
  const v = find(id);
  if (!v) return problem('No such voucher here', 'This wallet does not hold that voucher. If you opened your wallet in another browser, open this link there.');
  if (v.state === 'used') return problem('Already used', `This ${money(v.cents)} voucher has been used.`);
  if (v.state !== 'ready') return go('home');
  request = code.request;
  return go('approve', id);
}
window.addEventListener('hashchange', () => { if (location.hash) void open(takeHash()); });
void open(takeHash());
whileVisible(4_000, refresh);
whileVisible(9_000, check);
