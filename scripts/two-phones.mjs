// Plays the shop and the customer in Chrome as two phones that share nothing (separate storage), against
// a stand-in network. Each code is read from the page and its link opened on the other phone, as a camera
// would do. SDK_FILE: serve this file instead of the CDN copy of @bsv/sdk, for machines without the CDN.
import { spawn } from 'node:child_process'; import { createServer } from 'node:http'; import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { extname, join, normalize } from 'node:path';
import { FakeNet, P, C } from '../test/phones/net.mjs'; import { isAllowedWocPath, isTxHex, isTxid } from '../api/_guard.js'; import { decodeCode } from '../dist/phones/links.js';
const web = new URL('../web/', import.meta.url).pathname, types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), out = process.env.OUT ?? 'ci-out';
const net = new FakeNet(), requests = [];
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), parts = []; for await (const c of req) parts.push(c); const body = Buffer.concat(parts).toString(); requests.push(`${req.url} ${decodeURIComponent(u.search)} ${body}`);
  const send = (status, b) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof b === 'string' ? b : JSON.stringify(b)); };
  try {
    if (u.pathname === '/api/woc') {
      const p = u.searchParams.get('path') ?? ''; if (!isAllowedWocPath(p)) return send(400, { error: 'path not allowed' }); const [a, b, c] = p.split('/');
      if (a === 'address') return send(200, { result: (await net.utxos(b)).map((x) => ({ tx_hash: x.txid, tx_pos: x.vout, value: x.satoshis, height: x.height })), error: '' });
      if (c === 'hex') return net.txs.has(b) ? send(200, await net.rawTx(b)) : send(404, ''); const by = await net.spentBy(b, Number(c)); return by ? send(200, { txid: by, vin: 0, status: 'unconfirmed' }) : send(404, '');
    }
    if (u.pathname === '/api/broadcast') { const { rawTx } = JSON.parse(body); if (!isTxHex(rawTx)) return send(400, { error: 'bad' }); const r = await net.broadcastEf(rawTx); return send(r.ok ? 202 : 400, r.ok ? { txStatus: r.status } : { status: 465, detail: r.detail, txStatus: 'REJECTED' }); }
    if (u.pathname === '/api/tx-status') { const id = u.searchParams.get('txid'); return isTxid(id) ? send(200, await net.broadcastStatus(id)) : send(400, {}); }
    if (process.env.SDK_FILE && u.pathname === '/sdk.js') { res.writeHead(200, { 'content-type': types['.js'] }); return res.end(readFileSync(process.env.SDK_FILE)); }
    let b = readFileSync(join(web, normalize(u.pathname === '/' ? '/index.html' : u.pathname))); if (process.env.SDK_FILE && u.pathname.endsWith('.html')) b = b.toString().replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '').replace(/<script type="importmap">.*?<\/script>/, '<script type="importmap">{"imports":{"@bsv/sdk":"/sdk.js"}}</script>');
    res.writeHead(200, { 'content-type': types[extname(u.pathname)] ?? 'application/octet-stream' }); res.end(b);
  } catch (e) { send(e.code === 'ENOENT' ? 404 : 502, { error: e.message }); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${server.address().port}`;
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'chrome-'))}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let code = 1; const done = [];
try {
  const wsUrl = await new Promise((ok, no) => { let s = ''; chrome.stderr.on('data', (d) => { s += d; const m = /ws:\/\/127\.0\.0\.1:\d+\/\S+/.exec(s); if (m) ok(m[0]); }); setTimeout(() => no(Error('Chrome did not start: ' + s)), 30000); });
  const ws = new WebSocket(wsUrl); await new Promise((r) => { ws.onopen = r; }); let id = 0; const waiting = new Map(), errors = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { waiting.get(d.id)?.(d); waiting.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error' && !/status of (404|400)/.test(d.params.entry.text)) errors.push(`${d.params.entry.text} ${d.params.entry.url ?? ''}`); };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const n = ++id; waiting.set(n, (d) => (d.error ? no(Error(`${method}: ${d.error.message}`)) : ok(d.result))); ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })); });
  /** A phone, or with `context` another tab on the same phone. */
  const phone = async (name, context) => {
    const browserContextId = context ?? (await send('Target.createBrowserContext')).browserContextId, { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }), { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }), on = (m, p) => send(m, p, sessionId);
    for (const d of ['Runtime', 'Log', 'Page']) await on(`${d}.enable`); await on('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const js = async (e) => { const r = await on('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error(`${name}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); return r.result.value; };
    const until = async (what, e, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await js(e).catch(() => null); if (v) return v; } throw Error(`${name}: timed out waiting for ${what}. The page says: ${await js('document.querySelector("main").innerText')}`); };
    let shot = 0;
    return { js, until, tab: () => phone(`${name}-tab`, browserContextId), show: () => on('Page.bringToFront'), open: async (path) => { await on('Page.navigate', { url: 'about:blank' }); await on('Page.navigate', { url: path.startsWith('http') ? path : base + path }); await until('the page', 'document.readyState==="complete" && !/^Opening/.test(document.querySelector("main")?.innerText ?? "Opening")'); },
      press: async (sel) => { await until(`button ${sel}`, `!!document.querySelector(${JSON.stringify(sel)}) && !document.querySelector(${JSON.stringify(sel)}).disabled`); await js(`document.querySelector(${JSON.stringify(sel)}).click()`); },
      text: () => js('document.querySelector("main").innerText'), link: (label) => until(`code "${label}"`, `document.querySelector('.code:has(svg[aria-label=${JSON.stringify(label)}])')?.dataset.link`),
      picture: async (label) => { if (await js('document.documentElement.scrollWidth > innerWidth')) throw Error(`${name}: ${label} scrolls sideways`); const { data } = await on('Page.captureScreenshot', { captureBeyondViewport: true, clip: { x: 0, y: 0, width: 390, height: Math.max(844, await js('document.documentElement.scrollHeight')), scale: 1 } }); writeFileSync(join(out, `phone-${name}-${++shot}-${label}.png`), Buffer.from(data, 'base64')); } };
  };
  mkdirSync(out, { recursive: true }); const ok = (what, pass = true) => { if (!pass) throw Error(`failed: ${what}`); done.push(what); console.log(`PASS ${what}`); };
  const shop = await phone('shop'), customer = await phone('customer');
  await shop.open('/shop.html'); await shop.until('the request for coins', '!!document.querySelector("[data-need=coins]")'); await shop.picture('load-the-till'); const address = await shop.js('document.getElementById("address").textContent'); net.fund(P.decodeTestnetAddress(address, C.sha256), 50_000n); await shop.press('[data-do=check]'); await shop.until('the till to open', '!document.querySelector("[data-need=coins]")'); await shop.picture('till'); ok('the shop loads its till');
  await customer.open(await shop.link('Opens the wallet')); const mine = await customer.link('My code'); await customer.picture('my-code'); ok('the customer opens a wallet from the shop\'s code');
  await shop.open(mine); await shop.js('[...document.querySelectorAll("[role=radio]")].find((b) => b.textContent === "$10").click()'); await shop.picture('give'); await shop.press('[data-do=give]'); await shop.until('the voucher to be sent', '!!document.querySelector("[data-result=ok]")'); await shop.picture('sent'); ok('the shop gives a $10 voucher', /\$10\.00 voucher sent/.test(await shop.text()));
  await customer.until('the voucher to arrive', '!!document.querySelector("[data-voucher]")'); await customer.picture('voucher'); ok('it appears on the customer\'s phone by itself', /\$10\.00/.test(await customer.text()));
  await customer.press('[data-voucher] button'); const use = await customer.link('Voucher code'), { at } = decodeCode(new URL(use).hash); await customer.picture('use'); await shop.open(use); await shop.until('the check', '!!document.querySelector("[data-do=accept]")'); await shop.picture('real-voucher'); await shop.press('[data-do=accept]'); const request = await shop.link('Request for the customer'); await shop.picture('request'); ok('the shop recognises its own voucher and asks for approval');
  await sleep(2500); ok('nothing is paid until the customer approves', /Waiting for the customer/.test(await shop.text()) && (await net.spentBy(at.txid, at.vout)) === null);
  await customer.open(request); await customer.until('the approval', '!!document.querySelector("[data-do=approve]")'); await customer.picture('approve'); await customer.press('[data-do=approve]'); await customer.until('the result', '!!document.querySelector("[data-result=used]")'); await customer.picture('used');
  await shop.until('the payment', '!!document.querySelector("[data-result=ok]")'); await shop.picture('paid'); ok('the customer approves and the shop\'s own phone shows it paid', /\$10\.00 paid/.test(await shop.text()));
  await shop.open(use); await shop.until('the refusal', '!!document.querySelector("[data-result=problem]")'); await shop.picture('already-used'); ok('the same voucher code shown again is refused', /Do not accept/.test(await shop.text()) && /already used/.test(await shop.text()));
  await customer.open(request); await customer.until('the refusal', '!!document.querySelector("[data-result=problem]")'); ok('the same request opened again does nothing', /Already used/.test(await customer.text()));
  await customer.open('/wallet.html'); await customer.until('the list', '/Past vouchers/.test(document.querySelector("main").innerText)'); ok('the wallet remembers after a reload', /Used/.test(await customer.text()) && !(await customer.js('!!document.querySelector("[data-voucher]")')));
  await shop.open('/shop.html'); await shop.until('the log', '/Used/.test(document.querySelector("main").innerText)'); await shop.picture('till-after'); ok('the till shows nothing outstanding', (await shop.js('document.getElementById("outstanding").textContent')) === '$0.00');
  // Each scan opens a new tab, and older tabs stay open behind it.
  const second = await shop.tab(), third = await shop.tab(); for (const t of [second, third]) { await t.show(); await t.open(mine); await t.press('[data-do=give]'); await t.until('the voucher to be sent', '!!document.querySelector("[data-result=ok]")'); }
  await shop.show(); await shop.until('both new vouchers', 'document.getElementById("outstanding").textContent === "$50.00"'); await shop.js('dispatchEvent(new Event("visibilitychange"))'); await sleep(6000); const saved = await third.js('JSON.parse(localStorage.getItem("tick-shop-v1")).given.map((g) => g.state).join()'); ok('vouchers given in other tabs are not forgotten or overwritten', saved === 'used,given,given');
  await customer.until('both on the customer\'s phone', 'document.querySelectorAll("[data-voucher]").length === 2'); await customer.picture('two-vouchers'); ok('both arrive on the customer\'s phone');
  const stranger = await phone('stranger'); await stranger.open(request); await stranger.until('the refusal', '!!document.querySelector("[data-result=problem]")'); ok('a stranger who scans the request cannot approve it', /does not hold that voucher/.test(await stranger.text()));
  await shop.open('/shop.html#c=AAAA'); ok('a damaged code is refused', /Not a Tick code/.test(await shop.text()));
  const wifs = [await shop.js('JSON.parse(localStorage.getItem("tick-shop-v1")).key'), await customer.js('JSON.parse(localStorage.getItem("tick-wallet-v1")).key')], secrets = wifs.flatMap((w) => [w, P.bytesToHex(P.decodeTestnetWif(w, C.sha256))]), all = requests.join('\n'); ok(`no private key in any of ${requests.length} requests`, secrets.every((s) => s.length > 40 && !all.includes(s)));
  if (errors.length) throw Error(`page errors:\n${errors.join('\n')}`); console.log(`two phones in Chrome: ${done.length} checks passed, page errors: 0`); code = 0;
} catch (e) { console.error(`FAIL after "${done.at(-1) ?? 'start'}": ${e.message}`); } finally { chrome.kill(); server.close(); process.exit(code); }
