import { bytesToHex, concatBytes, equalBytes, utf8 } from './bytes.js';
import type { Bytes } from './bytes.js';
import { isCompressedPublicKeyShape } from './crypto.js';
import { fail } from './errors.js';

export const OP = Object.freeze({
  OP_0: 0x00,
  OP_PUSHDATA1: 0x4c,
  OP_PUSHDATA2: 0x4d,
  OP_PUSHDATA4: 0x4e,
  OP_RETURN: 0x6a,
  OP_2DROP: 0x6d,
  OP_DROP: 0x75,
  OP_DUP: 0x76,
  OP_EQUALVERIFY: 0x88,
  OP_HASH160: 0xa9,
  OP_CHECKSIG: 0xac,
});

export interface Chunk {
  op: number;
  data?: Bytes;
}

/**
 * Data push used by every TICK1 template. TICK1 never pushes fields shorter
 * than 2 bytes, which sidesteps OP_1..OP_16 minimal-encoding ambiguity, and
 * never pushes more than 65535 bytes.
 */
export function encodePush(data: Bytes): Bytes {
  const n = data.length;
  if (n < 2) fail('BAD_SCRIPT', 'TICK1 pushes are at least 2 bytes');
  if (n <= 75) return concatBytes(Uint8Array.of(n), data);
  if (n <= 0xff) return concatBytes(Uint8Array.of(OP.OP_PUSHDATA1, n), data);
  if (n <= 0xffff) return concatBytes(Uint8Array.of(OP.OP_PUSHDATA2, n & 0xff, n >>> 8), data);
  return fail('BAD_SCRIPT', 'push too large');
}

/** Strict parser: throws on truncated pushes. Does not interpret opcodes. */
export function parseScript(script: Bytes): Chunk[] {
  const chunks: Chunk[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i++]!;
    let len = -1;
    if (op >= 0x01 && op <= 0x4b) len = op;
    else if (op === OP.OP_PUSHDATA1) {
      if (i + 1 > script.length) fail('BAD_SCRIPT', 'truncated PUSHDATA1');
      len = script[i]!;
      i += 1;
    } else if (op === OP.OP_PUSHDATA2) {
      if (i + 2 > script.length) fail('BAD_SCRIPT', 'truncated PUSHDATA2');
      len = script[i]! | (script[i + 1]! << 8);
      i += 2;
    } else if (op === OP.OP_PUSHDATA4) {
      if (i + 4 > script.length) fail('BAD_SCRIPT', 'truncated PUSHDATA4');
      len = (script[i]! | (script[i + 1]! << 8) | (script[i + 2]! << 16)) + script[i + 3]! * 0x1000000;
      i += 4;
    }
    if (len >= 0) {
      if (i + len > script.length) fail('BAD_SCRIPT', 'truncated push data');
      chunks.push({ op, data: script.slice(i, i + len) });
      i += len;
    } else {
      chunks.push({ op });
    }
  }
  return chunks;
}

function dropOpsFor(fieldCount: number): number[] {
  const ops: number[] = [];
  let remaining = fieldCount;
  while (remaining > 1) {
    ops.push(OP.OP_2DROP);
    remaining -= 2;
  }
  if (remaining === 1) ops.push(OP.OP_DROP);
  return ops;
}

/**
 * Voucher locking script, PushDrop "lock before" layout (BRC-48 style, decodable
 * by @bsv/sdk `PushDrop.decode`):
 *   <ownerPubKey> OP_CHECKSIG <F0> ... <Fn> OP_2DROP ... [OP_DROP]
 * Spending needs one data push: the owner's signature. The fields are data
 * only; script cannot see the spending transaction's outputs, so the script
 * AUTHORIZES (owner key) but does not ENFORCE successor rules. See PROTOCOL.md.
 */
export function buildVoucherLockingScript(ownerPubKey: Bytes, fields: readonly Bytes[]): Bytes {
  if (!isCompressedPublicKeyShape(ownerPubKey)) fail('BAD_KEY', 'owner key must be a 33-byte compressed public key');
  if (fields.length === 0) fail('BAD_SCRIPT', 'no fields');
  return concatBytes(
    encodePush(ownerPubKey),
    Uint8Array.of(OP.OP_CHECKSIG),
    ...fields.map(encodePush),
    Uint8Array.from(dropOpsFor(fields.length)),
  );
}

/** Exact-shape parse. Returns null for anything that is not precisely the layout above. */
export function parseVoucherLockingScript(script: Bytes): { ownerPubKey: Bytes; fields: Bytes[] } | null {
  let chunks: Chunk[];
  try {
    chunks = parseScript(script);
  } catch {
    return null;
  }
  if (chunks.length < 4) return null;
  const pub = chunks[0]!;
  if (!pub.data || !isCompressedPublicKeyShape(pub.data) || chunks[1]!.op !== OP.OP_CHECKSIG) return null;
  const fields: Bytes[] = [];
  let i = 2;
  while (i < chunks.length && chunks[i]!.data !== undefined) fields.push(chunks[i++]!.data!);
  if (fields.length === 0) return null;
  const tail = chunks.slice(i).map((c) => c.op);
  const expected = dropOpsFor(fields.length);
  if (tail.length !== expected.length || tail.some((op, k) => op !== expected[k])) return null;
  // Reject non-canonical pushes so one logical voucher has exactly one script encoding.
  const rebuilt = buildVoucherLockingScriptUnchecked(pub.data, fields);
  if (!rebuilt || !equalBytes(rebuilt, script)) return null;
  return { ownerPubKey: pub.data, fields };
}

function buildVoucherLockingScriptUnchecked(pub: Bytes, fields: readonly Bytes[]): Bytes | null {
  try {
    return buildVoucherLockingScript(pub, fields);
  } catch {
    return null;
  }
}

export const MARKER_TAG = utf8('TICK1');
export const MARKER_REDEEM = utf8('redeem');

/**
 * Redemption marker (unspendable, 0 sat):
 *   OP_0 OP_RETURN <"TICK1"> <"redeem"> <voucherId:16> <redeemerPubKey:33> <redeemerSig:DER>
 * The signature is over redemptionPreimage(voucherId, spent outpoint) and is
 * the merchant's consent; the owner's SIGHASH_ALL input signature commits to
 * this output, which is the owner's consent.
 */
export function buildRedemptionMarker(voucherId: Bytes, redeemerPubKey: Bytes, signature: Bytes): Bytes {
  if (voucherId.length !== 16) fail('BAD_FIELD', 'voucherId must be 16 bytes');
  if (!isCompressedPublicKeyShape(redeemerPubKey)) fail('BAD_KEY', 'redeemer key must be compressed');
  return concatBytes(
    Uint8Array.of(OP.OP_0, OP.OP_RETURN),
    encodePush(MARKER_TAG),
    encodePush(MARKER_REDEEM),
    encodePush(voucherId),
    encodePush(redeemerPubKey),
    encodePush(signature),
  );
}

export function parseRedemptionMarker(script: Bytes): { voucherId: Bytes; redeemerPubKey: Bytes; signature: Bytes } | null {
  let chunks: Chunk[];
  try {
    chunks = parseScript(script);
  } catch {
    return null;
  }
  if (chunks.length !== 7 || chunks[0]!.op !== OP.OP_0 || chunks[1]!.op !== OP.OP_RETURN) return null;
  const [tag, kind, id, pub, sig] = chunks.slice(2).map((c) => c.data);
  if (!tag || !kind || !id || !pub || !sig) return null;
  if (!equalBytes(tag, MARKER_TAG) || !equalBytes(kind, MARKER_REDEEM) || id.length !== 16 || !isCompressedPublicKeyShape(pub)) return null;
  try {
    if (!equalBytes(buildRedemptionMarker(id, pub, sig), script)) return null;
  } catch {
    return null;
  }
  return { voucherId: id, redeemerPubKey: pub, signature: sig };
}

/** OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG */
export function buildP2PKH(hash160: Bytes): Bytes {
  if (hash160.length !== 20) fail('BAD_FIELD', 'hash160 must be 20 bytes');
  return concatBytes(Uint8Array.of(OP.OP_DUP, OP.OP_HASH160, 20), hash160, Uint8Array.of(OP.OP_EQUALVERIFY, OP.OP_CHECKSIG));
}

export function parseP2PKH(script: Bytes): Bytes | null {
  if (
    script.length === 25 &&
    script[0] === OP.OP_DUP &&
    script[1] === OP.OP_HASH160 &&
    script[2] === 20 &&
    script[23] === OP.OP_EQUALVERIFY &&
    script[24] === OP.OP_CHECKSIG
  ) {
    return script.slice(3, 23);
  }
  return null;
}

export function scriptHex(script: Bytes): string {
  return bytesToHex(script);
}
