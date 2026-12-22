import {sha256} from './tx.mjs';
/** Deterministic JSON: sorted keys, safe integers only, no undefined. */
export function canonical(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw Error('non-integer number'); return String(v); }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  throw Error('unsupported value');
}
export const digest = v => sha256(Buffer.from(canonical(v))).toString('hex');
/** On-chain commitment to one voucher revision. No PII, no payment identifiers. `salt` prevents guessing. */
export const commitment = ({network, voucherId, merchant, cents, termsHash, owner, revision, salt}) =>
  digest(['tick-voucher', 1, network, voucherId, merchant, cents, 'USD', termsHash, owner, revision, salt]);
