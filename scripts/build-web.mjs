// Builds the static demo into web/ after `tsc`:
//  - copies the compiled browser-safe modules (dist/protocol, qr, phones, chain without the server ledger) to web/lib
//  - generates fixtures.json with the dependency-free core signer (node:crypto),
//    which the in-browser self-test cross-checks against @bsv/sdk
//  - copies the pinned @bsv/sdk to web/lib, so that the pages load nothing from another server
//  - writes build.json, the import map and a CSP
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

// --- the SDK for the browser, served from this site: the package that package-lock.json pins, in the
// single file it ships. No other server is involved when a page opens.
const sdk = join(root, 'node_modules/@bsv/sdk'), hasSdk = existsSync(join(sdk, 'dist/umd/bundle.js'));
const sdkVersion = JSON.parse(readFileSync(join(root, hasSdk ? 'node_modules/@bsv/sdk/package.json' : 'package.json'), 'utf8'));
const version = hasSdk ? sdkVersion.version : sdkVersion.dependencies['@bsv/sdk'].replace(/^\D*/, '');
const sdkPath = `lib/sdk-${version}`, sdkOut = join(web, sdkPath);
mkdirSync(sdkOut, { recursive: true });
if (!hasSdk && (process.env.CI || process.env.VERCEL)) throw new Error('@bsv/sdk is not installed; refusing to build pages that cannot start');
const wanted = new Set();
for (const file of readdirSync(web, { recursive: true, encoding: 'utf8' })) {
  if (!file.endsWith('.js')) continue;
  for (const [, names] of readFileSync(join(web, file), 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@bsv\/sdk['"]/g)) for (const n of names.split(',')) if (n.trim()) wanted.add(n.trim().split(/\s+as\s+/)[0]);
}
if (hasSdk) {
  cpSync(join(sdk, 'dist/umd/bundle.js'), join(sdkOut, 'bundle.js'));
  for (const f of ['LICENSE.txt', 'THIRD_PARTY_NOTICES.md', 'LICENSES']) if (existsSync(join(sdk, f))) cpSync(join(sdk, f), join(sdkOut, f), { recursive: true });
  writeFileSync(join(sdkOut, 'index.js'), `// Generated. Hands @bsv/sdk ${version}, which the page loads as bundle.js, to the modules that import it.\nconst sdk = globalThis.bsv;\nif (!sdk) throw new Error('@bsv/sdk did not load');\nexport const { ${[...wanted].sort().join(', ')} } = sdk;\n`);
}

const importMap = JSON.stringify({ imports: { '@bsv/sdk': `./${sdkPath}/index.js` } });
const importMapHash = `sha256-${createHash('sha256').update(importMap).digest('base64')}`;
const csp = [
  "default-src 'self'",
  `script-src 'self' '${importMapHash}'`,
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

const build = { commit: commit(), sdkVersion: version, builtAt: new Date().toISOString() };
writeFileSync(join(lib, 'build.json'), JSON.stringify(build, null, 1));

for (const page of ['index', 'shop', 'wallet']) {
  const html = readFileSync(join(web, `${page}.template.html`), 'utf8')
    .replace('<!--CSP-->', `<meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace('<!--IMPORTMAP-->', `<script src="./boot.js"></script>\n  <script type="importmap">${importMap}</script>\n  <script defer src="./${sdkPath}/bundle.js"></script>`);
  writeFileSync(join(web, `${page}.html`), html);
}
console.log(`web build: commit ${build.commit.slice(0, 12)}, @bsv/sdk ${version} ${hasSdk ? 'included' : 'NOT INCLUDED (not installed), so the pages cannot start'}`);
