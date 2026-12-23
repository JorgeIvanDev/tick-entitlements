// The testnet demonstration, shared by the Node CLI (src/cli/lifecycle.ts) and
// the browser demo (web/). Every step records what was expected, what the
// network and the verifiers actually did, and the txid when one exists.
import type { Transaction } from '@bsv/sdk';
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import { ProtocolError } from '../protocol/errors.js';
import { explorerTxUrl } from '../protocol/network.js';
import { ChallengeBook, signPresentation } from '../protocol/presentation.js';
import { MerchantRegistry } from '../protocol/registry.js';
import { templateScriptVerifier } from '../protocol/scriptcheck.js';
import { VoucherIndex } from '../protocol/voucher-index.js';
import type { VoucherState } from '../protocol/voucher-index.js';
import { termsDigestOf } from '../protocol/voucher.js';
import { TestnetKey, buildIssueTx, buildRedeemTx, buildSplitTx, buildTransferTx, sdkScriptVerifier, txView, verifyScriptsLocally } from './sdk.js';
import type { SourceUtxo } from './sdk.js';
import { sdkCrypto } from './sdk-crypto.js';
import type { BroadcastResult, TestnetClient } from './testnet.js';
import { refusedOutright, verdictOf } from './tx-status.js';

export const DEMO_TERMS = [
  'Cafe Tick $25.00 voucher (TICK1, BSV testnet demonstration).',
  'Redeemable once, in full, for food and drink at Cafe Tick.',
  'No expiry. No fees. Transferable by the holder. Not cash.',
  'Testnet only: this voucher has no monetary value.',
].join('\n');

export const ROLES = ['merchant', 'sponsor', 'alice', 'bob', 'eve'] as const;
export type Role = (typeof ROLES)[number];
export type DemoKeys = Record<Role, TestnetKey>;

export interface StepRecord {
  readonly step: string;
  readonly expectation: 'accept' | 'reject';
  readonly outcome: 'accepted' | 'rejected' | 'error';
  readonly passed: boolean;
  readonly note: string;
  readonly txid?: string;
  readonly explorer?: string;
  readonly broadcast?: BroadcastResult;
  readonly finalStatus?: string;
  readonly localScriptCheck?: boolean;
  readonly indexVerdict?: string;
}

const SPLIT_EACH = 1_000;
const MERCHANT_SLOTS = 5;
const SPONSOR_SLOTS = 5;
export const MIN_FUNDING = SPLIT_EACH * (MERCHANT_SLOTS + SPONSOR_SLOTS) + 2_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export class DemoRun {
  readonly records: StepRecord[] = [];
  readonly index: VoucherIndex;
  readonly registry: MerchantRegistry;
  readonly keys: DemoKeys;
  readonly client: TestnetClient;
  readonly log: (line: string) => void;
  readonly challenges: ChallengeBook;
  #merchantSlots: SourceUtxo[] = [];
  #sponsorSlots: SourceUtxo[] = [];
  #splitTx?: Transaction;
  #fundingParent?: Transaction;
  readonly txs = new Map<string, Transaction>();
  voucherA?: { id: string; genesis: Transaction; current: SourceUtxo };
  voucherB?: { id: string; genesis: Transaction; current: SourceUtxo };

  readonly #pollMs: number;
  readonly #waitMs: number;

  constructor(keys: DemoKeys, client: TestnetClient, log: (line: string) => void = () => {}, timing: { pollMs?: number; waitMs?: number } = {}) {
    this.#pollMs = timing.pollMs ?? 2_000;
    this.#waitMs = timing.waitMs ?? 60_000;
    this.keys = keys;
    this.client = client;
    this.log = log;
    this.registry = new MerchantRegistry([{ merchantId: 'cafe-tick', displayName: 'Cafe Tick (testnet)', publicKey: keys.merchant.publicKey, status: 'active' }], sdkCrypto);
    this.index = new VoucherIndex({ crypto: sdkCrypto, registry: this.registry, verifyScript: templateScriptVerifier(sdkCrypto) });
    this.challenges = new ChallengeBook(sdkCrypto, keys.merchant.publicKey, { ttlSeconds: 120 });
  }

  #record(r: StepRecord): StepRecord {
    this.records.push(r);
    this.log(`${r.passed ? 'PASS' : 'FAIL'} ${r.step}: ${r.outcome}${r.txid ? ` ${r.txid}` : ''} — ${r.note}`);
    return r;
  }

  /** Polls the broadcaster until the network has accepted or refused the transaction, or time runs out. */
  async #settle(txid: string): Promise<{ status: string; info: string }> {
    const deadline = Date.now() + this.#waitMs;
    let last = { status: 'UNKNOWN', info: '' };
    for (;;) {
      try {
        const s = await this.client.broadcastStatus(txid);
        last = { status: typeof s.txStatus === 'string' ? s.txStatus : `HTTP_${String(s.status ?? s.httpStatus ?? '?')}`, info: typeof s.extraInfo === 'string' ? s.extraInfo.slice(0, 200) : '' };
        if (verdictOf(last.status) !== 'undecided') return last;
      } catch {
        /* keep polling */
      }
      if (Date.now() >= deadline) return last;
      await sleep(this.#pollMs);
    }
  }

  async #send(step: string, tx: Transaction, expectation: 'accept' | 'reject', note: string, indexVerdict?: string): Promise<StepRecord> {
    const localScriptCheck = verifyScriptsLocally(tx);
    const txid = tx.id('hex');
    let broadcast: BroadcastResult = { ok: false, status: 'NOT_SENT', detail: '' };
    // An overloaded or unreachable broadcaster queued nothing, so the same bytes are sent again.
    for (let n = 1; n <= 4; n++) {
      try {
        broadcast = await this.client.broadcast(tx);
      } catch (e) {
        broadcast = { ok: false, status: 'UNREACHABLE', detail: (e as Error).message };
      }
      if (broadcast.ok || refusedOutright(broadcast.status)) break;
      if (n < 4) await sleep(this.#pollMs * n);
    }
    let finalStatus = broadcast.status;
    let info = '';
    let verdict = broadcast.ok ? 'undecided' : refusedOutright(broadcast.status) ? 'refused' : 'undecided';
    if (broadcast.ok) {
      ({ status: finalStatus, info } = await this.#settle(txid));
      verdict = verdictOf(finalStatus);
      // PENDING_RETRY means every delivery failed. That is enough for an attack; a real step must be accepted.
      if (expectation === 'reject' && finalStatus === 'PENDING_RETRY') verdict = 'refused';
    }
    const accepted = verdict === 'accepted';
    if (accepted) this.txs.set(txid, tx);
    const rec: StepRecord = {
      step,
      expectation,
      outcome: accepted ? 'accepted' : verdict === 'refused' ? 'rejected' : 'error',
      passed: expectation === 'accept' ? accepted : verdict === 'refused',
      note: `${note}${verdict === 'undecided' ? `. The network gave no decision (${finalStatus})` : ''}${info ? `. ${info}` : ''}`,
      txid,
      broadcast,
      finalStatus,
      localScriptCheck,
      ...(accepted ? { explorer: explorerTxUrl(txid) } : {}),
      ...(indexVerdict ? { indexVerdict } : {}),
    };
    return this.#record(rec);
  }

  async balance(): Promise<number> {
    return (await this.client.utxos(this.keys.merchant.address)).reduce((s, u) => s + u.satoshis, 0);
  }

  /** Step 1: split the faucet UTXO into fee/anchor slots for the merchant and the fee sponsor. */
  async prepare(): Promise<StepRecord> {
    const utxos = (await this.client.utxos(this.keys.merchant.address)).sort((a, b) => b.satoshis - a.satoshis);
    const best = utxos[0];
    if (!best || best.satoshis < MIN_FUNDING) {
      return this.#record({ step: 'prepare: split funding', expectation: 'accept', outcome: 'error', passed: false, note: `merchant needs one UTXO of at least ${MIN_FUNDING} sat; found ${best?.satoshis ?? 0}` });
    }
    this.#fundingParent = await this.client.transaction(best.txid);
    const recipients = [...Array(MERCHANT_SLOTS).fill(this.keys.merchant), ...Array(SPONSOR_SLOTS).fill(this.keys.sponsor)] as TestnetKey[];
    const split = await buildSplitTx({ payer: this.keys.merchant, source: { sourceTransaction: this.#fundingParent, vout: best.vout }, recipients, satoshisEach: SPLIT_EACH });
    const rec = await this.#send('prepare: split funding', split, 'accept', `faucet UTXO ${best.txid}:${best.vout} (${best.satoshis} sat) split into ${MERCHANT_SLOTS} merchant and ${SPONSOR_SLOTS} sponsor slots`);
    if (rec.outcome === 'accepted') {
      this.#splitTx = split;
      this.#merchantSlots = Array.from({ length: MERCHANT_SLOTS }, (_, i) => ({ sourceTransaction: split, vout: i }));
      this.#sponsorSlots = Array.from({ length: SPONSOR_SLOTS }, (_, i) => ({ sourceTransaction: split, vout: MERCHANT_SLOTS + i }));
    }
    return rec;
  }

  #slot(kind: 'merchant' | 'sponsor'): SourceUtxo {
    const s = (kind === 'merchant' ? this.#merchantSlots : this.#sponsorSlots).shift();
    if (!s) throw new ProtocolError('MISSING_EVIDENCE', `no ${kind} slot left; run prepare first`);
    return s;
  }

  #admit(tx: Transaction): string {
    const r = this.index.admit(txView(tx), { sources: [txView(this.#splitTx!)] });
    if (!r.admitted) return `rejected: ${r.rejected.map((x) => x.code).join(', ')}`;
    return [...r.geneses.map((g) => `genesis ${g.slice(0, 8)}…`), ...r.spends.map((s) => `${s.kind} ${s.voucherId.slice(0, 8)}…`)].join('; ');
  }

  async #issue(to: TestnetKey, label: string): Promise<{ id: string; genesis: Transaction; current: SourceUtxo } | undefined> {
    const { tx, voucher } = await buildIssueTx({ merchant: this.keys.merchant, anchor: this.#slot('merchant'), recipientPubKey: to.publicKey, cents: 2500, termsDigest: termsDigestOf(sdkCrypto, DEMO_TERMS) });
    const verdict = this.#admit(tx);
    const rec = await this.#send(label, tx, 'accept', '$25.00 voucher signed by the merchant key, anchored to a merchant UTXO, locked to the recipient key', verdict);
    if (rec.outcome !== 'accepted') return undefined;
    return { id: bytesToHex(voucher.voucherId), genesis: tx, current: { sourceTransaction: tx, vout: 0 } };
  }

  /** Step 2: merchant issues voucher A to alice. */
  async issueA(): Promise<StepRecord> {
    const v = await this.#issue(this.keys.alice, 'issue voucher A to alice');
    if (v) this.voucherA = v;
    return this.records.at(-1)!;
  }

  /** Step 3: alice transfers voucher A to bob (sponsor pays the fee). */
  async transferAtoBob(): Promise<StepRecord> {
    const a = this.#need(this.voucherA);
    const tx = await buildTransferTx({ voucher: a.current, owner: this.keys.alice, newOwnerPubKey: this.keys.bob.publicKey, feeSource: this.#slot('sponsor'), feePayer: this.keys.sponsor });
    const verdict = this.#admit(tx);
    const rec = await this.#send('transfer voucher A: alice -> bob', tx, 'accept', 'alice signs the voucher input; one successor with byte-identical fields', verdict);
    if (rec.outcome === 'accepted') a.current = { sourceTransaction: tx, vout: 0 };
    return rec;
  }

  /** Step 4: eve tries to move bob's voucher with her own key. */
  async unauthorizedTransfer(): Promise<StepRecord> {
    const a = this.#need(this.voucherA);
    const tx = await buildTransferTx({ voucher: a.current, owner: this.keys.eve, newOwnerPubKey: this.keys.eve.publicKey, feeSource: this.#sponsorSlots[0]!, feePayer: this.keys.sponsor });
    const verdict = this.#admit(tx);
    return this.#send('unauthorized transfer: eve signs bob\'s voucher', tx, 'reject', 'signature is valid ECDSA but not by the key that locks the voucher', verdict);
  }

  /** Step 5: voucher B, then two conflicting transfers of it signed by its owner. */
  async doubleSpend(): Promise<StepRecord[]> {
    const b = await this.#issue(this.keys.alice, 'issue voucher B to alice (for the conflict test)');
    if (!b) return [this.records.at(-1)!];
    this.voucherB = b;
    const toBob = await buildTransferTx({ voucher: b.current, owner: this.keys.alice, newOwnerPubKey: this.keys.bob.publicKey, feeSource: this.#slot('sponsor'), feePayer: this.keys.sponsor });
    const toEve = await buildTransferTx({ voucher: b.current, owner: this.keys.alice, newOwnerPubKey: this.keys.eve.publicKey, feeSource: this.#slot('sponsor'), feePayer: this.keys.sponsor });
    this.#admit(toBob);
    this.#admit(toEve);
    const conflicted = this.index.lookup(b.id)?.status;
    const first = await this.#send('conflict: alice -> bob (first seen)', toBob, 'accept', 'first of two valid spends of the same voucher outpoint', `index before broadcast: ${conflicted}`);
    const second = await this.#send('conflict: alice -> eve (double spend)', toEve, 'reject', 'second valid spend of the same outpoint; the network must keep only one', `index before broadcast: ${conflicted}`);
    if (second.outcome === 'rejected') this.index.evict(toEve.id('hex'));
    if (first.outcome === 'rejected') this.index.evict(toBob.id('hex'));
    if (first.outcome === 'accepted') b.current = { sourceTransaction: toBob, vout: 0 };
    return [first, second];
  }

  /** Step 6: point-of-sale presentation, including an old-screenshot replay. */
  presentation(): StepRecord[] {
    const a = this.#need(this.voucherA);
    const state = this.index.lookup(a.id);
    const out: StepRecord[] = [];
    if (state?.status !== 'active' || !state.current) {
      out.push(this.#record({ step: 'presentation', expectation: 'accept', outcome: 'error', passed: false, note: `voucher A is ${state?.status}` }));
      return out;
    }
    const old = this.challenges.issue(hexToBytes(a.id));
    const screenshot = signPresentation(sdkCrypto, this.keys.alice.privateKeyBytes, old, { txid: a.genesis.id('hex'), vout: 0 });
    out.push(this.#tryConsume('presentation: old screenshot from previous owner', old.nonce, state, screenshot, 'reject'));
    const fresh = this.challenges.issue(hexToBytes(a.id));
    const sig = signPresentation(sdkCrypto, this.keys.bob.privateKeyBytes, fresh, state.current.outpoint);
    out.push(this.#tryConsume('presentation: current owner signs a fresh challenge', fresh.nonce, state, sig, 'accept'));
    out.push(this.#tryConsume('presentation: replay of the used challenge', fresh.nonce, state, sig, 'reject'));
    return out;
  }

  #tryConsume(step: string, nonce: Uint8Array, state: VoucherState, sig: Uint8Array, expectation: 'accept' | 'reject'): StepRecord {
    try {
      this.challenges.consume(nonce, state.current!.outpoint, state.current!.ownerPubKey, sig);
      return this.#record({ step, expectation, outcome: 'accepted', passed: expectation === 'accept', note: 'merchant verified the signature against the current owner key and outpoint from its index' });
    } catch (e) {
      const code = e instanceof ProtocolError ? e.code : (e as Error).message;
      return this.#record({ step, expectation, outcome: 'rejected', passed: expectation === 'reject', note: `merchant refused: ${code}` });
    }
  }

  /** Step 7: bob redeems voucher A at the merchant. */
  async redeemA(): Promise<StepRecord> {
    const a = this.#need(this.voucherA);
    const tx = await buildRedeemTx({ voucher: a.current, owner: this.keys.bob, redeemer: this.keys.merchant, feeSource: this.#slot('merchant') });
    const verdict = this.#admit(tx);
    const rec = await this.#send('redeem voucher A: bob at Cafe Tick', tx, 'accept', 'bob signs the voucher input; merchant signs consent for this exact outpoint and pays the fee', verdict);
    if (rec.outcome === 'accepted') this.redeemedFrom = a.current;
    return rec;
  }

  redeemedFrom?: SourceUtxo;

  /** Step 8: try to redeem the same voucher state again. */
  async duplicateRedemption(): Promise<StepRecord> {
    const a = this.#need(this.voucherA);
    const from = this.redeemedFrom ?? a.current;
    const tx = await buildRedeemTx({ voucher: from, owner: this.keys.bob, redeemer: this.keys.merchant, feeSource: this.#slot('merchant') });
    this.#admit(tx);
    const verdict = `index while both are known: ${this.index.lookup(a.id)?.status}`;
    const rec = await this.#send('duplicate redemption of voucher A', tx, 'reject', 'well-formed and correctly signed, but spends an outpoint already spent by the first redemption', verdict);
    if (rec.outcome === 'rejected') this.index.evict(tx.id('hex'));
    return rec;
  }

  /**
   * Step 9: independent re-verification. Every accepted transaction is fetched
   * back from WhatsOnChain by txid, re-hashed, and replayed into a FRESH index
   * that checks scripts with the SDK interpreter (not the core sighash code).
   */
  async verifyFromExplorer(): Promise<{ found: string[]; missing: string[]; states: Record<string, VoucherState | undefined> }> {
    const fresh = new VoucherIndex({ crypto: sdkCrypto, registry: this.registry, verifyScript: sdkScriptVerifier() });
    const found: string[] = [];
    const missing: string[] = [];
    const fetched = new Map<string, Transaction>();
    for (const txid of this.txs.keys()) {
      try {
        fetched.set(txid, await this.client.transaction(txid));
        found.push(txid);
      } catch {
        missing.push(txid);
        fetched.set(txid, this.txs.get(txid)!);
      }
    }
    const sources = [this.#splitTx, this.#fundingParent].filter((t): t is Transaction => !!t).map(txView);
    for (const tx of fetched.values()) fresh.admit(txView(tx), { sources });
    const states: Record<string, VoucherState | undefined> = {};
    if (this.voucherA) states.A = fresh.lookup(this.voucherA.id);
    if (this.voucherB) states.B = fresh.lookup(this.voucherB.id);
    const ok = states.A?.status === 'redeemed' && (!this.voucherB || states.B?.status === 'active');
    this.#record({
      step: 'independent re-verification from the explorer',
      expectation: 'accept',
      outcome: ok ? 'accepted' : 'rejected',
      passed: ok,
      note: `fetched ${found.length}/${this.txs.size} txs from WhatsOnChain; fresh index (SDK interpreter): A=${states.A?.status}, B=${states.B?.status}${missing.length ? `; not yet indexed by explorer: ${missing.length}` : ''}`,
    });
    return { found, missing, states };
  }

  #need<T>(v: T | undefined): T {
    if (!v) throw new ProtocolError('MISSING_EVIDENCE', 'previous step did not complete');
    return v;
  }
}
