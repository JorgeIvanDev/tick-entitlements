// Merkle inclusion and block-header proof of work. Proves inclusion under a header; it does not
// decide which chain is best, so the header source must be trusted.
import { bytesToHex, concatBytes, equalBytes, hexToBytes, readU32le, reverseBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import { txidOf } from '../protocol/tx.js';

export type LedgerNetwork = 'simulation' | 'testnet';
export const POW_LIMITS: Readonly<Record<LedgerNetwork, number>> = Object.freeze({ testnet: 0x1d00ffff, simulation: 0x207fffff });

/** `nodes`: sibling hashes in display order, '*' = duplicate of the running hash (TSC format). */
export interface InclusionProof {
  readonly height: number;
  readonly index: number;
  readonly nodes: readonly string[];
}
export interface HeaderSource {
  headerAt(height: number): string | null | Promise<string | null>;
  tipHeight(): number | Promise<number>;
}
export interface Inclusion {
  readonly txid: string;
  readonly blockHash: string;
  readonly height: number;
  readonly confirmations: number;
}

export const hash256 = (b: Bytes): Bytes => nodeCrypto.sha256(nodeCrypto.sha256(b));
const display = (b: Bytes): string => bytesToHex(reverseBytes(b));
function internal(hex: string): Bytes {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) throw new Error('invalid hash');
  return reverseBytes(hexToBytes(hex));
}

function targetOf(bits: number): bigint {
  const exp = bits >>> 24;
  const man = bits & 0x7fffff;
  if ((bits & 0x800000) !== 0 || man === 0) throw new Error('invalid difficulty bits');
  return exp <= 3 ? BigInt(man) >> BigInt(8 * (3 - exp)) : BigInt(man) << BigInt(8 * (exp - 3));
}

export function parseHeader(hex: string, powLimitBits: number): { hash: string; prev: string; merkleRoot: string; bits: number } {
  if (typeof hex !== 'string' || !/^[0-9a-f]{160}$/.test(hex)) throw new Error('invalid header');
  const b = hexToBytes(hex);
  const bits = readU32le(b, 72);
  const target = targetOf(bits);
  const hash = display(hash256(b));
  if (target > targetOf(powLimitBits)) throw new Error('difficulty below network limit');
  if (BigInt('0x' + hash) > target) throw new Error('insufficient proof of work');
  return { hash, prev: display(b.slice(4, 36)), merkleRoot: display(b.slice(36, 68)), bits };
}

export function merkleRoot(txid: string, index: number, nodes: readonly string[]): string {
  if (!Array.isArray(nodes) || nodes.length > 32) throw new Error('invalid merkle path');
  if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** nodes.length) throw new Error('invalid merkle index');
  let h = internal(txid);
  let i = index;
  for (const n of nodes) {
    const right = i % 2 === 1;
    if (n === '*' && right) throw new Error('duplicate marker on right-hand node');
    const s = n === '*' ? h : internal(n);
    if (n !== '*' && right && equalBytes(s, h)) throw new Error('ambiguous duplicate node');
    h = hash256(right ? concatBytes(s, h) : concatBytes(h, s));
    i = Math.floor(i / 2);
  }
  return display(h);
}

interface Where { readonly network: LedgerNetwork; readonly proof: InclusionProof | undefined; readonly headers: HeaderSource; readonly minConfirmations: number }

/** Inclusion of a transaction whose id was already derived from its raw bytes. */
export async function verifyTxid(p: Where & { txid: string }): Promise<Inclusion> {
  if (!Object.hasOwn(POW_LIMITS, p.network)) throw new Error('network not permitted');
  if (!Number.isSafeInteger(p.minConfirmations) || p.minConfirmations < 1) throw new Error('invalid confirmation policy');
  const { proof, txid } = p;
  if (!proof || !Number.isSafeInteger(proof.height) || proof.height < 0) throw new Error('invalid proof');
  const raw = await p.headers.headerAt(proof.height);
  if (!raw) throw new Error('header unavailable');
  const header = parseHeader(raw, POW_LIMITS[p.network]);
  if (merkleRoot(txid, proof.index, proof.nodes) !== header.merkleRoot) throw new Error('merkle root mismatch');
  const confirmations = (await p.headers.tipHeight()) - proof.height + 1;
  if (!(confirmations >= p.minConfirmations)) throw new Error('insufficient confirmations');
  return { txid, blockHash: header.hash, height: proof.height, confirmations };
}

export async function verifyInclusion(p: Where & { rawTx: Bytes }): Promise<Inclusion> {
  // A 64-byte transaction is indistinguishable from an interior merkle node.
  if (p.rawTx.length === 64) throw new Error('64-byte transactions are refused');
  return verifyTxid({ ...p, txid: txidOf(p.rawTx, nodeCrypto.sha256) });
}
