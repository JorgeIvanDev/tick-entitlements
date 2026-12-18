import type { Bytes } from './bytes.js';
import { fail } from './errors.js';

export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = SECP256K1_N >> 1n;

/**
 * The only cryptography the protocol core needs. Two implementations ship:
 *  - src/crypto/node.ts  (Node built-in crypto, no dependencies)
 *  - src/chain/sdk-crypto.ts (@bsv/sdk; used in browsers and cross-checked in CI)
 * Both MUST produce/accept identical signatures: ECDSA over secp256k1, message
 * digest = SHA-256(message) (single), strict DER encoding, low-S.
 */
export interface CryptoPort {
  readonly name: string;
  sha256(data: Bytes): Bytes;
  hash160(data: Bytes): Bytes;
  randomBytes(n: number): Bytes;
  /** 33-byte compressed public key. */
  publicKeyFromPrivate(privateKey: Bytes): Bytes;
  /** Strict-DER, low-S ECDSA signature over SHA-256(message). */
  sign(privateKey: Bytes, message: Bytes): Bytes;
  /** Never throws. False for malformed keys, non-strict-DER or high-S signatures. */
  verify(publicKey: Bytes, message: Bytes, signature: Bytes): boolean;
  isValidPublicKey(publicKey: Bytes): boolean;
}

export function bytesToBigInt(b: Bytes): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

export function bigIntToBytes(n: bigint, length: number): Bytes {
  const out = new Uint8Array(length);
  let v = n;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) fail('BAD_ENCODING', 'integer does not fit');
  return out;
}

export function assertPrivateKey(k: Bytes): void {
  if (!(k instanceof Uint8Array) || k.length !== 32) fail('BAD_KEY', 'private key must be 32 bytes');
  const d = bytesToBigInt(k);
  if (d === 0n || d >= SECP256K1_N) fail('BAD_KEY', 'private key out of range');
}

export function isCompressedPublicKeyShape(pub: Bytes): boolean {
  return pub instanceof Uint8Array && pub.length === 33 && (pub[0] === 0x02 || pub[0] === 0x03);
}

/** BIP66 strict DER (signature without a sighash byte). Returns null if not strict. */
export function parseDerSignature(sig: Bytes): { r: bigint; s: bigint } | null {
  if (!(sig instanceof Uint8Array) || sig.length < 8 || sig.length > 72) return null;
  if (sig[0] !== 0x30 || sig[1] !== sig.length - 2) return null;
  if (sig[2] !== 0x02) return null;
  const lenR = sig[3]!;
  if (lenR === 0 || 5 + lenR >= sig.length) return null;
  if (sig[4 + lenR] !== 0x02) return null;
  const lenS = sig[5 + lenR]!;
  if (lenS === 0 || lenR + lenS + 6 !== sig.length) return null;
  const R = sig.subarray(4, 4 + lenR);
  const S = sig.subarray(6 + lenR, 6 + lenR + lenS);
  if ((R[0]! & 0x80) !== 0) return null;
  if (lenR > 1 && R[0] === 0x00 && (R[1]! & 0x80) === 0) return null;
  if ((S[0]! & 0x80) !== 0) return null;
  if (lenS > 1 && S[0] === 0x00 && (S[1]! & 0x80) === 0) return null;
  const r = bytesToBigInt(R);
  const s = bytesToBigInt(S);
  if (r === 0n || s === 0n || r >= SECP256K1_N || s >= SECP256K1_N) return null;
  return { r, s };
}

function derInt(n: bigint): Bytes {
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const raw = Uint8Array.from(hex.match(/../g)!.map((h) => Number.parseInt(h, 16)));
  return (raw[0]! & 0x80) !== 0 ? Uint8Array.from([0, ...raw]) : raw;
}

export function encodeDerSignature(r: bigint, s: bigint): Bytes {
  const R = derInt(r);
  const S = derInt(s);
  return Uint8Array.from([0x30, R.length + S.length + 4, 0x02, R.length, ...R, 0x02, S.length, ...S]);
}

export function isLowS(sig: Bytes): boolean {
  const p = parseDerSignature(sig);
  return p !== null && p.s <= HALF_N;
}

export function normalizeLowS(sig: Bytes): Bytes {
  const p = parseDerSignature(sig);
  if (!p) fail('BAD_SIGNATURE', 'not a strict DER signature');
  return p.s > HALF_N ? encodeDerSignature(p.r, SECP256K1_N - p.s) : encodeDerSignature(p.r, p.s);
}
