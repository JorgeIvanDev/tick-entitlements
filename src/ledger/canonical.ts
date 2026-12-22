import { bytesToHex, utf8 } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';

/** Deterministic JSON: sorted keys, safe integers only, nothing undefined. */
export function canonical(v: unknown): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('non-integer number');
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  throw new Error('unsupported value');
}

export const digest = (v: unknown): string => bytesToHex(nodeCrypto.sha256(utf8(canonical(v))));
