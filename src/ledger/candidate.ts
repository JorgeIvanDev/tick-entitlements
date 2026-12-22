// Decides whether a signed transaction does exactly what a reserved operation says.
// TICK1 rules come from VoucherIndex, the same code every other verifier runs.
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import type { MerchantRegistry } from '../protocol/registry.js';
import { templateScriptVerifier } from '../protocol/scriptcheck.js';
import { outpointKey, parseTx } from '../protocol/tx.js';
import type { TxView } from '../protocol/tx.js';
import { VoucherIndex } from '../protocol/voucher-index.js';

export interface ConfirmedStep {
  readonly raw: Bytes;
  readonly sources: readonly Bytes[];
  readonly height: number;
  readonly blockHash: string;
}
export type Expected =
  | { readonly kind: 'issue'; readonly voucherId: string; readonly merchant: string; readonly cents: number; readonly termsHash: string; readonly owner: string }
  | { readonly kind: 'transfer'; readonly voucherId: string; readonly outpoint: string; readonly newOwner: string }
  | { readonly kind: 'redeem'; readonly voucherId: string; readonly outpoint: string };

export function parseStrict(raw: Bytes): TxView {
  if (raw.length === 64) throw new Error('64-byte transactions are refused');
  const tx = parseTx(raw, nodeCrypto.sha256);
  if (new Set(tx.inputs.map((i) => outpointKey(i.prevout))).size !== tx.inputs.length) throw new Error('duplicate input');
  return tx;
}

const verifyScript = templateScriptVerifier(nodeCrypto);

/** Throws unless every input signature is valid, value is conserved, and the TICK1 effect matches. */
export function checkCandidate(p: { expected: Expected; raw: Bytes; sources: readonly Bytes[]; history: readonly ConfirmedStep[]; registry: MerchantRegistry }): { tx: TxView; vout: number | null } {
  const { expected: want, registry } = p;
  const no = (m: string): never => { throw new Error(m); };
  const tx = parseStrict(p.raw);
  const known = new Map<string, TxView>();
  const sources = p.sources.map(parseStrict);
  const history = p.history.map((h) => ({ ...h, tx: parseStrict(h.raw), src: h.sources.map(parseStrict) }));
  for (const s of [...sources, ...history.flatMap((h) => [h.tx, ...h.src])]) known.set(s.txid, s);

  let spare = 0n;
  tx.inputs.forEach((input, i) => {
    const spent = known.get(input.prevout.txid)?.outputs[input.prevout.vout] ?? no(`source transaction for input ${i} not supplied`);
    if (!verifyScript(tx, i, spent)) no(`input ${i} signature is invalid`);
    spare += spent.satoshis;
  });
  for (const o of tx.outputs) spare -= o.satoshis;
  if (spare < 0n) no('outputs exceed inputs');

  const index = new VoucherIndex({ crypto: nodeCrypto, registry, verifyScript });
  for (const h of history) {
    const r = index.admit(h.tx, { sources: h.src, confirmation: { state: 'confirmed', height: h.height, blockHash: h.blockHash } });
    if (!r.admitted) no(`voucher history is no longer honoured: ${r.rejected[0]?.code}`);
  }
  const r = index.admit(tx, { sources });
  if (!r.admitted) no(`not a valid TICK1 transition: ${r.rejected[0]?.code}`);
  const state = index.lookup(want.voucherId) ?? no('voucher not found in candidate');

  if (want.kind === 'issue') {
    if (r.spends.length !== 0 || r.geneses.length !== 1 || r.geneses[0] !== want.voucherId) no('candidate must create exactly the reserved voucher');
    const v = state.voucher;
    if (!registry.canIssue(v.merchantPubKey) || registry.lookup(v.merchantPubKey)?.merchantId !== want.merchant) no('voucher signed by another merchant');
    if (v.cents !== want.cents || bytesToHex(v.termsDigest) !== want.termsHash) no('voucher terms differ from the reservation');
    if (!state.current || bytesToHex(state.current.ownerPubKey) !== want.owner) no('voucher locked to a different owner');
    return { tx, vout: state.genesis.vout };
  }
  const s = r.spends[0];
  if (r.geneses.length !== 0 || r.spends.length !== 1 || !s || s.voucherId !== want.voucherId || outpointKey(s.spent) !== want.outpoint) no('candidate must spend exactly the reserved voucher');
  const last = state.history.at(-1);
  if (s!.kind !== want.kind) no(`candidate would ${s!.kind} the voucher (${last?.burnReason ?? 'wrong kind'})`);
  if (want.kind === 'redeem') return { tx, vout: null };
  if (!last?.next || !last.nextOwnerPubKey || bytesToHex(last.nextOwnerPubKey) !== want.newOwner) no('voucher locked to a different owner');
  return { tx, vout: last!.next!.vout };
}

export const fromHex = (h: string): Bytes => hexToBytes(h);
