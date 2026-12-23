// The QR generator. On 2026-12-23 each of these 160 codes (every version, both levels, full and nearly
// full) was compared bit by bit with OpenCV 5.0's own encoder. They agree except for unused filler bits
// in versions 2 to 6, and version 21, where OpenCV misplaces a pattern (92 instead of size - 7 = 94).
import { test } from 'node:test'; import assert from 'node:assert/strict'; import { createHash } from 'node:crypto'; import { encodeQr, maxBytes, qrPath } from '../../dist/qr/index.js';
const show = (m) => m.map((r) => r.map((c) => (c ? '1' : '0')).join('')).join('\n');
test('every size and level is exactly as verified', () => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.#=/:', out = []; let s = 7; const rnd = (n) => (s = (s * 1103515245 + 12345) & 0x7fffffff) % n;
  for (const ec of ['L', 'M']) for (let v = 1; v <= 40; v++) for (const len of [maxBytes(v, ec), Math.max(1, maxBytes(v, ec) - rnd(6) - 1)]) { const m = encodeQr(Array.from({ length: len }, () => A[rnd(A.length)]).join(''), ec); assert.equal(m.length, v * 4 + 17); out.push(show(m)); }
  assert.equal(createHash('sha256').update(out.join('\n')).digest('hex'), 'dd41079d19beb263ff9aad1283dbfad675759a47f6b43eaa3b4655cd76f16381');
});
test('capacity: the known limits hold, and longer text is refused instead of cut off', () => { assert.deepEqual([maxBytes(1, 'L'), maxBytes(11, 'L'), maxBytes(40, 'L'), maxBytes(40, 'M')], [17, 321, 2953, 2331]); assert.equal(encodeQr('é'.repeat(8)).length, 21); assert.equal(encodeQr('é'.repeat(9)).length, 25); assert.throws(() => encodeQr('x'.repeat(2954)), /too long/); });
test('the drawing covers exactly the dark modules, inside a border of four', () => {
  const m = encodeQr('https://tick-entitlements.vercel.app/wallet.html'), n = m.length + 8, grid = Array.from({ length: n }, () => Array(n).fill(false)); for (const [, x, y, w] of qrPath(m).matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) for (let i = 0; i < +w; i++) grid[+y][+x + i] = true;
  assert.equal(show(grid.slice(4, -4).map((r) => r.slice(4, -4))), show(m)); assert.ok(grid.every((r, y) => r.every((c, x) => !c || (x >= 4 && y >= 4 && x < n - 4 && y < n - 4))));
});
