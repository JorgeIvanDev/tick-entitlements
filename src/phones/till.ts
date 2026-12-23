// A shop phone and a customer phone. The shop issues a voucher to the customer's key, and later both
// sign its redemption. They have no server in common: each reads BSV testnet through the relay, and
// they pass codes to each other by camera (links.ts). The shop pays every fee.
//
// Built on the protocol core, so the same code runs with node:crypto in tests and with @bsv/sdk in browsers.
import { bytesToHex, concatBytes, equalBytes, hexToBytes, reverseBytes, u32le, u64le } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import type { CryptoPort } from '../protocol/crypto.js';
import { MerchantRegistry } from '../protocol/registry.js';
import { buildP2PKH, buildRedemptionMarker, buildVoucherLockingScript, encodePush, parseVoucherLockingScript } from '../protocol/script.js';
import { SIGHASH_ALL_FORKID } from '../protocol/tx.js';
import { signInput, templateScriptVerifier } from '../protocol/scriptcheck.js';
import type { SpentOutput } from '../protocol/scriptcheck.js';
import { finalizeTx, outpointKey, parseTxHex } from '../protocol/tx.js';
import type { Outpoint, TxView, UnsignedTx } from '../protocol/tx.js';
import { VoucherIndex } from '../protocol/voucher-index.js';
import { decodeVoucherFields, encodeVoucherFields, newVoucherId, sameVoucherFields, signRedemption, signVoucherTerms, termsDigestOf, verifyRedemptionSignature } from '../protocol/voucher.js';
import type { SignedVoucher } from '../protocol/voucher.js';
import { refusedOutright, verdictOf } from '../chain/tx-status.js';
import type { RedeemRequest } from './links.js';

export const SHOP_TERMS = [
  'Shop voucher (TICK1, BSV testnet demonstration).',
  'Worth the amount shown, once and in full, at the shop that issued it.',
  'No expiry. No fees. Not cash.',
  'Testnet only: this voucher has no monetary value.',
].join('\n');

/** What the phones need from testnet. `TestnetClient` provides it. */
export interface Net {
  rawTx(txid: string): Promise<string>;
  utxos(address: string): Promise<{ txid: string; vout: number; satoshis: number; height: number }[]>;
  /** The transaction that spent this output, mined or not, or null. */
  spentBy(txid: string, vout: number): Promise<string | null>;
  broadcastEf(hex: string): Promise<{ ok: boolean; status: string; detail: string }>;
  broadcastStatus(txid: string): Promise<Record<string, unknown>>;
}
export interface Keys { readonly privateKeyBytes: Bytes; readonly publicKey: Bytes; readonly pubKeyHash: Bytes }
export interface Coin { readonly txid: string; readonly vout: number; readonly satoshis: number; readonly height?: number }
/** A signed transaction with the outputs it spends, which the broadcaster wants to see. */
export interface Built { readonly tx: TxView; readonly spent: readonly SpentOutput[] }
export interface HeldVoucher {
  readonly id: string; readonly voucher: SignedVoucher; readonly at: Outpoint; readonly owner: Bytes;
  /** Every transaction from the issue to here, and the others needed to check their signatures. */
  readonly steps: readonly TxView[]; readonly sources: readonly TxView[];
}
/** Something is wrong with what was scanned. The message is meant for the person holding the phone. */
export class Refused extends Error {}
const refuse = (m: string): never => { throw new Refused(m); };

const SATOSHIS_PER_BYTE = 0.1;
/** A coin has to pay for one transaction and leave a usable coin behind. */
export const MIN_COIN = 300;
const P2PKH_INPUT = 149, P2PKH_OUTPUT = 34;
const FINAL = 0xffffffff;
const feeFor = (bytes: number): bigint => BigInt(Math.ceil(bytes * SATOSHIS_PER_BYTE));
const empty = new Uint8Array(0);
const lockOf = (k: { pubKeyHash: Bytes }): Bytes => buildP2PKH(k.pubKeyHash);

/** Confirmed coins first, then the smallest that will do, so that big coins stay whole. `held` coins are promised to someone. */
export function pickCoin(coins: readonly Coin[], held: ReadonlySet<string>): Coin | undefined {
  const free = coins.filter((c) => c.satoshis >= MIN_COIN && !held.has(outpointKey(c)));
  return free.sort((a, b) => Number((b.height ?? 0) > 0) - Number((a.height ?? 0) > 0) || a.satoshis - b.satoshis)[0];
}

/** Extended Format (BRC-30): the standard format plus a marker, and each spent output's value and script after its input. */
export function extendedHex({ tx, spent }: Built): string {
  const n = (x: number): Bytes => (x < 0xfd ? Uint8Array.of(x) : Uint8Array.of(0xfd, x & 0xff, x >>> 8));
  const script = (s: Bytes): Bytes => concatBytes(n(s.length), s);
  return bytesToHex(concatBytes(
    u32le(tx.version), Uint8Array.of(0, 0, 0, 0, 0, 0xef), n(tx.inputs.length),
    ...tx.inputs.map((i, k) => concatBytes(reverseBytes(hexToBytes(i.prevout.txid)), u32le(i.prevout.vout), script(i.unlockingScript), u32le(i.sequence), u64le(spent[k]!.satoshis), script(spent[k]!.lockingScript))),
    n(tx.outputs.length), ...tx.outputs.map((o) => concatBytes(u64le(o.satoshis), script(o.lockingScript))), u32le(tx.lockTime),
  ));
}

/**
 * The shop issues a voucher locked to the customer's key. A second output of 1 satoshi goes to the
 * customer's ordinary address; that is how their phone finds the voucher without being told.
 * `parts` splits the change, so that the shop can have several things under way at once.
 */
export function issueVoucher(p: { crypto: CryptoPort; shop: Keys; coin: Coin; customer: Bytes; cents: number; parts?: number; voucherId?: Bytes }): Built & { voucherId: string } {
  const { crypto, shop, coin, parts = 1 } = p;
  if (!crypto.isValidPublicKey(p.customer)) refuse('This is not a valid customer code.');
  const voucher = signVoucherTerms(crypto, shop.privateKeyBytes, { network: 'test', voucherId: p.voucherId ?? newVoucherId(crypto), merchantPubKey: shop.publicKey, cents: p.cents, currency: 'USD', termsDigest: termsDigestOf(crypto, SHOP_TERMS), anchor: { txid: coin.txid, vout: coin.vout } });
  const lock = buildVoucherLockingScript(p.customer, encodeVoucherFields(voucher));
  const left = BigInt(coin.satoshis) - 2n - feeFor(10 + P2PKH_INPUT + 11 + lock.length + P2PKH_OUTPUT * (1 + parts));
  if (left < BigInt(parts)) refuse('The shop does not have enough test coins.');
  const share = left / BigInt(parts), spent = [{ satoshis: BigInt(coin.satoshis), lockingScript: lockOf(shop) }];
  const tx: UnsignedTx = { version: 1, lockTime: 0, inputs: [{ prevout: { txid: coin.txid, vout: coin.vout }, unlockingScript: empty, sequence: FINAL }], outputs: [
    { satoshis: 1n, lockingScript: lock },
    { satoshis: 1n, lockingScript: buildP2PKH(crypto.hash160(p.customer)) },
    ...Array.from({ length: parts }, (_, i) => ({ satoshis: share + (i === 0 ? left % BigInt(parts) : 0n), lockingScript: lockOf(shop) })),
  ] };
  const unlockingScript = concatBytes(encodePush(signInput(crypto, shop.privateKeyBytes, tx, 0, spent[0]!)), encodePush(shop.publicKey));
  return { voucherId: bytesToHex(voucher.voucherId), spent, tx: finalizeTx({ ...tx, inputs: [{ ...tx.inputs[0]!, unlockingScript }] }, crypto.sha256) };
}

const MAX_STEPS = 30;
/**
 * Reads a voucher from the chain and follows it back to its issue, checking every signature on the way.
 * `shop`: accept only vouchers issued by this key. Without it, the issuer is whoever signed the voucher,
 * which the caller must show rather than vouch for.
 */
export async function readVoucher(p: { crypto: CryptoPort; net: Pick<Net, 'rawTx'>; at: Outpoint; shop?: Bytes }): Promise<HeldVoucher> {
  const { crypto } = p, seen = new Map<string, TxView>();
  const get = async (txid: string): Promise<TxView> => {
    const tx = seen.get(txid) ?? parseTxHex(await p.net.rawTx(txid), crypto.sha256);
    if (tx.txid !== txid) throw new Error('the explorer returned a different transaction');
    seen.set(txid, tx);
    return tx;
  };
  const steps: TxView[] = [], sources: TxView[] = [];
  const first = parseVoucherLockingScript((await get(p.at.txid)).outputs[p.at.vout]?.lockingScript ?? empty) ?? refuse('This code does not point to a voucher.');
  const voucher = ((): SignedVoucher => { try { return decodeVoucherFields(first.fields); } catch { return refuse('This is not a valid voucher.'); } })();
  if (p.shop && !equalBytes(voucher.merchantPubKey, p.shop)) refuse('This voucher is from another shop.');
  for (let at: Outpoint | null = p.at; at; ) {
    if (steps.length >= MAX_STEPS) refuse('This voucher has changed hands too many times to check here.');
    const tx = await get(at.txid);
    steps.unshift(tx);
    if (tx.inputs.some((i) => outpointKey(i.prevout) === outpointKey(voucher.anchor))) { sources.push(await get(voucher.anchor.txid)); break; }
    let from: Outpoint | null = null;
    for (const { prevout } of tx.inputs) {
      const parent = await get(prevout.txid), lock = parseVoucherLockingScript(parent.outputs[prevout.vout]?.lockingScript ?? empty);
      if (lock && sameVoucherFields(lock.fields, first.fields)) from = prevout; else sources.push(parent);
    }
    at = from ?? refuse('This voucher was not issued by the shop it names.');
  }
  const held = { id: bytesToHex(voucher.voucherId), voucher, at: p.at, owner: first.ownerPubKey, steps, sources };
  const now = indexOf(crypto, held).lookup(held.id);
  if (now?.status !== 'active' || !now.current || outpointKey(now.current.outpoint) !== outpointKey(p.at)) refuse('This is not a valid voucher.');
  return held;
}
function indexOf(crypto: CryptoPort, v: HeldVoucher): VoucherIndex {
  const key = v.voucher.merchantPubKey, index = new VoucherIndex({ crypto, verifyScript: templateScriptVerifier(crypto), registry: new MerchantRegistry([{ merchantId: 'shop', displayName: 'shop', publicKey: key, status: 'active' }], crypto) });
  for (const tx of v.steps) index.admit(tx, { sources: v.sources });
  return index;
}

/** The redemption both sides sign: the voucher and the shop's coin go in, the shop's signed consent and its change come out. */
function redemption(v: HeldVoucher, r: Pick<RedeemRequest, 'coin' | 'change' | 'consent'>, shopHash: Bytes): UnsignedTx {
  return { version: 1, lockTime: 0, inputs: [v.at, r.coin].map((prevout) => ({ prevout, unlockingScript: empty, sequence: FINAL })), outputs: [
    { satoshis: 0n, lockingScript: buildRedemptionMarker(v.voucher.voucherId, v.voucher.merchantPubKey, r.consent) },
    { satoshis: r.change, lockingScript: buildP2PKH(shopHash) },
  ] };
}
const typed = (der: Bytes): Bytes => concatBytes(der, Uint8Array.of(SIGHASH_ALL_FORKID));
const spentVoucher = (v: HeldVoucher): SpentOutput => v.steps.at(-1)!.outputs[v.at.vout]!;

/** Shop: accept a voucher. Signs everything but the customer's part. Nothing is final until the customer signs too. */
export function requestRedemption(p: { crypto: CryptoPort; shop: Keys; voucher: HeldVoucher; coin: Coin }): RedeemRequest {
  const { crypto, shop, voucher: v } = p;
  if (!equalBytes(v.voucher.merchantPubKey, shop.publicKey)) refuse('This voucher is from another shop.');
  const coin = { txid: p.coin.txid, vout: p.coin.vout }, { signature: consent } = signRedemption(crypto, shop.privateKeyBytes, v.voucher.voucherId, v.at);
  const marker = buildRedemptionMarker(v.voucher.voucherId, shop.publicKey, consent);
  const change = BigInt(p.coin.satoshis) + 1n - feeFor(10 + 115 + P2PKH_INPUT + 9 + marker.length + P2PKH_OUTPUT);
  if (change < 1n) refuse('The shop does not have enough test coins.');
  const signed = signInput(crypto, shop.privateKeyBytes, redemption(v, { coin, change, consent }, shop.pubKeyHash), 1, { satoshis: BigInt(p.coin.satoshis), lockingScript: lockOf(shop) });
  return { voucherId: v.voucher.voucherId, coin, change, consent, coinSignature: signed.slice(0, -1) };
}

/** Customer: check that the request only redeems this voucher at the shop that issued it, then sign. */
export async function approveRedemption(p: { crypto: CryptoPort; net: Pick<Net, 'rawTx'>; customer: Keys; voucher: HeldVoucher; request: RedeemRequest }): Promise<Built> {
  const { crypto, customer, voucher: v, request: r } = p, shopKey = v.voucher.merchantPubKey, shopHash = crypto.hash160(shopKey);
  if (!equalBytes(v.owner, customer.publicKey) || !equalBytes(r.voucherId, v.voucher.voucherId)) refuse('This request is for another voucher.');
  if (!verifyRedemptionSignature(crypto, shopKey, r.voucherId, v.at, r.consent)) refuse('This request was not made by the shop that issued the voucher.');
  const source = parseTxHex(await p.net.rawTx(r.coin.txid), crypto.sha256), coin = source.txid === r.coin.txid ? source.outputs[r.coin.vout] : undefined;
  if (!coin) return refuse('The shop\'s coin could not be found. Ask the shop to try again.');
  const tx = redemption(v, r, shopHash), spent = [spentVoucher(v), coin];
  const scripts = [encodePush(signInput(crypto, customer.privateKeyBytes, tx, 0, spent[0]!)), concatBytes(encodePush(typed(r.coinSignature)), encodePush(shopKey))];
  const built = { spent, tx: finalizeTx({ ...tx, inputs: tx.inputs.map((i, n) => ({ ...i, unlockingScript: scripts[n]! })) }, crypto.sha256) };
  if (!templateScriptVerifier(crypto)(built.tx, 1, coin)) refuse('The shop\'s part of this request is not valid. Ask the shop to try again.');
  const result = indexOf(crypto, v).admit(built.tx, { sources: [source] });
  if (result.spends.length !== 1 || result.spends[0]!.kind !== 'redeem') refuse('This request would destroy your voucher instead of using it.');
  return built;
}

export type Outcome = { readonly verdict: 'accepted' | 'refused' | 'undecided'; readonly status: string; readonly detail: string };
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Sends the same bytes until the network takes or refuses them. 'undecided' is not a failure: send the same bytes again later. */
export async function deliver(net: Pick<Net, 'broadcastEf' | 'broadcastStatus'>, txid: string, hex: string, o: { pollMs?: number; waitMs?: number } = {}): Promise<Outcome> {
  const { pollMs = 1_500, waitMs = 45_000 } = o, until = Date.now() + waitMs;
  let last = { status: 'NOT_SENT', detail: '' }, sent = false;
  for (;;) {
    try {
      if (!sent) {
        const r = await net.broadcastEf(hex);
        last = { status: r.status, detail: r.detail };
        if (!r.ok && refusedOutright(r.status)) {
          // The same bytes may have got through earlier, before a reply was lost.
          const known = verdictOf(String((await net.broadcastStatus(txid)).txStatus ?? ''));
          return { verdict: known === 'accepted' ? 'accepted' : 'refused', ...last };
        }
        sent = r.ok;
      } else {
        const s = await net.broadcastStatus(txid);
        last = { status: String(s.txStatus ?? 'UNKNOWN'), detail: String(s.extraInfo ?? '') };
      }
      const verdict = verdictOf(last.status);
      if (verdict !== 'undecided') return { verdict, ...last };
    } catch (e) { last = { status: 'UNREACHABLE', detail: (e as Error).message }; }
    if (Date.now() > until) return { verdict: 'undecided', ...last };
    await pause(pollMs);
  }
}

/** Shop: what happened to a voucher output. Reads the chain, never the customer's screen. */
export async function whatHappened(p: { crypto: CryptoPort; net: Pick<Net, 'rawTx' | 'spentBy'>; voucher: HeldVoucher }): Promise<{ state: 'waiting' } | { state: 'redeemed' | 'moved'; txid: string }> {
  const txid = await p.net.spentBy(p.voucher.at.txid, p.voucher.at.vout);
  if (!txid) return { state: 'waiting' };
  const tx = parseTxHex(await p.net.rawTx(txid), p.crypto.sha256);
  if (tx.txid !== txid) throw new Error('the explorer returned a different transaction');
  const r = indexOf(p.crypto, p.voucher).admit(tx);
  if (!r.admitted) throw new Error('the explorer named a transaction that does not spend this voucher');
  return { state: r.spends.some((s) => s.voucherId === p.voucher.id && s.kind === 'redeem') ? 'redeemed' : 'moved', txid };
}

/** Customer: vouchers that arrived since last time. `known`: transactions already looked at. A spam payment is skipped, not an error. */
export async function findVouchers(p: { crypto: CryptoPort; net: Pick<Net, 'rawTx' | 'utxos'>; customer: Keys; address: string; known: ReadonlySet<string> }): Promise<{ found: HeldVoucher[]; looked: string[] }> {
  const found: HeldVoucher[] = [], looked: string[] = [];
  for (const txid of new Set((await p.net.utxos(p.address)).map((u) => u.txid))) {
    if (p.known.has(txid)) continue;
    const tx = parseTxHex(await p.net.rawTx(txid), p.crypto.sha256);
    for (const [vout, o] of tx.outputs.entries()) {
      const lock = parseVoucherLockingScript(o.lockingScript);
      if (!lock || !equalBytes(lock.ownerPubKey, p.customer.publicKey)) continue;
      try { found.push(await readVoucher({ crypto: p.crypto, net: p.net, at: { txid, vout } })); } catch (e) { if (!(e instanceof Refused)) throw e; }
    }
    looked.push(txid);
  }
  return { found, looked };
}
