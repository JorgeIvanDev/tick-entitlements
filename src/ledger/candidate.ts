// Decides whether a signed transaction does exactly what a reserved operation says.
// TICK1 rules come from VoucherIndex, the same code every other verifier runs.
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import type { MerchantRegistry } from '../protocol/registry.js';
import { OP, encodePush, parseP2PKH, parseScript, parseVoucherLockingScript } from '../protocol/script.js';
import { templateScriptVerifier } from '../protocol/scriptcheck.js';
import { outpointKey, parseTx } from '../protocol/tx.js';
import type { TxOutputView, TxView } from '../protocol/tx.js';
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

/** A block reward cannot be spent for 100 blocks. */
export const COINBASE_MATURITY = 100;
export const isCoinbase = (raw: Bytes): boolean => parseTx(raw, nodeCrypto.sha256).inputs[0]!.prevout.txid === '0'.repeat(64);

const verifyScript = templateScriptVerifier(nodeCrypto);

/**
 * Nodes refuse some transactions although every signature is valid. The ledger has to refuse them first:
 * otherwise the voucher would be locked behind a transaction that nobody will mine. The unlocking
 * scripts matter most, because no signature covers them, so anyone could re-encode them.
 */
function checkMineable(tx: TxView): void {
  if (tx.version !== 1) throw new Error('transaction version must be 1');
  if (tx.lockTime !== 0 && tx.inputs.some((i) => i.sequence !== 0xffffffff)) throw new Error('the transaction is not final');
  tx.inputs.forEach((input, i) => {
    const pushes = parseScript(input.unlockingScript).map((c) => encodePush(c.data ?? new Uint8Array()));
    if (!equalBytes(concatBytes(...pushes), input.unlockingScript)) throw new Error(`input ${i} is not in its shortest encoding`);
  });
  for (const { lockingScript: script, satoshis } of tx.outputs) {
    if (script[0] === OP.OP_0 && script[1] === OP.OP_RETURN) continue; // data only
    if (!parseP2PKH(script) && !parseVoucherLockingScript(script)) throw new Error('outputs must be vouchers, ordinary addresses or data');
    if (satoshis === 0n) throw new Error('only a data output may be worth nothing');
  }
}

/** The outputs a transaction spends. Throws unless every one is known, every signature is valid, the fee is enough and nodes would take it. */
function checkSpends(tx: TxView, known: ReadonlyMap<string, TxView>, minFeePerKb: number): TxOutputView[] {
  let spare = 0n;
  const spent = tx.inputs.map((input, i) => {
    const out = known.get(input.prevout.txid)?.outputs[input.prevout.vout];
    if (!out) throw new Error(`source transaction for input ${i} not supplied`);
    if (!verifyScript(tx, i, out)) throw new Error(`input ${i} signature is invalid`);
    spare += out.satoshis;
    return out;
  });
  for (const o of tx.outputs) spare -= o.satoshis;
  if (spare < 0n) throw new Error('outputs exceed inputs');
  if (spare * 1000n < BigInt(minFeePerKb) * BigInt(tx.raw.length)) throw new Error(`fee too low: ${spare} satoshis for ${tx.raw.length} bytes, need ${minFeePerKb} per 1000 bytes`);
  checkMineable(tx);
  return spent;
}
/** Transactions that supplied the ordinary (non-voucher) coins being spent. */
const coinsOf = (tx: TxView, spent: readonly TxOutputView[]): string[] => [...new Set(tx.inputs.filter((_, i) => parseP2PKH(spent[i]!.lockingScript)).map((i) => i.prevout.txid))];
const byId = (txs: readonly TxView[]): Map<string, TxView> => new Map(txs.map((t) => [t.txid, t]));

/**
 * A release makes a stuck transaction impossible: it spends one of the same inputs back to ordinary
 * addresses. It may touch no voucher at all, so it can neither move nor burn one.
 */
export function checkRelease(p: { stuck: Bytes; raw: Bytes; sources: readonly Bytes[]; minFeePerKb: number }): { tx: TxView; coins: string[] } {
  const stuck = parseStrict(p.stuck);
  const tx = parseStrict(p.raw);
  if (tx.txid === stuck.txid) throw new Error('that is the stuck transaction itself');
  const theirs = new Set(stuck.inputs.map((i) => outpointKey(i.prevout)));
  if (!tx.inputs.some((i) => theirs.has(outpointKey(i.prevout)))) throw new Error('a release must spend an input of the stuck transaction');
  const spent = checkSpends(tx, byId(p.sources.map(parseStrict)), p.minFeePerKb);
  if (![...spent, ...tx.outputs].every((o) => parseP2PKH(o.lockingScript))) throw new Error('a release may only spend and create ordinary outputs');
  return { tx, coins: coinsOf(tx, spent) };
}

/** Throws unless every input signature is valid, value is conserved, and the TICK1 effect matches. */
export function checkCandidate(p: { expected: Expected; raw: Bytes; sources: readonly Bytes[]; history: readonly ConfirmedStep[]; registry: MerchantRegistry; minFeePerKb: number }): { tx: TxView; vout: number | null; coins: string[] } {
  const { expected: want, registry } = p;
  const no = (m: string): never => { throw new Error(m); };
  const tx = parseStrict(p.raw);
  const sources = p.sources.map(parseStrict);
  const history = p.history.map((h) => ({ ...h, tx: parseStrict(h.raw), src: h.sources.map(parseStrict) }));
  const spent = checkSpends(tx, byId([...sources, ...history.flatMap((h) => [h.tx, ...h.src])]), p.minFeePerKb);
  // Anything else could be an output that does not exist, and coinsOf would not report it.
  if (tx.inputs.some((i, n) => !parseP2PKH(spent[n]!.lockingScript) && (want.kind === 'issue' || outpointKey(i.prevout) !== want.outpoint))) no('candidate may spend only the reserved voucher and ordinary coins');
  // Steps of this voucher's own history are already proven.
  const coins = coinsOf(tx, spent).filter((id) => !history.some((h) => h.tx.txid === id));
  // Otherwise nothing but the voucher itself could release this transaction if it got stuck.
  if (want.kind !== 'issue' && !spent.some((o) => parseP2PKH(o.lockingScript))) no('a separate fee input is required');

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
    return { tx, vout: state.genesis.vout, coins };
  }
  const s = r.spends[0];
  if (r.geneses.length !== 0 || r.spends.length !== 1 || !s || s.voucherId !== want.voucherId || outpointKey(s.spent) !== want.outpoint) no('candidate must spend exactly the reserved voucher');
  const last = state.history.at(-1);
  if (s!.kind !== want.kind) no(`candidate would ${s!.kind} the voucher (${last?.burnReason ?? 'wrong kind'})`);
  if (want.kind === 'redeem') return { tx, vout: null, coins };
  if (!last?.next || !last.nextOwnerPubKey || bytesToHex(last.nextOwnerPubKey) !== want.newOwner) no('voucher locked to a different owner');
  return { tx, vout: last!.next!.vout, coins };
}

export const fromHex = (h: string): Bytes => hexToBytes(h);
