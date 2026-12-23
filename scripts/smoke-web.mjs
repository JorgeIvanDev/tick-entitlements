// Opens the built demo in headless Chrome at phone size, runs its self-test and saves a screenshot.
// No dependencies: Chrome is driven over its DevTools socket. LIVE_RELAY=1 uses the real relay code.
import { spawn } from 'node:child_process'; import { createServer } from 'node:http'; import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { extname, join, normalize } from 'node:path';
const web = new URL('../web/', import.meta.url).pathname, types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }, live = process.env.LIVE_RELAY === '1', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    if (!live) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"result":[],"error":""}'); }
    const name = u.pathname.slice(5); if (!/^(woc|tx-status)$/.test(name)) { res.writeHead(404); return res.end(); }
    req.query = Object.fromEntries(u.searchParams); res.status = (c) => { res.statusCode = c; return res; }; res.send = (b) => res.end(b); res.json = (b) => res.end(JSON.stringify(b)); return (await import(`../api/${name}.js`)).default(req, res);
  }
  try { const p = join(web, normalize(u.pathname === '/' ? '/index.html' : u.pathname)); const b = readFileSync(p); res.writeHead(200, { 'content-type': types[extname(p)] ?? 'application/octet-stream' }); res.end(b); } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${server.address().port}/`;
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'chrome-'))}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let code = 1;
try {
  const port = await new Promise((ok, no) => { let s = ''; chrome.stderr.on('data', (d) => { s += d; const m = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(s); if (m) ok(m[1]); }); setTimeout(() => no(Error('Chrome did not start: ' + s)), 30000); });
  const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'), ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let id = 0; const waiting = new Map(), errors = [], elsewhere = new Set(); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) waiting.get(d.id)?.(d); else if (d.method === 'Network.requestWillBeSent') { if (!d.params.request.url.startsWith(url) && !/^(data|about|blob):/.test(d.params.request.url)) elsewhere.add(d.params.request.url); } else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') errors.push(d.params.entry.text + ' ' + (d.params.entry.url ?? '')); };
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; waiting.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); }), js = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable'); await send('Network.enable'); await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await send('Page.navigate', { url });
  const until = async (e, what, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const v = await js(e); if (v) return v; } throw Error(`timed out waiting for ${what}`); };
  const balance = await until("/Merchant holds|Could not reach/.test(document.getElementById('fund')?.textContent ?? '') && document.getElementById('fund').textContent", 'the balance');
  if (!/^Merchant holds/.test(balance)) throw Error(balance);
  await js("document.getElementById('selftest').click()"); const result = await until("(/\\d+\\/\\d+ checks passed/.exec(document.getElementById('selftest-results').textContent) ?? [])[0]", 'the self-test'), [a, b] = result.match(/\d+/g).map(Number);
  const wide = await js('document.documentElement.scrollWidth > innerWidth'); mkdirSync('ci-out', { recursive: true }); const shot = await send('Page.captureScreenshot', { captureBeyondViewport: true, clip: { x: 0, y: 0, width: 390, height: await js('document.documentElement.scrollHeight'), scale: 1 } }); writeFileSync('ci-out/demo-phone.png', Buffer.from(shot.result.data, 'base64'));
  console.log(`demo in Chrome (${live ? 'live relay' : 'stub relay'}): ${balance.slice(0, 40)}...; self-test ${result}; sideways scroll: ${wide}; page errors: ${errors.length}; loaded from other servers: ${elsewhere.size}`); if (errors.length) console.log(errors.join('\n')); if (elsewhere.size) console.log([...elsewhere].join('\n')); if (a !== b) console.log(await js("document.getElementById('selftest-results').innerText"));
  code = a === b && a > 0 && !wide && !errors.length && !elsewhere.size ? 0 : 1;
} catch (e) { console.error(e.message); } finally { chrome.kill(); server.close(); process.exit(code); }
