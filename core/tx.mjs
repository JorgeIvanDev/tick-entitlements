// Minimal, strict parser for serialized BSV transactions. Structure only: it does NOT
// execute scripts or verify signatures. No network access and no key handling.
import {createHash} from 'node:crypto';
export const sha256 = b => createHash('sha256').update(b).digest();
export const hash256 = b => sha256(sha256(b));
export const displayHash = b => Buffer.from(b).reverse().toString('hex');
export const internalHash = hex => {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) throw Error('invalid hash');
  return Buffer.from(hex, 'hex').reverse();
};
export function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}
export function parseTx(input) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) throw Error('raw transaction must be bytes');
  const raw = Buffer.from(input);
  // A 64-byte transaction is indistinguishable from an interior merkle node.
  if (raw.length === 64) throw Error('64-byte transactions are refused');
  let at = 0;
  const take = n => { if (at + n > raw.length) throw Error('truncated transaction'); const s = raw.subarray(at, at + n); at += n; return s; };
  const vi = () => {
    const t = take(1)[0];
    if (t < 0xfd) return t;
    const n = t === 0xfd ? take(2).readUInt16LE() : t === 0xfe ? take(4).readUInt32LE() : Number(take(8).readBigUInt64LE());
    if (!Number.isSafeInteger(n) || n < (t === 0xfd ? 0xfd : t === 0xfe ? 0x10000 : 0x100000000)) throw Error('non-canonical varint');
    return n;
  };
  const version = take(4).readUInt32LE();
  const inputs = [], outputs = [];
  const nIn = vi(); if (!nIn) throw Error('no inputs');
  for (let i = 0; i < nIn; i++) {
    const outpoint = `${displayHash(take(32))}:${take(4).readUInt32LE()}`;
    const script = Buffer.from(take(vi())); const sequence = take(4).readUInt32LE();
    inputs.push({outpoint, script, sequence});
  }
  if (new Set(inputs.map(i => i.outpoint)).size !== inputs.length) throw Error('duplicate input');
  const nOut = vi(); if (!nOut) throw Error('no outputs');
  for (let i = 0; i < nOut; i++) { const satoshis = take(8).readBigUInt64LE(); outputs.push({satoshis, script: Buffer.from(take(vi()))}); }
  const lockTime = take(4).readUInt32LE();
  if (at !== raw.length) throw Error('trailing bytes');
  return {txid: displayHash(hash256(raw)), version, inputs, outputs, lockTime, raw};
}
export function serializeTx({version = 1, inputs, outputs, lockTime = 0}) {
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const parts = [u32(version), varint(inputs.length)];
  for (const i of inputs) { const [txid, vout] = i.outpoint.split(':'); const s = i.script ?? Buffer.alloc(0);
    parts.push(internalHash(txid), u32(Number(vout)), varint(s.length), s, u32(i.sequence ?? 0xffffffff)); }
  parts.push(varint(outputs.length));
  for (const o of outputs) { const v = Buffer.alloc(8); v.writeBigUInt64LE(BigInt(o.satoshis)); parts.push(v, varint(o.script.length), o.script); }
  parts.push(u32(lockTime)); return Buffer.concat(parts);
}
/** All data pushes of a script; null when the script is malformed. */
export function pushes(script) {
  const out = [];
  for (let i = 0; i < script.length;) {
    const op = script[i++]; let n;
    if (op >= 1 && op <= 75) n = op;
    else if (op >= 0x4c && op <= 0x4e) {
      const w = op === 0x4c ? 1 : op === 0x4d ? 2 : 4;
      if (i + w > script.length) return null; n = script.readUIntLE(i, w); i += w;
    } else continue;
    if (i + n > script.length) return null;
    out.push(script.subarray(i, i + n)); i += n;
  }
  return out;
}
