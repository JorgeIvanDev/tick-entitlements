// CI guard: no mainnet endpoints in shipped code, no private keys or key files
// committed. Scans src/, web/ (sources), api/ and scripts/. Exits non-zero on a hit.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const tracked = execSync('git ls-files', { encoding: 'utf8' }).split('\n').filter(Boolean);
const shipped = tracked.filter((f) => /^(src|web|api|scripts)\//.test(f) && /\.(ts|js|mjs|html)$/.test(f) && f !== 'scripts/check-guards.mjs');

const MAINNET = [
  /arcade-(us|eu|ap)-1\.bsvblockchain\.tech/,
  /arcade\.gorillapool\.io/,
  /\/\/arc\.taal\.com/,
  /\/\/arc\.gorillapool\.io/,
  /\/v1\/bsv\/main\b/,
  /\/\/whatsonchain\.com/,
  /storage\.babbage\.systems/,
];
// Base58 WIF shapes: mainnet 5/K/L, testnet 9/c (51-52 chars).
const WIF = /\b[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}\b/;

const problems = [];
for (const f of tracked) if (/^\.secrets\/|\.wif$|(^|\/)\.env(\.|$)/.test(f)) problems.push(`${f}: secret file is tracked`);
// A line may opt out only with an explicit, reviewable marker: `guard-allow: <reason>`
// (used for public negative test vectors that the guard itself must refuse).
for (const f of shipped) {
  readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    if (/guard-allow: \S/.test(line)) return;
    for (const re of MAINNET) if (re.test(line)) problems.push(`${f}:${i + 1}: mainnet endpoint ${re}`);
    const m = line.match(WIF);
    if (m) problems.push(`${f}:${i + 1}: string shaped like a WIF private key (${m[0].slice(0, 6)}…)`);
  });
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`guards ok: ${shipped.length} shipped files scanned, no mainnet endpoints, no key material tracked`);
