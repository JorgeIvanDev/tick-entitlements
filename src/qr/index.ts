// QR codes for links (ISO/IEC 18004, byte mode, all 40 versions, error correction L or M). No
// dependencies: a wallet page should not load a third-party script just to draw a picture.

export type EcLevel = 'L' | 'M';
/** Check codewords per block, by version. */
const CHECK: Readonly<Record<EcLevel, readonly number[]>> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
};
const BLOCKS: Readonly<Record<EcLevel, readonly number[]>> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
};
const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Modules left for data and check bits once every fixed pattern is drawn. */
function capacityBits(v: number): number {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const align = Math.floor(v / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (v >= 7) n -= 36;
  }
  return n;
}
const dataBytes = (v: number, ec: EcLevel): number => Math.floor(capacityBits(v) / 8) - CHECK[ec][v]! * BLOCKS[ec][v]!;
/** Longest text, in UTF-8 bytes, that fits. */
export const maxBytes = (v: number, ec: EcLevel): number => dataBytes(v, ec) - (v < 10 ? 2 : 3);

/** Multiplication in GF(256) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function mul(a: number, b: number): number {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}
function generator(degree: number): number[] {
  const g = [...Array<number>(degree - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) g[j] = mul(g[j]!, root) ^ (g[j + 1] ?? 0);
    root = mul(root, 2);
  }
  return g;
}
function checkBytes(data: readonly number[], g: readonly number[]): number[] {
  const rem = g.map(() => 0);
  for (const b of data) {
    const lead = b ^ rem.shift()!;
    rem.push(0);
    g.forEach((c, i) => { rem[i]! ^= mul(c, lead); });
  }
  return rem;
}

/** Splits the data into blocks, adds check bytes and interleaves everything. */
function codewords(data: readonly number[], v: number, ec: EcLevel): number[] {
  const n = BLOCKS[ec][v]!, check = CHECK[ec][v]!, total = Math.floor(capacityBits(v) / 8);
  const short = n - (total % n), len = Math.floor(total / n) - check, g = generator(check);
  const blocks: { data: number[]; check: number[] }[] = [];
  for (let i = 0, at = 0; i < n; i++) {
    const part = data.slice(at, at += len + (i < short ? 0 : 1));
    blocks.push({ data: part, check: checkBytes(part, g) });
  }
  const out: number[] = [];
  for (let i = 0; i <= len; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]!);
  for (let i = 0; i < check; i++) for (const b of blocks) out.push(b.check[i]!);
  return out;
}

function alignmentCentres(v: number): number[] {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2, step = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
  const out = [6];
  for (let i = 0, pos = v * 4 + 10; i < n - 1; i++, pos -= step) out.splice(1, 0, pos);
  return out;
}

/** Returns the modules row by row; true is dark. Uses the smallest version that fits. */
export function encodeQr(text: string, ec: EcLevel = 'L'): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  let v = 1;
  while (v <= 40 && bytes.length > maxBytes(v, ec)) v++;
  if (v > 40) throw new Error('too long for a QR code');

  // Mode 4 (bytes), length, data, terminator, then padding.
  const bits: number[] = [];
  const put = (value: number, count: number): void => { for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, dataBytes(v, ec) * 8 - bits.length));
  const data: number[] = [];
  while (bits.length % 8) bits.push(0);
  for (let i = 0; i < bits.length; i += 8) data.push(Number.parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < dataBytes(v, ec); pad ^= 0xec ^ 0x11) data.push(pad);

  const size = v * 4 + 17;
  const dark = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean): void => { if (x >= 0 && y >= 0 && x < size && y < size) { dark[y]![x] = on; fixed[y]![x] = true; } };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, d !== 2 && d !== 4); }
  }
  const at = alignmentCentres(v), last = at.length - 1;
  at.forEach((cx, i) => at.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return; // under a corner square
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const info = (v << 12) | rem;
    for (let i = 0; i < 18; i++) { const on = ((info >>> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, on); set(b, a, on); }
  }
  const drawFormat = (mask: number): void => {
    const d = ((ec === 'L' ? 1 : 0) << 3) | mask;
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const info = ((d << 10) | rem) ^ 0x5412, on = (i: number): boolean => ((info >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, on(i));
    set(8, 7, on(6)); set(8, 8, on(7)); set(7, 8, on(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, on(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, on(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, on(i));
    set(8, size - 8, true);
  };
  drawFormat(0); // reserves the space

  // Data goes up and down in columns two modules wide, right to left, skipping the timing column.
  const words = codewords(data, v, ec);
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (!fixed[y]![x] && k < words.length * 8) { dark[y]![x] = ((words[k >>> 3]! >>> (7 - (k & 7))) & 1) === 1; k++; }
      }
    }
  }
  const flip = (mask: number): void => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) dark[y]![x] = !dark[y]![x]; };

  let best = 0, least = Infinity;
  for (let m = 0; m < 8; m++) {
    flip(m); drawFormat(m);
    const p = penalty(dark);
    if (p < least) { least = p; best = m; }
    flip(m);
  }
  flip(best); drawFormat(best);
  return dark;
}

/** How hard the pattern is to scan: long runs, solid squares, false corner marks, uneven darkness. */
function penalty(m: readonly (readonly boolean[])[]): number {
  const n = m.length;
  let score = 0, darkCount = 0;
  const lines = [...m.map((row) => row.map((c) => (c ? '1' : '0')).join('')), ...m.map((_, x) => m.map((row) => (row[x] ? '1' : '0')).join(''))];
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
    for (const mark of ['10111010000', '00001011101']) for (let i = line.indexOf(mark); i >= 0; i = line.indexOf(mark, i + 1)) score += 40;
  }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const c = m[y]![x];
    if (c) darkCount++;
    if (y + 1 < n && x + 1 < n && c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
  }
  return score + Math.floor(Math.abs(darkCount * 20 - n * n * 10) / (n * n)) * 10;
}

/** SVG path covering the dark modules, for a viewBox of `size + 8` with the required 4-module border. */
export function qrPath(m: readonly (readonly boolean[])[]): string {
  let d = '';
  m.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let w = 1;
      while (row[x + w]) w++;
      d += `M${x + 4} ${y + 4}h${w}v1h-${w}z`;
      x += w;
    }
  });
  return d;
}
