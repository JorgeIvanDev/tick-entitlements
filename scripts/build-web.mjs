// Builds the static demo into web/ after `tsc`:
//  - copies the compiled browser-safe modules (dist/protocol, qr, phones, chain without the server ledger) to web/lib
//  - generates fixtures.json with the dependency-free core signer (node:crypto),
//    which the in-browser self-test cross-checks against @bsv/sdk
//  - writes build.json, the import map (pinned @bsv/sdk + SRI when reachable) and a CSP
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'web');
const lib = join(web, 'lib');

rmSync(lib, { recursive: true, force: true });
mkdirSync(lib, { recursive: true });
for (const dir of ['protocol', 'chain', 'qr', 'phones']) {
  cpSync(join(root, 'dist', dir), join(lib, dir), { recursive: true, filter: (src) => !/\.d\.ts$|[\\/]ledger-(chain|run)\.js$/.test(src) });
}

// --- fixtures signed by the core (node:crypto), never by the SDK
const { nodeCrypto } = await import(pathToFileURL(join(root, 'dist/crypto/node.js')).href);
const P = await import(pathToFileURL(join(root, 'dist/protocol/index.js')).href);
const F = await import(pathToFileURL(join(root, 'test/core/fixtures.mjs')).href);
const w = F.world();
const g = F.issue(w, { owner: w.alice });
const t = F.transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
const forged = F.transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.eve, toPub: w.eve.pub, fields: g.fields });
const signer = F.key();
const msg = nodeCrypto.randomBytes(48);
const fixtures = {
  note: 'Generated at build time by the dependency-free core signer. Throwaway keys; no value.',
  signature: { pub: P.bytesToHex(signer.pub), msg: P.bytesToHex(msg), sig: P.bytesToHex(nodeCrypto.sign(signer.priv, msg)) },
  txs: [
    ['funding', w.funding],
    ['genesis', g.tx],
    ['transfer', t],
    ['forged', forged],
  ].map(([name, tx]) => ({ name, txid: tx.txid, hex: P.bytesToHex(tx.raw) })),
};
writeFileSync(join(lib, 'fixtures.json'), JSON.stringify(fixtures, null, 1));

// --- pinned SDK for the browser
let sdkVersion = '4.0.1';
try {
  sdkVersion = JSON.parse(readFileSync(join(root, 'node_modules/@bsv/sdk/package.json'), 'utf8')).version;
} catch {
  /* offline build: keep the pinned version from package.json */
}
const sdkUrl = `https://cdn.jsdelivr.net/npm/@bsv/sdk@${sdkVersion}/+esm`;
let integrity;
try {
  const r = await fetch(sdkUrl, { signal: AbortSignal.timeout(15_000) });
  if (r.ok) integrity = `sha384-${createHash('sha384').update(Buffer.from(await r.arrayBuffer())).digest('base64')}`;
} catch {
  /* no network at build time: import map without SRI */
}

const importMap = JSON.stringify({ imports: { '@bsv/sdk': sdkUrl }, ...(integrity ? { integrity: { [sdkUrl]: integrity } } : {}) });
const importMapHash = `sha256-${createHash('sha256').update(importMap).digest('base64')}`;
const csp = [
  "default-src 'self'",
  `script-src 'self' '${importMapHash}' https://cdn.jsdelivr.net`,
  "connect-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

function commit() {
  if (process.env.TICK_BUILD_COMMIT) return process.env.TICK_BUILD_COMMIT;
  if (process.env.VERCEL_GIT_COMMIT_SHA) return process.env.VERCEL_GIT_COMMIT_SHA;
  try {
    return execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return existsSync(join(root, '.build-commit')) ? readFileSync(join(root, '.build-commit'), 'utf8').trim() : 'unknown';
  }
}

const build = { commit: commit(), sdkVersion, sdkUrl, sri: Boolean(integrity), builtAt: new Date().toISOString() };
writeFileSync(join(lib, 'build.json'), JSON.stringify(build, null, 1));

for (const page of ['index', 'shop', 'wallet']) {
  const html = readFileSync(join(web, `${page}.template.html`), 'utf8')
    .replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace('<!--IMPORTMAP-->', `<script type="importmap">${importMap}</script>`);
  writeFileSync(join(web, `${page}.html`), html);
}
console.log(`web build: commit ${build.commit.slice(0, 12)}, @bsv/sdk ${sdkVersion}, SRI ${build.sri ? 'yes' : 'no'}`);
