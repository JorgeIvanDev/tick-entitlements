import { bytesToHex, concatBytes, hexToBytes, readU32be, readU32le, readU64le, reverseBytes, u32be, u32le, u64le } from './bytes.js';
import type { Bytes } from './bytes.js';
import { fail } from './errors.js';

/** txid is lowercase hex in display (big-endian) order, as shown by explorers. */
export interface Outpoint {
  readonly txid: string;
  readonly vout: number;
}

export interface TxInputView {
  readonly prevout: Outpoint;
  readonly unlockingScript: Bytes;
  readonly sequence: number;
}

export interface TxOutputView {
  readonly satoshis: bigint;
  readonly lockingScript: Bytes;
}

export interface UnsignedTx {
  readonly version: number;
  readonly inputs: readonly TxInputView[];
  readonly outputs: readonly TxOutputView[];
  readonly lockTime: number;
}

export interface TxView extends UnsignedTx {
  readonly txid: string;
  readonly raw: Bytes;
}

type Sha = (b: Bytes) => Bytes;

const TXID_RE = /^[0-9a-f]{64}$/;

export function assertOutpoint(o: Outpoint): void {
  if (!o || typeof o.txid !== 'string' || !TXID_RE.test(o.txid)) fail('BAD_FIELD', 'txid must be 64 lowercase hex characters');
  if (!Number.isSafeInteger(o.vout) || o.vout < 0 || o.vout > 0xffffffff) fail('BAD_FIELD', 'vout out of range');
}

export function outpointKey(o: Outpoint): string {
  assertOutpoint(o);
  return `${o.txid}:${o.vout}`;
}

/** Protocol encoding used inside signed preimages: txid (display order, 32 bytes) || u32be(vout). */
export function encodeOutpoint36(o: Outpoint): Bytes {
  assertOutpoint(o);
  return concatBytes(hexToBytes(o.txid), u32be(o.vout));
}

export function decodeOutpoint36(b: Bytes): Outpoint {
  if (b.length !== 36) fail('BAD_FIELD', 'outpoint must be 36 bytes');
  return { txid: bytesToHex(b.subarray(0, 32)), vout: readU32be(b, 32) };
}

function varInt(n: number): Bytes {
  if (!Number.isSafeInteger(n) || n < 0) fail('BAD_TX', 'bad varint');
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >>> 8);
  if (n <= 0xffffffff) return concatBytes(Uint8Array.of(0xfe), u32le(n));
  return concatBytes(Uint8Array.of(0xff), u64le(BigInt(n)));
}

class Reader {
  private offset = 0;
  constructor(private readonly b: Bytes) {}
  get done(): boolean {
    return this.offset === this.b.length;
  }
  bytes(n: number): Bytes {
    if (n < 0 || this.offset + n > this.b.length) fail('BAD_TX', 'read past end');
    const out = this.b.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  u8(): number {
    return this.bytes(1)[0]!;
  }
  u32(): number {
    return readU32le(this.bytes(4));
  }
  u64(): bigint {
    return readU64le(this.bytes(8));
  }
  varint(): number {
    const first = this.u8();
    let n: number;
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      const b = this.bytes(2);
      n = b[0]! | (b[1]! << 8);
      if (n < 0xfd) fail('BAD_TX', 'non-canonical varint');
    } else if (first === 0xfe) {
      n = this.u32();
      if (n <= 0xffff) fail('BAD_TX', 'non-canonical varint');
    } else {
      const big = this.u64();
      if (big <= 0xffffffffn || big > BigInt(Number.MAX_SAFE_INTEGER)) fail('BAD_TX', 'non-canonical or oversized varint');
      n = Number(big);
    }
    return n;
  }
}

export function serializeTx(tx: UnsignedTx): Bytes {
  const parts: Bytes[] = [u32le(tx.version), varInt(tx.inputs.length)];
  for (const input of tx.inputs) {
    assertOutpoint(input.prevout);
    parts.push(reverseBytes(hexToBytes(input.prevout.txid)), u32le(input.prevout.vout), varInt(input.unlockingScript.length), input.unlockingScript, u32le(input.sequence));
  }
  parts.push(varInt(tx.outputs.length));
  for (const output of tx.outputs) {
    if (output.satoshis < 0n || output.satoshis > 2_100_000_000_000_000n) fail('BAD_TX', 'output value out of range');
    parts.push(u64le(output.satoshis), varInt(output.lockingScript.length), output.lockingScript);
  }
  parts.push(u32le(tx.lockTime));
  return concatBytes(...parts);
}

export function txidOf(raw: Bytes, sha256: Sha): string {
  return bytesToHex(reverseBytes(sha256(sha256(raw))));
}

const MAX_IO = 100_000;

export function parseTx(raw: Bytes, sha256: Sha): TxView {
  if (raw.length < 10 || raw.length > 32 * 1024 * 1024) fail('BAD_TX', 'transaction size out of range');
  const r = new Reader(raw);
  const version = r.u32();
  const nIn = r.varint();
  if (nIn === 0 || nIn > MAX_IO) fail('BAD_TX', 'bad input count');
  const inputs: TxInputView[] = [];
  for (let i = 0; i < nIn; i++) {
    const txid = bytesToHex(reverseBytes(r.bytes(32)));
    const vout = r.u32();
    const unlockingScript = r.bytes(r.varint());
    const sequence = r.u32();
    inputs.push({ prevout: { txid, vout }, unlockingScript, sequence });
  }
  const nOut = r.varint();
  if (nOut === 0 || nOut > MAX_IO) fail('BAD_TX', 'bad output count');
  const outputs: TxOutputView[] = [];
  for (let i = 0; i < nOut; i++) {
    const satoshis = r.u64();
    const lockingScript = r.bytes(r.varint());
    outputs.push({ satoshis, lockingScript });
  }
  const lockTime = r.u32();
  if (!r.done) fail('BAD_TX', 'trailing bytes');
  return { txid: txidOf(raw, sha256), version, inputs, outputs, lockTime, raw: Uint8Array.from(raw) };
}

export function parseTxHex(hex: string, sha256: Sha): TxView {
  return parseTx(hexToBytes(hex), sha256);
}

/** Builds a TxView from an unsigned/partially signed description (used by tests and the core signer). */
export function finalizeTx(tx: UnsignedTx, sha256: Sha): TxView {
  const raw = serializeTx(tx);
  return parseTx(raw, sha256);
}

// ---------------------------------------------------------------------------
// Signature hash: BIP143 algorithm with SIGHASH_FORKID (BSV, fork id 0).
// Only SIGHASH_ALL|FORKID is produced or accepted by TICK1 templates.

export const SIGHASH_ALL_FORKID = 0x41;

export function sighashPreimage(tx: UnsignedTx, inputIndex: number, scriptCode: Bytes, satoshis: bigint, sighashType: number, sha256: Sha): Bytes {
  if (sighashType !== SIGHASH_ALL_FORKID) fail('BAD_SIGNATURE', 'only SIGHASH_ALL|FORKID is supported');
  const input = tx.inputs[inputIndex];
  if (!input) fail('BAD_TX', 'input index out of range');
  const sha256d = (b: Bytes): Bytes => sha256(sha256(b));
  const prevouts = concatBytes(...tx.inputs.map((i) => concatBytes(reverseBytes(hexToBytes(i.prevout.txid)), u32le(i.prevout.vout))));
  const sequences = concatBytes(...tx.inputs.map((i) => u32le(i.sequence)));
  const outputs = concatBytes(...tx.outputs.map((o) => concatBytes(u64le(o.satoshis), varInt(o.lockingScript.length), o.lockingScript)));
  return concatBytes(
    u32le(tx.version),
    sha256d(prevouts),
    sha256d(sequences),
    reverseBytes(hexToBytes(input.prevout.txid)),
    u32le(input.prevout.vout),
    varInt(scriptCode.length),
    scriptCode,
    u64le(satoshis),
    u32le(input.sequence),
    sha256d(outputs),
    u32le(tx.lockTime),
    u32le(sighashType),
  );
}
