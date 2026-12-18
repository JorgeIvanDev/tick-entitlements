import { fail } from './errors.js';

/** All binary data in the protocol core is a plain Uint8Array (works in Node and browsers). */
export type Bytes = Uint8Array;

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;

export function hexToBytes(hex: string): Bytes {
  if (typeof hex !== 'string' || !HEX_RE.test(hex)) fail('BAD_HEX', 'expected an even-length hex string');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Bytes): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function concatBytes(...parts: readonly Bytes[]): Bytes {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Constant-time for equal lengths. */
export function equalBytes(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function reverseBytes(b: Bytes): Bytes {
  return Uint8Array.from(b).reverse();
}

export function utf8(s: string): Bytes {
  return new TextEncoder().encode(s);
}

export function fromUtf8(b: Bytes): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(b);
}

function assertUint(n: number, max: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0 || n > max) fail('BAD_ENCODING', `${what} out of range`);
}

export function u16be(n: number): Bytes {
  assertUint(n, 0xffff, 'u16');
  return Uint8Array.of(n >>> 8, n & 0xff);
}

export function u32be(n: number): Bytes {
  assertUint(n, 0xffffffff, 'u32');
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

export function u32le(n: number): Bytes {
  return reverseBytes(u32be(n));
}

export function u64be(n: bigint): Bytes {
  if (typeof n !== 'bigint' || n < 0n || n > 0xffffffffffffffffn) fail('BAD_ENCODING', 'u64 out of range');
  const out = new Uint8Array(8);
  let v = n;
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function u64le(n: bigint): Bytes {
  return reverseBytes(u64be(n));
}

export function readU32be(b: Bytes, offset = 0): number {
  if (offset + 4 > b.length) fail('BAD_ENCODING', 'u32 read past end');
  return ((b[offset]! << 24) >>> 0) + (b[offset + 1]! << 16) + (b[offset + 2]! << 8) + b[offset + 3]!;
}

export function readU32le(b: Bytes, offset = 0): number {
  if (offset + 4 > b.length) fail('BAD_ENCODING', 'u32 read past end');
  return b[offset]! + (b[offset + 1]! << 8) + (b[offset + 2]! << 16) + ((b[offset + 3]! << 24) >>> 0);
}

export function readU64be(b: Bytes, offset = 0): bigint {
  if (offset + 8 > b.length) fail('BAD_ENCODING', 'u64 read past end');
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(b[offset + i]!);
  return v;
}

export function readU64le(b: Bytes, offset = 0): bigint {
  if (offset + 8 > b.length) fail('BAD_ENCODING', 'u64 read past end');
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[offset + i]!);
  return v;
}

/** u16 big-endian length prefix. Makes concatenated preimages unambiguous. */
export function lenPrefixed(b: Bytes): Bytes {
  return concatBytes(u16be(b.length), b);
}

// ---------------------------------------------------------------------------
// Base58 / Base58Check (used only by the network guard to inspect version bytes)

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Encode(bytes: Bytes): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)]! + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = '1' + s;
  }
  return s;
}

export function base58Decode(s: string): Bytes {
  if (typeof s !== 'string' || s.length === 0 || s.length > 128) fail('BAD_ENCODING', 'invalid base58 length');
  let n = 0n;
  for (const ch of s) {
    const v = B58.indexOf(ch);
    if (v < 0) fail('BAD_ENCODING', 'invalid base58 character');
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  for (const ch of s) {
    if (ch !== '1') break;
    zeros++;
  }
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...body]);
}

export function base58CheckEncode(payload: Bytes, sha256: (b: Bytes) => Bytes): string {
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  return base58Encode(concatBytes(payload, checksum));
}

/** Returns the payload including its version byte(s); throws on a bad checksum. */
export function base58CheckDecode(s: string, sha256: (b: Bytes) => Bytes): Bytes {
  const raw = base58Decode(s);
  if (raw.length < 5) fail('BAD_ENCODING', 'base58check too short');
  const payload = raw.subarray(0, raw.length - 4);
  const checksum = raw.subarray(raw.length - 4);
  if (!equalBytes(sha256(sha256(payload)).subarray(0, 4), checksum)) fail('BAD_ENCODING', 'base58check checksum mismatch');
  return payload;
}
