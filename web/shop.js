// The shop's phone. It gives vouchers, accepts them, and pays every fee. Whether a voucher was paid is
// read from testnet, never from the customer's screen.
import { MIN_COIN, deliver, extendedHex, issueVoucher, pickCoin, readVoucher, requestRedemption, whatHappened } from './lib/phones/till.js';
import { decodeCode, encodeCode } from './lib/phones/links.js';
import { bytesToHex } from './lib/protocol/bytes.js';
import { outpointKey } from './lib/protocol/tx.js';
import { codeFor, crypto, during, el, linkTo, money, net, notKept, openStore, say, shortKey, takeHash, txLink, whileVisible } from './phone.js';

const db = openStore('tick-shop-v1', { given: [], asks: [] }, () => render()), { keys, keeps } = db;
const main = document.querySelector('main');
const AMOUNTS = [500, 1000, 2500, 5000];
let view = 'home', coins = null, showing = '', cents = 2500, watching = null;
const show = (...cards) => { main.replaceChildren(...cards.flat().filter(Boolean)); };
const button = (label, run, attrs = {}) => el('button', { class: 'primary', type: 'button', onclick: run, ...attrs }, label);
const home = (label = 'Back to the till') => el('button', { class: 'ghost wide', type: 'button', onclick: () => { view = 'home'; watching = null; render(true); void look(); } }, label);
/** Coins promised to a voucher being sent or to a customer who has not answered yet. */
const held = () => new Set([...db.state.asks.filter((a) => a.state === 'waiting'), ...db.state.given.filter((g) => g.state === 'sending')].map((x) => x.coin));
/** Changes one saved voucher (`given`) or request (`asks`), if it is still there. */
const mark = (list, test, changes) => db.change((s) => { const x = s[list].findLast(test); if (x) Object.assign(x, changes); });
const enough = () => (coins ?? []).some((c) => c.satoshis >= MIN_COIN);
async function freeCoin() {
  coins = await net.utxos(keys.address);
  return pickCoin(coins, held());
}

function render(force = false) {
  const { given, asks } = db.state, now = JSON.stringify([coins === null, enough(), given, asks, keeps()]);
  if (view !== 'home' || (!force && now === showing)) return;
  showing = now;
  const out = given.filter((g) => g.state === 'given' || g.state === 'moved'), total = out.reduce((n, g) => n + g.cents, 0);
  // One line per voucher. Those given from another phone with the same key appear once they are used here.
  const words = { sending: 'Sending', given: 'Not used yet', moved: 'Passed on, not used yet', used: 'Used', refused: 'Not sent' };
  const log = [...given, ...asks.filter((a) => a.state === 'redeemed' && !given.some((g) => g.id === a.id)).map((a) => ({ ...a, state: 'used' }))].sort((x, y) => y.when - x.when).slice(0, 12);
  if (coins !== null && !enough()) return show(!keeps() && notKept(), el('section', { class: 'card center', 'data-need': 'coins' }, el('h2', {}, 'First, load the till'), el('p', { class: 'hint' }, 'The shop pays the network fees with free test coins. 20,000 satoshis are plenty.'), el('p', {}, el('a', { href: 'https://bsvfaucet.com/', target: '_blank', rel: 'noreferrer' }, 'Get test coins'), ' and send them to this address:'), el('p', { class: 'mono', id: 'address' }, keys.address), codeFor(keys.address, 'Address of the till', 'Copy address'),
    button('Check again', (e) => during(e.currentTarget, 'Checking…', look), { 'data-do': 'check' })));
  return show(
    !keeps() && notKept(),
    el('section', { class: 'card center' }, el('h2', {}, 'Scan the customer\'s code'), el('p', { class: 'hint' }, 'Use this phone\'s camera app. It works the same for giving a voucher and for taking one.'), el('details', { open: given.length === 0 }, el('summary', {}, 'The customer has no wallet yet'), el('p', { class: 'hint' }, 'Let them scan this. It opens their wallet.'), codeFor(new URL('./wallet.html', location.href).href, 'Opens the wallet'))),
    log.length > 0 && el('section', { class: 'card' }, el('div', { class: 'card-head' }, el('h2', {}, 'Not used yet'), el('strong', { id: 'outstanding' }, money(total))), el('ul', { class: 'log' }, log.map((g) => el('li', {}, el('span', {}, money(g.cents)), el('span', { class: 'muted' }, words[g.state]), g.state === 'sending' && el('button', { class: 'ghost', type: 'button', onclick: (e) => during(e.currentTarget, 'Sending…', () => sendGiven(g.id)) }, 'Try again'))))),
  );
}
const working = (text) => { view = 'working'; show(el('section', { class: 'card center' }, el('p', { class: 'muted' }, text))); };
const result = (kind, mark, title, text, ...more) => { view = 'result'; show(el('section', { class: `card center ${kind}`, 'data-result': kind }, el('p', { class: `mark ${kind === 'ok' ? 'ok' : 'bad'}` }, mark), el('h2', {}, title), el('p', {}, text), ...more, home())); };

// --- giving a voucher
function drawGive(customer) {
  view = 'give';
  const give = button('', (e) => during(e.currentTarget, 'Sending…', () => giveVoucher(customer)), { 'data-do': 'give' });
  const pick = el('div', { class: 'amounts', role: 'radiogroup', 'aria-label': 'Amount' });
  const draw = () => { give.textContent = `Give a ${money(cents)} voucher`; pick.replaceChildren(...AMOUNTS.map((a) => el('button', { type: 'button', role: 'radio', 'aria-checked': String(a === cents), onclick: () => { cents = a; draw(); } }, `$${a / 100}`))); };
  draw();
  show(el('section', { class: 'card center' }, el('h2', {}, 'New voucher'), el('p', { class: 'hint' }, `For customer ${shortKey(bytesToHex(customer))}`), pick, give, home('Cancel')));
}
async function giveVoucher(customer) {
  let id;
  try {
    const coin = await freeCoin();
    if (!coin) return result('problem', '!', 'The till has no free test coins', 'Load the till first, or finish the vouchers that are waiting.');
    const parts = coins.length < 3 && coin.satoshis > 8_000 ? 4 : 1; // several coins let several customers be served at once
    const b = issueVoucher({ crypto, shop: keys, coin, customer, cents, parts });
    // Saved before it is sent. Trying again sends these same bytes, so it can never make a second voucher.
    id = b.voucherId;
    db.change((s) => { s.given.push({ id, cents, coin: outpointKey(coin), txid: b.tx.txid, hex: extendedHex(b), state: 'sending', when: Date.now() }); });
  } catch (e) { return result('problem', '!', 'Not sent', say(e)); }
  return sendGiven(id);
}
async function sendGiven(id) {
  const g = db.state.given.find((x) => x.id === id), r = await deliver(net, g.txid, g.hex);
  if (r.verdict !== 'undecided') mark('given', (x) => x.id === id, { state: r.verdict === 'accepted' ? 'given' : 'refused', hex: undefined });
  if (r.verdict === 'accepted') return result('ok', '✓', `${money(g.cents)} voucher sent`, 'It appears on the customer\'s phone within a few seconds.', txLink(g.txid));
  if (r.verdict === 'refused') return result('problem', '!', 'Not sent', 'The network refused it and no voucher exists. Try again.');
  return result('problem', '!', 'No answer from the network yet', 'Do not make a new voucher. Tap "Try again" next to it at the till: that sends the same one.');
}

// --- taking a voucher
async function take(at) {
  working('Checking the voucher…');
  try {
    const voucher = await readVoucher({ crypto, net, at, shop: keys.publicKey }), now = await whatHappened({ crypto, net, voucher });
    if (now.state !== 'waiting') return result('problem', '✗', 'Do not accept', 'This voucher was already used or moved to someone else.', txLink(now.txid));
    const open = db.state.asks.find((a) => a.id === voucher.id && a.state === 'waiting');
    if (open) return drawAsk(open, voucher);
    view = 'take';
    return show(el('section', { class: 'card center' }, el('p', { class: 'mark ok' }, '✓'), el('h2', {}, `${money(voucher.voucher.cents)} voucher`), el('p', {}, 'It is yours and has not been used.'), button('Accept it', (e) => during(e.currentTarget, 'Preparing…', () => accept(voucher)), { 'data-do': 'accept' }), home('Cancel')));
  } catch (e) { return result('problem', '✗', 'Do not accept', say(e)); }
}
async function accept(voucher) {
  try {
    const coin = await freeCoin();
    if (!coin) return result('problem', '!', 'The till has no free test coins', 'Load the till first, or finish the vouchers that are waiting.');
    const request = requestRedemption({ crypto, shop: keys, voucher, coin });
    const a = { id: voucher.id, at: voucher.at, cents: voucher.voucher.cents, coin: outpointKey(coin), code: encodeCode({ kind: 'request', request }), state: 'waiting', when: Date.now() };
    db.change((s) => { s.asks.push(a); });
    return drawAsk(a, voucher);
  } catch (e) { return result('problem', '!', 'Not ready', say(e)); }
}
function drawAsk(a, voucher) {
  view = 'ask'; watching = { a, voucher };
  show(el('section', { class: 'card center' }, el('h2', {}, `Now the customer approves ${money(a.cents)}`), el('p', { class: 'hint' }, 'Let them scan this with their camera.'), codeFor(linkTo('./wallet.html', a.code), 'Request for the customer'), el('p', { class: 'waiting', role: 'status' }, 'Waiting for the customer… Do not hand anything over yet.'),
    el('button', { class: 'ghost wide', type: 'button', onclick: () => { mark('asks', (x) => x.code === a.code, { state: 'withdrawn' }); watching = null; view = 'home'; render(true); } }, 'Cancel')));
}
async function watch() {
  if (!watching) return;
  const { a, voucher } = watching, now = await whatHappened({ crypto, net, voucher });
  if (now.state === 'waiting' || watching?.a !== a) return;
  mark('asks', (x) => x.code === a.code, { state: now.state, txid: now.txid, when: Date.now() });
  mark('given', (x) => x.id === a.id, { state: now.state === 'redeemed' ? 'used' : 'moved' });
  watching = null;
  if (now.state === 'redeemed') result('ok', '✓', `${money(a.cents)} paid`, 'Testnet has accepted it. It is final once it is in a block, usually within 20 minutes.', txLink(now.txid));
  else result('problem', '✗', 'Not paid', 'The customer moved this voucher away instead of using it. Do not hand anything over.', txLink(now.txid));
}
let turn = 0;
/** At the till: refresh the coins and look at one outstanding voucher per round. */
async function look() {
  if (view !== 'home') return;
  const list = await net.utxos(keys.address);
  if (view !== 'home') return;
  coins = list;
  render();
  const out = db.state.given.filter((g) => g.state === 'given'), g = out[turn++ % (out.length || 1)];
  if (!g || !(await net.spentBy(g.txid, 0))) return;
  const now = await whatHappened({ crypto, net, voucher: await readVoucher({ crypto, net, at: { txid: g.txid, vout: 0 }, shop: keys.publicKey }) });
  if (now.state === 'waiting') return;
  mark('given', (x) => x.id === g.id, { state: now.state === 'redeemed' ? 'used' : 'moved' }); // passed on to someone else: the shop still owes it
  mark('asks', (a) => a.id === g.id && (a.state === 'waiting' || a.state === 'withdrawn'), { state: now.state, txid: now.txid, when: Date.now() });
  render();
}
function open(hash) {
  let code = null;
  try { code = hash ? decodeCode(hash) : null; } catch (e) { return result('problem', '!', 'Not a Tick code', say(e)); }
  if (code?.kind === 'customer') return drawGive(code.key);
  if (code?.kind === 'voucher') return void take(code.at);
  view = 'home';
  return render(true);
}
window.addEventListener('hashchange', () => { if (location.hash) open(takeHash()); });
open(takeHash());
whileVisible(5_000, look);
whileVisible(2_000, watch);
