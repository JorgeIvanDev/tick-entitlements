// Merkle inclusion + block-header proof-of-work checks. This verifies inclusion under a
// header; it does not decide which chain is best. `headers` must be a trusted header source:
//   headerAt(height) -> 80-byte hex | null (may be async), tipHeight() -> integer
import {hash256, displayHash, internalHash, parseTx} from './tx.mjs';
export const POW_LIMITS = {testnet: 0x1d00ffff, simulation: 0x207fffff};
export function targetOf(bits) {
  const exp = bits >>> 24, man = bits & 0x7fffff;
  if (bits & 0x800000 || man === 0) throw Error('invalid difficulty bits');
  return exp <= 3 ? BigInt(man) >> BigInt(8 * (3 - exp)) : BigInt(man) << BigInt(8 * (exp - 3));
}
export function parseHeader(hex, powLimitBits) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{160}$/.test(hex)) throw Error('invalid header');
  const b = Buffer.from(hex, 'hex'), bits = b.readUInt32LE(72), target = targetOf(bits), hash = displayHash(hash256(b));
  if (target > targetOf(powLimitBits)) throw Error('difficulty below network limit');
  if (BigInt('0x' + hash) > target) throw Error('insufficient proof of work');
  return {hash, prev: displayHash(b.subarray(4, 36)), merkleRoot: displayHash(b.subarray(36, 68)), bits};
}
/** nodes: sibling hashes in display order, '*' = duplicate of the running hash (TSC format). */
export function merkleRoot(txid, index, nodes) {
  if (!Array.isArray(nodes) || nodes.length > 32) throw Error('invalid merkle path');
  if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** nodes.length) throw Error('invalid merkle index');
  let h = internalHash(txid), i = index;
  for (const n of nodes) {
    if (n === '*' && i % 2) throw Error('duplicate marker on right-hand node');
    const s = n === '*' ? h : internalHash(n);
    if (n !== '*' && i % 2 && s.equals(h)) throw Error('ambiguous duplicate node');
    h = hash256(i % 2 ? Buffer.concat([s, h]) : Buffer.concat([h, s])); i = Math.floor(i / 2);
  }
  return displayHash(h);
}
export async function verifyInclusion({network, rawTx, proof, headers, minConfirmations = 1}) {
  if (!(network in POW_LIMITS)) throw Error('network not permitted');
  if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1) throw Error('invalid confirmation policy');
  const tx = parseTx(rawTx), {height, index, nodes} = proof ?? {};
  if (!Number.isSafeInteger(height) || height < 0) throw Error('invalid height');
  const raw = await headers.headerAt(height); if (!raw) throw Error('header unavailable');
  const header = parseHeader(raw, POW_LIMITS[network]);
  if (merkleRoot(tx.txid, index, nodes) !== header.merkleRoot) throw Error('merkle root mismatch');
  const confirmations = await headers.tipHeight() - height + 1;
  if (!(confirmations >= minConfirmations)) throw Error('insufficient confirmations');
  return {txid: tx.txid, blockHash: header.hash, height, confirmations};
}
