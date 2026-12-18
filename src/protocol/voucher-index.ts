import { bytesToHex, equalBytes } from './bytes.js';
import type { Bytes } from './bytes.js';
import type { CryptoPort } from './crypto.js';
import { ProtocolError } from './errors.js';
import type { MerchantRegistry } from './registry.js';
import { parseP2PKH, parseRedemptionMarker, parseVoucherLockingScript } from './script.js';
import type { ScriptVerifier, SpentOutput } from './scriptcheck.js';
import { outpointKey } from './tx.js';
import type { Outpoint, TxView } from './tx.js';
import { FIELD_COUNT, VOUCHER_SATOSHIS, decodeVoucherFields, sameVoucherFields, verifyRedemptionSignature, verifyVoucherSignature } from './voucher.js';
import type { SignedVoucher } from './voucher.js';

export type Confirmation =
  | { readonly state: 'unconfirmed' }
  | { readonly state: 'confirmed'; readonly height: number; readonly blockHash: string };

export type BurnReason =
  | 'MULTIPLE_SUCCESSORS'
  | 'ALTERED_SUCCESSOR'
  | 'WRONG_SATOSHIS'
  | 'AMBIGUOUS_REDEMPTION'
  | 'REDEMPTION_NOT_AUTHORIZED'
  | 'REDEMPTION_SIGNATURE_INVALID'
  | 'NO_SUCCESSOR_OR_VALID_REDEMPTION';

export interface Transition {
  readonly kind: 'transfer' | 'redeem' | 'burn';
  readonly txid: string;
  readonly spent: Outpoint;
  readonly next?: Outpoint;
  readonly nextOwnerPubKey?: Bytes;
  readonly redeemerPubKey?: Bytes;
  readonly burnReason?: BurnReason;
}

export type VoucherStatus = 'active' | 'redeemed' | 'burned' | 'conflicted';

export interface VoucherState {
  readonly voucherId: string;
  readonly voucher: SignedVoucher;
  readonly genesis: Outpoint;
  readonly genesisConfirmation: Confirmation;
  readonly status: VoucherStatus;
  readonly current?: { readonly outpoint: Outpoint; readonly ownerPubKey: Bytes };
  readonly history: readonly (Transition & { readonly confirmation: Confirmation })[];
  readonly conflict?: { readonly at: Outpoint | 'anchor'; readonly txids: readonly string[] };
  readonly fullyConfirmed: boolean;
}

export interface AdmitOptions {
  /** Parent transactions not already indexed (e.g. the merchant funding tx behind a genesis anchor). */
  readonly sources?: readonly TxView[];
  /**
   * 'confirmed' MUST only be passed after the caller verified a merkle proof
   * against a chain tracker. Unconfirmed admission runs full script checks.
   */
  readonly confirmation?: Confirmation;
}

export interface AdmitResult {
  readonly txid: string;
  readonly admitted: boolean;
  readonly geneses: readonly string[];
  readonly spends: readonly { readonly voucherId: string; readonly spent: Outpoint; readonly kind: Transition['kind'] }[];
  readonly rejected: readonly { readonly code: string; readonly detail: string; readonly vout?: number }[];
}

interface TrackedOutput {
  readonly voucherId: string;
  readonly fields: Bytes[];
  readonly ownerPubKey: Bytes;
  readonly outpoint: Outpoint;
  readonly satoshis: bigint;
  readonly lockingScript: Bytes;
}

/**
 * Overlay-style index for TICK1 vouchers: admits transactions (like a topic
 * manager), tracks every competing spend, and derives each voucher's state on
 * demand (like a lookup service). It never treats its own view as consensus:
 * competing unconfirmed spends make a voucher `conflicted` (fail closed) until
 * exactly one spender is confirmed; disconnecting a block re-derives state.
 */
export class VoucherIndex {
  readonly #crypto: CryptoPort;
  readonly #registry: MerchantRegistry;
  readonly #verifyScript: ScriptVerifier;
  readonly #txs = new Map<string, { view: TxView; confirmation: Confirmation }>();
  readonly #sources = new Map<string, TxView>();
  readonly #tracked = new Map<string, TrackedOutput>();
  readonly #spenders = new Map<string, Set<string>>();
  readonly #transitions = new Map<string, Transition>();
  readonly #geneses = new Map<string, Map<string, { outpoint: Outpoint; voucher: SignedVoucher }>>();

  constructor(opts: { crypto: CryptoPort; registry: MerchantRegistry; verifyScript: ScriptVerifier }) {
    this.#crypto = opts.crypto;
    this.#registry = opts.registry;
    this.#verifyScript = opts.verifyScript;
  }

  hasTx(txid: string): boolean {
    return this.#txs.has(txid);
  }

  admit(tx: TxView, opts: AdmitOptions = {}): AdmitResult {
    const confirmation = opts.confirmation ?? { state: 'unconfirmed' };
    for (const s of opts.sources ?? []) this.#sources.set(s.txid, s);
    const rejected: { code: string; detail: string; vout?: number }[] = [];
    const known = this.#txs.get(tx.txid);
    if (known) {
      if (confirmation.state === 'confirmed') known.confirmation = confirmation;
      return { txid: tx.txid, admitted: true, geneses: [], spends: [], rejected };
    }
    const checkScripts = confirmation.state !== 'confirmed';

    // 1. Inputs that spend tracked voucher states. One invalid owner signature rejects the whole
    //    transaction, so a forged spend can never be recorded as a "conflict" (no griefing).
    const spentStates: { inputIndex: number; out: TrackedOutput }[] = [];
    tx.inputs.forEach((input, inputIndex) => {
      const out = this.#tracked.get(outpointKey(input.prevout));
      if (out && this.#txs.has(out.outpoint.txid)) spentStates.push({ inputIndex, out });
    });
    for (const { inputIndex, out } of spentStates) {
      if (checkScripts && !this.#verifyScript(tx, inputIndex, out)) {
        return { txid: tx.txid, admitted: false, geneses: [], spends: [], rejected: [{ code: 'SCRIPT_INVALID', detail: `input ${inputIndex} is not a valid owner signature for ${outpointKey(out.outpoint)}` }] };
      }
    }

    // 2. Classify each spend.
    const outputs = tx.outputs.map((o, vout) => ({ vout, o, lock: parseVoucherLockingScript(o.lockingScript) }));
    const markers = tx.outputs.map((o) => parseRedemptionMarker(o.lockingScript));
    const spends: { voucherId: string; spent: Outpoint; kind: Transition['kind'] }[] = [];
    const successorVouts = new Set<number>();
    const pending: { key: string; transition: Transition; successor?: TrackedOutput }[] = [];
    for (const { out } of spentStates) {
      const idBytes = out.fields[2]!;
      const candidates = outputs.filter((x) => x.lock && x.lock.fields.length === FIELD_COUNT && equalBytes(x.lock.fields[2]!, idBytes));
      candidates.forEach((c) => successorVouts.add(c.vout));
      const myMarkers = markers.filter((m) => m && equalBytes(m.voucherId, idBytes));
      const voucher = this.#voucherFor(out.voucherId);
      const base = { txid: tx.txid, spent: out.outpoint };
      let transition: Transition;
      let successor: TrackedOutput | undefined;
      if (candidates.length > 1) transition = { ...base, kind: 'burn', burnReason: 'MULTIPLE_SUCCESSORS' };
      else if (candidates.length === 1 && myMarkers.length > 0) transition = { ...base, kind: 'burn', burnReason: 'AMBIGUOUS_REDEMPTION' };
      else if (candidates.length === 1) {
        const c = candidates[0]!;
        if (!sameVoucherFields(c.lock!.fields, out.fields)) transition = { ...base, kind: 'burn', burnReason: 'ALTERED_SUCCESSOR' };
        else if (c.o.satoshis !== VOUCHER_SATOSHIS) transition = { ...base, kind: 'burn', burnReason: 'WRONG_SATOSHIS' };
        else {
          const next = { txid: tx.txid, vout: c.vout };
          transition = { ...base, kind: 'transfer', next, nextOwnerPubKey: c.lock!.ownerPubKey };
          successor = { voucherId: out.voucherId, fields: c.lock!.fields, ownerPubKey: c.lock!.ownerPubKey, outpoint: next, satoshis: c.o.satoshis, lockingScript: c.o.lockingScript };
        }
      } else if (myMarkers.length !== 1) {
        transition = { ...base, kind: 'burn', burnReason: myMarkers.length > 1 ? 'AMBIGUOUS_REDEMPTION' : 'NO_SUCCESSOR_OR_VALID_REDEMPTION' };
      } else {
        const m = myMarkers[0]!;
        if (!voucher || !this.#registry.canRedeem(voucher.merchantPubKey, m.redeemerPubKey)) transition = { ...base, kind: 'burn', burnReason: 'REDEMPTION_NOT_AUTHORIZED' };
        else if (!verifyRedemptionSignature(this.#crypto, m.redeemerPubKey, m.voucherId, out.outpoint, m.signature)) transition = { ...base, kind: 'burn', burnReason: 'REDEMPTION_SIGNATURE_INVALID' };
        else transition = { ...base, kind: 'redeem', redeemerPubKey: m.redeemerPubKey };
      }
      const entry: { key: string; transition: Transition; successor?: TrackedOutput } = { key: outpointKey(out.outpoint), transition };
      if (successor) entry.successor = successor;
      pending.push(entry);
      spends.push({ voucherId: out.voucherId, spent: out.outpoint, kind: transition.kind });
    }

    // 3. Genesis candidates: voucher-shaped outputs that are not successor candidates of a spend in this tx.
    const geneses: { voucherId: string; outpoint: Outpoint; voucher: SignedVoucher; tracked: TrackedOutput }[] = [];
    for (const x of outputs) {
      if (!x.lock || successorVouts.has(x.vout)) continue;
      const g = this.#validateGenesis(tx, x.vout, x.o.satoshis, x.o.lockingScript, x.lock, outputs, confirmation, checkScripts);
      if ('code' in g) rejected.push({ ...g, vout: x.vout });
      else geneses.push(g);
    }

    if (spends.length === 0 && geneses.length === 0) {
      return { txid: tx.txid, admitted: false, geneses: [], spends: [], rejected: rejected.length ? rejected : [{ code: 'NOT_RELEVANT', detail: 'transaction neither spends a tracked voucher nor creates a valid genesis' }] };
    }

    // 4. Commit atomically (everything above is pure).
    this.#txs.set(tx.txid, { view: tx, confirmation });
    for (const p of pending) {
      let set = this.#spenders.get(p.key);
      if (!set) this.#spenders.set(p.key, (set = new Set()));
      set.add(tx.txid);
      this.#transitions.set(`${tx.txid}|${p.key}`, p.transition);
      if (p.successor) this.#tracked.set(outpointKey(p.successor.outpoint), p.successor);
    }
    for (const g of geneses) {
      let m = this.#geneses.get(g.voucherId);
      if (!m) this.#geneses.set(g.voucherId, (m = new Map()));
      m.set(tx.txid, { outpoint: g.outpoint, voucher: g.voucher });
      this.#tracked.set(outpointKey(g.outpoint), g.tracked);
    }
    return { txid: tx.txid, admitted: true, geneses: geneses.map((g) => g.voucherId), spends, rejected };
  }

  #validateGenesis(
    tx: TxView,
    vout: number,
    satoshis: bigint,
    lockingScript: Bytes,
    lock: { ownerPubKey: Bytes; fields: Bytes[] },
    outputs: readonly { vout: number; lock: { fields: Bytes[] } | null }[],
    confirmation: Confirmation,
    checkScripts: boolean,
  ): { code: string; detail: string } | { voucherId: string; outpoint: Outpoint; voucher: SignedVoucher; tracked: TrackedOutput } {
    let voucher: SignedVoucher;
    try {
      voucher = decodeVoucherFields(lock.fields);
    } catch (e) {
      return { code: e instanceof ProtocolError ? e.code : 'BAD_FIELD', detail: (e as Error).message };
    }
    const voucherId = bytesToHex(voucher.voucherId);
    if (satoshis !== VOUCHER_SATOSHIS) return { code: 'WRONG_SATOSHIS', detail: 'voucher outputs carry exactly 1 satoshi' };
    if (outputs.filter((o) => o.lock && o.lock.fields.length === FIELD_COUNT && equalBytes(o.lock.fields[2]!, voucher.voucherId)).length !== 1) {
      return { code: 'DUPLICATE_IN_TX', detail: 'genesis must create exactly one output per voucherId' };
    }
    if (!verifyVoucherSignature(this.#crypto, voucher)) return { code: 'BAD_SIGNATURE', detail: 'merchant signature does not verify' };
    const height = confirmation.state === 'confirmed' ? confirmation.height : null;
    if (!this.#registry.honours(voucher.merchantPubKey, height)) return { code: 'MERCHANT_NOT_AUTHORIZED', detail: 'merchant key is unknown, revoked, or retired for this height' };
    const anchorIndex = tx.inputs.findIndex((i) => i.prevout.txid === voucher.anchor.txid && i.prevout.vout === voucher.anchor.vout);
    if (anchorIndex < 0) return { code: 'ANCHOR_NOT_SPENT', detail: 'genesis does not spend the signed anchor outpoint' };
    const anchorSourceTx = this.#txs.get(voucher.anchor.txid)?.view ?? this.#sources.get(voucher.anchor.txid);
    const anchorOut = anchorSourceTx?.outputs[voucher.anchor.vout];
    if (!anchorOut) return { code: 'MISSING_EVIDENCE', detail: 'anchor source transaction not supplied' };
    const pkh = parseP2PKH(anchorOut.lockingScript);
    if (!pkh || !equalBytes(pkh, this.#crypto.hash160(voucher.merchantPubKey))) return { code: 'ANCHOR_NOT_MERCHANT', detail: 'anchor is not a P2PKH output of the merchant key' };
    if (checkScripts && !this.#verifyScript(tx, anchorIndex, anchorOut as SpentOutput)) return { code: 'SCRIPT_INVALID', detail: 'anchor input signature invalid' };
    const outpoint = { txid: tx.txid, vout };
    return {
      voucherId,
      outpoint,
      voucher,
      tracked: { voucherId, fields: lock.fields, ownerPubKey: lock.ownerPubKey, outpoint, satoshis, lockingScript },
    };
  }

  #voucherFor(voucherId: string): SignedVoucher | undefined {
    const m = this.#geneses.get(voucherId);
    return m ? [...m.values()][0]?.voucher : undefined;
  }

  #confirmation(txid: string): Confirmation {
    return this.#txs.get(txid)?.confirmation ?? { state: 'unconfirmed' };
  }

  #pick(txids: readonly string[]): string | null {
    if (txids.length === 1) return txids[0]!;
    const confirmed = txids.filter((t) => this.#confirmation(t).state === 'confirmed');
    return confirmed.length === 1 ? confirmed[0]! : null;
  }

  /** Derives the current state from every admitted transaction. */
  lookup(voucherIdHex: string): VoucherState | undefined {
    const g = this.#geneses.get(voucherIdHex);
    if (!g) return undefined;
    const genesisTxids = [...g.keys()].filter((t) => this.#txs.has(t));
    if (genesisTxids.length === 0) return undefined;
    const chosen = this.#pick(genesisTxids);
    const first = g.get(chosen ?? genesisTxids[0]!)!;
    const base = { voucherId: voucherIdHex, voucher: first.voucher, genesis: first.outpoint, genesisConfirmation: this.#confirmation(first.outpoint.txid) };
    if (chosen === null) {
      return { ...base, status: 'conflicted', history: [], conflict: { at: 'anchor', txids: genesisTxids }, fullyConfirmed: false };
    }
    const history: (Transition & { confirmation: Confirmation })[] = [];
    let state = this.#tracked.get(outpointKey(first.outpoint))!;
    let fullyConfirmed = base.genesisConfirmation.state === 'confirmed';
    for (;;) {
      const key = outpointKey(state.outpoint);
      const spenders = [...(this.#spenders.get(key) ?? [])].filter((t) => this.#txs.has(t));
      if (spenders.length === 0) {
        return { ...base, status: 'active', current: { outpoint: state.outpoint, ownerPubKey: state.ownerPubKey }, history, fullyConfirmed };
      }
      const pick = this.#pick(spenders);
      if (pick === null) return { ...base, status: 'conflicted', history, conflict: { at: state.outpoint, txids: spenders }, fullyConfirmed: false };
      const t = this.#transitions.get(`${pick}|${key}`)!;
      const confirmation = this.#confirmation(pick);
      if (confirmation.state !== 'confirmed') fullyConfirmed = false;
      history.push({ ...t, confirmation });
      if (t.kind !== 'transfer') return { ...base, status: t.kind === 'redeem' ? 'redeemed' : 'burned', history, fullyConfirmed };
      state = this.#tracked.get(outpointKey(t.next!))!;
    }
  }

  voucherIds(): string[] {
    return [...this.#geneses.keys()];
  }

  /** Active and conflicted vouchers both count as outstanding liability (conservative). */
  outstandingCents(merchantId: string): bigint {
    let total = 0n;
    for (const id of this.voucherIds()) {
      const s = this.lookup(id);
      if (!s) continue;
      if ((s.status === 'active' || s.status === 'conflicted') && this.#registry.lookup(s.voucher.merchantPubKey)?.merchantId === merchantId) total += BigInt(s.voucher.cents);
    }
    return total;
  }

  markConfirmed(txid: string, height: number, blockHash: string): void {
    const t = this.#txs.get(txid);
    if (!t) throw new ProtocolError('MISSING_EVIDENCE', `unknown tx ${txid}`);
    t.confirmation = { state: 'confirmed', height, blockHash };
  }

  /** Reorg: every transaction confirmed in this block becomes unconfirmed again. */
  disconnectBlock(blockHash: string): string[] {
    const affected: string[] = [];
    for (const [txid, t] of this.#txs) {
      if (t.confirmation.state === 'confirmed' && t.confirmation.blockHash === blockHash) {
        t.confirmation = { state: 'unconfirmed' };
        affected.push(txid);
      }
    }
    return affected;
  }

  /** Remove a transaction the network rejected or dropped (e.g. lost a double-spend race). */
  evict(txid: string): boolean {
    return this.#txs.delete(txid);
  }
}
