// Durable operation journal and voucher ledger in ONE SQLite database: a journal transition and
// its ledger effect commit together or not at all. Uniqueness is enforced by the schema.
// The store holds no private keys. Owners and merchants sign; the store verifies before saving.
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import { MerchantRegistry } from '../protocol/registry.js';
import type { MerchantKeyStatus } from '../protocol/registry.js';
import { outpointKey, txidOf } from '../protocol/tx.js';
import { MAX_CENTS, newVoucherId } from '../protocol/voucher.js';
import { canonical, digest } from './canonical.js';
import { checkCandidate, checkRelease, parseStrict, COINBASE_MATURITY, isCoinbase } from './candidate.js';
import type { ConfirmedStep, Expected } from './candidate.js';
import { verifyInclusion, verifyTxid } from './proof.js';
import type { HeaderSource, InclusionProof, LedgerNetwork } from './proof.js';
import type { ChainPort } from './worker.js';

/** The request is refused; retrying it unchanged will not help. */
export class Rejected extends Error {}
/** This worker no longer owns the operation. */
export class Fenced extends Error {}
/** The chain could not be consulted. Nothing was decided; the same request may be sent again. */
export class Unavailable extends Error {}
const reject = (m: string): never => { throw new Rejected(m); };

export type OpState = 'reserved' | 'prepared' | 'unknown' | 'confirmed' | 'conflict' | 'cancelled';
export interface Operation {
  readonly id: string; readonly kind: 'issue' | 'transfer' | 'redeem'; readonly voucher_id: string; readonly principal: string; readonly idem_key: string; readonly fingerprint: string;
  readonly payment_identity: string | null; readonly payload: string; readonly state: OpState; readonly candidate: Uint8Array | null; readonly sources: string | null; readonly txid: string | null; readonly vout: number | null;
  readonly evidence: string | null; readonly proof_ok: number; readonly lease_owner: string | null; readonly fence: number; readonly lease_until: number; readonly not_before: number; readonly created_at: number;
}
export interface VoucherRow {
  readonly id: string; readonly merchant: string; readonly cents: number; readonly currency: 'USD'; readonly terms_hash: string; readonly owner: string; readonly outpoint: string;
  readonly status: 'active' | 'redeemed'; readonly revision: number; readonly frozen: number; readonly payment_identity: string;
}
export interface PaymentRow { readonly identity: string; readonly merchant: string; readonly cents: number }
export interface Evidence { readonly proof?: InclusionProof; readonly conflict?: { readonly rawTx: Bytes; readonly proof: InclusionProof } }
export interface Release { readonly txid: string; readonly raw: Bytes; readonly sources: Bytes[] }
export interface Reservation { readonly operation: Operation; readonly created: boolean }

const OPEN = "('reserved','prepared','unknown')";
const NETWORKS: readonly string[] = ['simulation', 'testnet']; // mainnet is deliberately not representable
const SCHEMA_VERSION = 3; // 3 added releases; a version 2 database is upgraded when opened
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(one INTEGER PRIMARY KEY CHECK(one=1), schema_version INTEGER NOT NULL, network TEXT NOT NULL CHECK(network IN('simulation','testnet'))) STRICT;
CREATE TABLE IF NOT EXISTS merchant_keys(public_key TEXT PRIMARY KEY, merchant TEXT NOT NULL, display_name TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN('active','retired','revoked')), retired_at_height INTEGER) STRICT;
CREATE TABLE IF NOT EXISTS payment_accounts(provider TEXT NOT NULL, account TEXT NOT NULL, merchant TEXT NOT NULL, PRIMARY KEY(provider,account)) STRICT;
CREATE TABLE IF NOT EXISTS payments(identity TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, payment_id TEXT NOT NULL, merchant TEXT NOT NULL, cents INTEGER NOT NULL CHECK(cents>0), recorded_at INTEGER NOT NULL,
  UNIQUE(provider,account,payment_id), FOREIGN KEY(provider,account) REFERENCES payment_accounts(provider,account)) STRICT;
CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('issue','transfer','redeem')), voucher_id TEXT NOT NULL, principal TEXT NOT NULL, idem_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
  payment_identity TEXT REFERENCES payments(identity), payload TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('reserved','prepared','unknown','confirmed','conflict','cancelled')),
  candidate BLOB, sources TEXT, txid TEXT UNIQUE, vout INTEGER, evidence TEXT, proof_ok INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT, fence INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  UNIQUE(principal,idem_key), CHECK((kind='issue')=(payment_identity IS NOT NULL)), CHECK((state IN('reserved','cancelled'))=(candidate IS NULL)), CHECK((candidate IS NULL)=(txid IS NULL))) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_open_operation_per_voucher ON operations(voucher_id) WHERE state IN ${OPEN};
CREATE UNIQUE INDEX IF NOT EXISTS one_live_issue_per_payment ON operations(payment_identity) WHERE state<>'conflict';
CREATE TABLE IF NOT EXISTS voucher_reservations(voucher_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id)) STRICT;
CREATE TABLE IF NOT EXISTS spent_inputs(outpoint TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES operations(id)) STRICT;
CREATE TABLE IF NOT EXISTS releases(seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL REFERENCES operations(id), txid TEXT NOT NULL UNIQUE, raw BLOB NOT NULL, sources TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TRIGGER IF NOT EXISTS releases_no_update BEFORE UPDATE ON releases BEGIN SELECT RAISE(ABORT,'releases are append-only'); END;
CREATE TRIGGER IF NOT EXISTS releases_no_delete BEFORE DELETE ON releases BEGIN SELECT RAISE(ABORT,'releases are append-only'); END;
CREATE TABLE IF NOT EXISTS vouchers(id TEXT PRIMARY KEY REFERENCES voucher_reservations(voucher_id), merchant TEXT NOT NULL, cents INTEGER NOT NULL CHECK(cents>0), currency TEXT NOT NULL CHECK(currency='USD'), terms_hash TEXT NOT NULL,
  owner TEXT NOT NULL, outpoint TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN('active','redeemed')), revision INTEGER NOT NULL, frozen INTEGER NOT NULL DEFAULT 0, payment_identity TEXT NOT NULL UNIQUE REFERENCES payments(identity)) STRICT;
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL, event TEXT NOT NULL, worker TEXT, at INTEGER NOT NULL) STRICT;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS voucher_no_delete BEFORE DELETE ON vouchers BEGIN SELECT RAISE(ABORT,'vouchers are permanent'); END;
CREATE TRIGGER IF NOT EXISTS voucher_terms_fixed BEFORE UPDATE ON vouchers WHEN NEW.id<>OLD.id OR NEW.merchant<>OLD.merchant OR NEW.cents<>OLD.cents OR NEW.terms_hash<>OLD.terms_hash OR NEW.payment_identity<>OLD.payment_identity
  BEGIN SELECT RAISE(ABORT,'voucher terms are immutable'); END;
CREATE TRIGGER IF NOT EXISTS voucher_redeemed_final BEFORE UPDATE ON vouchers WHEN OLD.status='redeemed' AND (NEW.status<>'redeemed' OR NEW.owner<>OLD.owner OR NEW.revision<>OLD.revision OR NEW.outpoint<>OLD.outpoint)
  BEGIN SELECT RAISE(ABORT,'redeemed is terminal'); END;
CREATE TRIGGER IF NOT EXISTS voucher_revision_step BEFORE UPDATE ON vouchers WHEN (NEW.owner<>OLD.owner OR NEW.status<>OLD.status OR NEW.outpoint<>OLD.outpoint) AND NEW.revision<>OLD.revision+1
  BEGIN SELECT RAISE(ABORT,'revision must advance by one'); END;
CREATE TRIGGER IF NOT EXISTS candidate_fixed BEFORE UPDATE ON operations WHEN OLD.candidate IS NOT NULL AND (NEW.candidate IS NOT OLD.candidate OR NEW.txid IS NOT OLD.txid OR NEW.vout IS NOT OLD.vout OR NEW.sources IS NOT OLD.sources)
  BEGIN SELECT RAISE(ABORT,'candidate is immutable'); END;`;

const text = (v: unknown, max = 200): string => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? v : reject('invalid field'));
const pubkey = (v: unknown): string => (typeof v === 'string' && /^0[23][0-9a-f]{64}$/.test(v) && nodeCrypto.isValidPublicKey(hexToBytes(v)) ? v : reject('invalid public key'));
const isUnique = (e: unknown): boolean => /UNIQUE constraint failed/.test((e as Error).message);

export interface StoreOptions {
  readonly network: LedgerNetwork;
  readonly clock?: () => number;
  /** Test failpoint. Names ending ":in-tx" run inside an open transaction. */
  readonly hook?: (name: string) => void;
  /** Refuse transactions that pay less, in satoshis per 1000 bytes, because miners may ignore them. Default 50. */
  readonly minFeePerKb?: number;
  /** Test override for the 128-bit random voucher id. */
  readonly voucherId?: () => string;
}

export class Store {
  readonly db: DatabaseSync;
  readonly network: LedgerNetwork;
  readonly #clock: () => number;
  readonly #hook: (name: string) => void;
  readonly #newId: () => string;
  readonly #minFee: number;
  #inTx = false;

  constructor(path: string, opts: StoreOptions) {
    if (!NETWORKS.includes(opts.network)) throw new Error('network not permitted');
    this.network = opts.network;
    this.#clock = opts.clock ?? Date.now;
    this.#hook = opts.hook ?? (() => {});
    this.#newId = opts.voucherId ?? (() => bytesToHex(newVoucherId(nodeCrypto)));
    this.#minFee = opts.minFeePerKb ?? 50;
    if (!Number.isSafeInteger(this.#minFee) || this.#minFee < 0) throw new Error('invalid minimum fee');
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=30000');
    // SQLite can report "locked" at once, ignoring busy_timeout, while another process switches a
    // new file to WAL. Nothing has been written yet, so retrying is safe.
    for (let i = 0; ; i++) {
      try { this.db.exec('PRAGMA journal_mode=WAL'); break; } catch (e) {
        if ((e as { errcode?: number }).errcode !== 5 || i >= 500) { this.db.close(); throw e; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    this.#tx(() => {
      this.db.exec(SCHEMA);
      this.#run('INSERT INTO meta VALUES(1,?,?) ON CONFLICT DO NOTHING', SCHEMA_VERSION, opts.network);
      this.#run('UPDATE meta SET schema_version=3 WHERE schema_version=2');
      const m = this.#one<{ network: string; schema_version: number }>('SELECT * FROM meta')!;
      if (m.network !== opts.network || m.schema_version !== SCHEMA_VERSION) throw new Error('database belongs to another network or schema');
    });
  }
  close(): void { this.db.close(); }

  #tx<T>(fn: () => T): T {
    if (this.#inTx) throw new Error('nested transaction');
    this.db.exec('BEGIN IMMEDIATE');
    this.#inTx = true;
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally { this.#inTx = false; }
  }
  #one<T>(sql: string, ...a: SQLInputValue[]): T | undefined { return this.db.prepare(sql).get(...a) as T | undefined; }
  #all<T>(sql: string, ...a: SQLInputValue[]): T[] { return this.db.prepare(sql).all(...a) as T[]; }
  #run(sql: string, ...a: SQLInputValue[]): number { return Number(this.db.prepare(sql).run(...a).changes); }
  #log(id: string, event: string, worker: string | null = null): void { this.#run('INSERT INTO events(operation_id,event,worker,at) VALUES(?,?,?,?)', id, event, worker, this.#clock()); }

  // --- administration: trusted caller only, never exposed over HTTP ---
  addMerchantKey(merchant: string, publicKey: string, displayName = merchant): void {
    void new MerchantRegistry([{ merchantId: merchant, displayName, publicKey: hexToBytes(pubkey(publicKey)), status: 'active' }], nodeCrypto);
    this.#run("INSERT INTO merchant_keys(public_key,merchant,display_name,status) VALUES(?,?,?,'active')", publicKey, merchant, displayName);
  }
  setMerchantKeyStatus(publicKey: string, status: 'retired' | 'revoked', retiredAtHeight: number | null = null): void {
    if (status === 'retired' && !(Number.isSafeInteger(retiredAtHeight) && retiredAtHeight! > 0)) reject('retired keys need a height');
    if (this.#run("UPDATE merchant_keys SET status=?, retired_at_height=? WHERE public_key=? AND status<>'revoked'", status, retiredAtHeight, publicKey) !== 1) reject('unknown or revoked key');
  }
  bindPaymentAccount(provider: string, account: string, merchant: string): void {
    if (!this.#one("SELECT 1 FROM merchant_keys WHERE merchant=? AND status='active'", merchant)) reject('unknown merchant');
    this.#run('INSERT INTO payment_accounts VALUES(?,?,?)', text(provider), text(account), merchant);
  }
  registry(): MerchantRegistry {
    return new MerchantRegistry(this.#all<{ public_key: string; merchant: string; display_name: string; status: MerchantKeyStatus; retired_at_height: number | null }>('SELECT * FROM merchant_keys')
      .map((k) => ({ merchantId: k.merchant, displayName: k.display_name, publicKey: hexToBytes(k.public_key), status: k.status, ...(k.retired_at_height === null ? {} : { retiredAtHeight: k.retired_at_height }) })), nodeCrypto);
  }
  /** Merchant id for an ACTIVE key. */
  merchantOf(publicKey: unknown): string | undefined {
    return typeof publicKey === 'string' ? this.#one<{ merchant: string }>("SELECT merchant FROM merchant_keys WHERE public_key=? AND status='active'", publicKey)?.merchant : undefined;
  }

  // --- reads ---
  operation(id: string): Operation | undefined { return this.#one<Operation>('SELECT * FROM operations WHERE id=?', id); }
  voucher(id: string): VoucherRow | undefined { return this.#one<VoucherRow>('SELECT * FROM vouchers WHERE id=?', id); }
  events(id: string): { event: string; worker: string | null; at: number }[] { return this.#all('SELECT event,worker,at FROM events WHERE operation_id=? ORDER BY seq', id); }
  outstanding(merchant: string): bigint {
    return this.#all<{ cents: number }>("SELECT cents FROM vouchers WHERE merchant=? AND status='active'", merchant).reduce((n, r) => n + BigInt(r.cents), 0n);
  }
  /** Raw transactions needed to rebuild the spent outputs of a candidate. */
  sourcesOf(op: Operation): Uint8Array[] {
    const own = JSON.parse(op.sources ?? '[]') as string[];
    return [...own.map(hexToBytes), ...this.#history(op.voucher_id).map((h) => h.raw)];
  }
  /** Releases submitted for an operation, newest first, with every source transaction they need. */
  releasesOf(op: Operation): Release[] {
    return this.#all<{ txid: string; raw: Uint8Array; sources: string }>('SELECT txid,raw,sources FROM releases WHERE operation_id=? ORDER BY seq DESC', op.id)
      .map((r) => ({ txid: r.txid, raw: Uint8Array.from(r.raw), sources: [...(JSON.parse(r.sources) as string[]).map(hexToBytes), ...this.sourcesOf(op)] }));
  }
  /** Operations the network has not settled for at least `minAgeMs`, oldest first, with the broadcaster's last words. */
  stuck(minAgeMs: number): { id: string; kind: Operation['kind']; voucherId: string; txid: string; ageMs: number; released: boolean; lastReply: string | null }[] {
    const now = this.#clock();
    return this.#all<{ id: string; kind: Operation['kind']; voucher_id: string; txid: string; created_at: number; released: number; reply: string | null }>(
      "SELECT o.id,o.kind,o.voucher_id,o.txid,o.created_at,EXISTS(SELECT 1 FROM releases r WHERE r.operation_id=o.id) released,(SELECT event FROM events e WHERE e.operation_id=o.id AND e.event LIKE 'reply: %' ORDER BY seq DESC LIMIT 1) reply FROM operations o WHERE o.state IN ('prepared','unknown') AND o.created_at<=? ORDER BY o.created_at,o.id", now - minAgeMs)
      .map((r) => ({ id: r.id, kind: r.kind, voucherId: r.voucher_id, txid: r.txid, ageMs: now - r.created_at, released: r.released === 1, lastReply: r.reply?.slice(7) ?? null }));
  }
  #history(voucherId: string): ConfirmedStep[] {
    return this.#all<Operation>("SELECT * FROM operations WHERE voucher_id=? AND state='confirmed' ORDER BY rowid", voucherId).map((o) => {
      const e = JSON.parse(o.evidence!) as { height: number; blockHash: string };
      return { raw: Uint8Array.from(o.candidate!), sources: (JSON.parse(o.sources!) as string[]).map(hexToBytes), height: e.height, blockHash: e.blockHash };
    });
  }

  // --- payments: identity is global (provider, account, payment object). It is not per merchant and
  // not per webhook event, because one payment can produce several events. ---
  /** Call only after verifying the provider's signature. */
  recordPayment(p: { provider: string; account: string; paymentId: string; cents: number; currency: string }): PaymentRow {
    [p.provider, p.account, p.paymentId].forEach((v) => text(v));
    if (!Number.isSafeInteger(p.cents) || p.cents < 1 || p.cents > MAX_CENTS || p.currency !== 'USD') reject('invalid payment amount');
    const identity = digest(['payment', 1, p.provider, p.account, p.paymentId]);
    return this.#tx(() => {
      const bound = this.#one<{ merchant: string }>('SELECT merchant FROM payment_accounts WHERE provider=? AND account=?', p.provider, p.account) ?? reject('unbound payment account');
      this.#run('INSERT INTO payments VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING', identity, p.provider, p.account, p.paymentId, bound.merchant, p.cents, this.#clock());
      const row = this.#one<PaymentRow>('SELECT identity,merchant,cents FROM payments WHERE identity=?', identity)!;
      if (row.cents !== p.cents) reject('payment amount changed');
      return row;
    });
  }

  // --- reservations: the caller must already have authenticated `principal` ---
  #reserve(r: { kind: Operation['kind']; principal: string; idemKey: string; voucherId: string | null; payload: Record<string, unknown>; payment: string | null; admit: () => void }): Reservation {
    text(r.idemKey);
    const fingerprint = digest([r.kind, r.principal, r.voucherId, r.payload, r.payment]);
    return this.#tx(() => {
      const prior = this.#one<Operation>('SELECT * FROM operations WHERE principal=? AND idem_key=?', r.principal, r.idemKey)
        ?? (r.payment ? this.#one<Operation>("SELECT * FROM operations WHERE payment_identity=? AND state<>'conflict'", r.payment) : undefined);
      if (prior) {
        if (prior.fingerprint !== fingerprint) reject('request mismatch');
        return { operation: prior, created: false };
      }
      r.admit();
      const voucherId = r.voucherId ?? this.#newId();
      if (this.#one(`SELECT 1 FROM operations WHERE voucher_id=? AND state IN ${OPEN}`, voucherId)) reject('voucher has an operation in flight');
      if (r.kind === 'issue' && this.#one('SELECT 1 FROM voucher_reservations WHERE voucher_id=?', voucherId)) reject('voucher id already reserved');
      const id = bytesToHex(nodeCrypto.randomBytes(16));
      this.#run("INSERT INTO operations(id,kind,voucher_id,principal,idem_key,fingerprint,payment_identity,payload,state,created_at) VALUES(?,?,?,?,?,?,?,?,'reserved',?)",
        id, r.kind, voucherId, r.principal, r.idemKey, fingerprint, r.payment, canonical(r.payload), this.#clock());
      if (r.kind === 'issue') this.#run('INSERT INTO voucher_reservations VALUES(?,?)', voucherId, id);
      this.#hook('reserve:in-tx');
      this.#log(id, 'reserved');
      return { operation: this.operation(id)!, created: true };
    });
  }
  /** The block that ruled out this payment's earlier voucher is gone, so that voucher could still be mined. */
  #inDoubt(payment: string | null): boolean { return this.#one("SELECT 1 FROM operations WHERE payment_identity=? AND state='conflict' AND proof_ok=0", payment) !== undefined; }
  /** After a PROVEN conflict the same payment may be reserved again, with a new idempotency key. */
  reserveIssue(merchant: string, idemKey: string, q: { owner: string; cents: number; termsHash: string; paymentIdentity: string }): Reservation {
    const owner = pubkey(q.owner);
    text(q.paymentIdentity);
    if (!Number.isSafeInteger(q.cents) || q.cents < 1) reject('invalid denomination');
    if (typeof q.termsHash !== 'string' || !/^[a-f0-9]{64}$/.test(q.termsHash)) reject('invalid terms hash');
    return this.#reserve({ kind: 'issue', principal: text(merchant), idemKey, voucherId: null, payload: { merchant, owner, cents: q.cents, termsHash: q.termsHash }, payment: q.paymentIdentity, admit: () => {
      const p = this.#one<PaymentRow>('SELECT * FROM payments WHERE identity=?', q.paymentIdentity);
      if (!p || p.merchant !== merchant) return reject('payment not verified for this merchant');
      if (p.cents !== q.cents) reject('payment amount mismatch');
      if (this.#inDoubt(q.paymentIdentity)) reject('an earlier voucher for this payment is in doubt');
    } });
  }
  #spendable(voucherId: string, outpoint: string): VoucherRow {
    const v = this.voucher(voucherId);
    if (!v || v.status !== 'active' || v.outpoint !== outpoint) return reject('stale or inactive voucher');
    if (v.frozen) reject('voucher frozen');
    return v;
  }
  reserveTransfer(owner: string, idemKey: string, q: { voucherId: string; outpoint: string; newOwner: string }): Reservation {
    const newOwner = pubkey(q.newOwner);
    return this.#reserve({ kind: 'transfer', principal: pubkey(owner), idemKey, voucherId: text(q.voucherId), payload: { outpoint: text(q.outpoint), newOwner }, payment: null, admit: () => {
      if (this.#spendable(q.voucherId, q.outpoint).owner !== owner) reject('unauthorized owner');
    } });
  }
  reserveRedeem(owner: string, merchant: string, idemKey: string, q: { voucherId: string; outpoint: string }): Reservation {
    return this.#reserve({ kind: 'redeem', principal: pubkey(owner), idemKey, voucherId: text(q.voucherId), payload: { outpoint: text(q.outpoint), merchant: text(merchant) }, payment: null, admit: () => {
      const v = this.#spendable(q.voucherId, q.outpoint);
      if (v.owner !== owner || v.merchant !== merchant) reject('unauthorized redemption');
    } });
  }
  /** Only an operation that never had a transaction can be cancelled. */
  cancel(id: string, principal: string): void {
    this.#tx(() => {
      if (this.#run("UPDATE operations SET state='cancelled' WHERE id=? AND principal=? AND kind<>'issue' AND state='reserved'", id, principal) !== 1) reject('cannot cancel');
      this.#log(id, 'cancelled');
    });
  }

  // --- submission: the exact signed bytes are verified and committed BEFORE any broadcast ---
  /**
   * Every ordinary coin must already be in a block and spendable. Otherwise whoever pays the fee could name
   * a coin that does not exist, and the voucher would be locked behind a transaction that can be neither
   * mined nor released.
   */
  async #coinsExist(coins: readonly string[], sources: readonly Bytes[], chain: Pick<ChainPort, 'evidence' | 'headers'>, minConfirmations: number): Promise<void> {
    const known = new Map(sources.map((s) => [txidOf(s, nodeCrypto.sha256), s]));
    for (const txid of coins) {
      const rawTx = known.get(txid)!, need = isCoinbase(rawTx) ? Math.max(minConfirmations, COINBASE_MATURITY) : minConfirmations;
      let proof: InclusionProof | undefined;
      try {
        proof = (await chain.evidence(rawTx))?.proof;
        if (proof) await verifyInclusion({ network: this.network, rawTx, proof, headers: chain.headers, minConfirmations: need });
      } catch (e) {
        if (/insufficient confirmations/.test((e as Error).message)) proof = undefined;
        else throw new Unavailable(`could not check the coin from ${txid}: ${(e as Error).message}`);
      }
      if (!proof) reject(`the coin from ${txid} needs ${need} confirmation${need === 1 ? '' : 's'} first`);
    }
  }
  /** Needs no separate authentication: the transaction must carry the owner's and merchant's signatures. */
  async submit(id: string, raw: Bytes, sources: readonly Bytes[], chain: Pick<ChainPort, 'evidence' | 'headers'>, minConfirmations = 1): Promise<Operation> {
    const op = this.operation(id);
    if (!op) return reject('unknown operation');
    const p = JSON.parse(op.payload) as Record<string, never>;
    const want = { kind: op.kind, voucherId: op.voucher_id, ...(p as object) } as unknown as Expected;
    const same = (o: Operation): boolean => o.candidate !== null && Buffer.from(o.candidate).equals(Buffer.from(raw));
    if (op.state !== 'reserved') return same(op) ? op : reject('transaction already fixed');
    let checked: ReturnType<typeof checkCandidate>;
    try { checked = checkCandidate({ expected: want, raw, sources, history: this.#history(op.voucher_id), registry: this.registry(), minFeePerKb: this.#minFee }); } catch (e) { return reject((e as Error).message); }
    const { tx, vout, coins } = checked;
    await this.#coinsExist(coins, sources, chain, minConfirmations);
    return this.#tx(() => {
      const row = this.operation(id)!;
      if (row.state !== 'reserved') return same(row) ? row : reject('transaction already fixed');
      if (this.voucher(op.voucher_id)?.frozen) reject('voucher frozen');
      if (this.#inDoubt(op.payment_identity)) reject('an earlier voucher for this payment is in doubt');
      try { for (const i of tx.inputs) this.#run('INSERT INTO spent_inputs VALUES(?,?)', outpointKey(i.prevout), id); } catch (e) { if (isUnique(e)) reject('an input is already used by another operation'); throw e; }
      this.#run("UPDATE operations SET candidate=?, sources=?, txid=?, vout=?, state='prepared' WHERE id=?", tx.raw, JSON.stringify(sources.map(bytesToHex)), tx.txid, vout, id);
      this.#hook('submit:in-tx');
      this.#log(id, 'prepared');
      return this.operation(id)!;
    });
  }

  /**
   * Offer a way out for an operation the network does not settle. A signed transaction cannot be taken
   * back: anyone holding it could still get it mined. So the owner of one of its fee inputs (for an
   * issue, the anchor) signs a release that spends that input elsewhere. Only one of the two can ever be
   * in a block. Nothing is freed here; the operation ends when a block proof shows which one won.
   * Needs no separate authentication: only that input's owner can sign. A release that gets stuck
   * itself can be followed by another.
   */
  async submitRelease(id: string, raw: Bytes, sources: readonly Bytes[], chain: Pick<ChainPort, 'evidence' | 'headers'>, minConfirmations = 1): Promise<Operation> {
    const op = this.operation(id) ?? reject('unknown operation');
    const waiting = (o: Operation): boolean => o.state === 'prepared' || o.state === 'unknown';
    const known = (txid: string): boolean => this.#one('SELECT 1 FROM releases WHERE operation_id=? AND txid=?', id, txid) !== undefined;
    if (op.candidate === null) return reject('nothing was sent for this operation');
    const all = [...sources, ...this.sourcesOf(op)];
    let checked: ReturnType<typeof checkRelease>;
    try { checked = checkRelease({ stuck: Uint8Array.from(op.candidate), raw, sources: all, minFeePerKb: this.#minFee }); } catch (e) { return reject((e as Error).message); }
    const { tx, coins } = checked;
    if (known(tx.txid)) return op;
    if (!waiting(op)) return reject('the network has already settled this operation');
    await this.#coinsExist(coins, all, chain, minConfirmations);
    return this.#tx(() => {
      const row = this.operation(id)!;
      if (known(tx.txid)) return row;
      if (!waiting(row)) reject('the network has just settled this operation');
      for (const i of tx.inputs) {
        const key = outpointKey(i.prevout);
        this.#run('INSERT INTO spent_inputs VALUES(?,?) ON CONFLICT DO NOTHING', key, id);
        if (this.#one<{ operation_id: string }>('SELECT operation_id FROM spent_inputs WHERE outpoint=?', key)!.operation_id !== id) reject('an input is already used by another operation');
      }
      this.#run('INSERT INTO releases(operation_id,txid,raw,sources,at) VALUES(?,?,?,?,?)', id, tx.txid, tx.raw, JSON.stringify(sources.map(bytesToHex)), this.#clock());
      this.#run('UPDATE operations SET not_before=0 WHERE id=?', id);
      this.#hook('release:in-tx');
      this.#log(id, `release-submitted: ${tx.txid}`);
      return this.operation(id)!;
    });
  }

  // --- worker coordination: each claim raises `fence`; every later write must present it ---
  claim(worker: string, ttlMs: number): Operation | null {
    text(worker);
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('invalid lease');
    return this.#tx(() => {
      const now = this.#clock();
      const row = this.#one<{ id: string }>("SELECT id FROM operations WHERE state IN ('prepared','unknown') AND lease_until<=? AND not_before<=? ORDER BY not_before, created_at, id LIMIT 1", now, now);
      if (!row) return null;
      this.#run('UPDATE operations SET lease_owner=?, fence=fence+1, lease_until=? WHERE id=?', worker, now + ttlMs, row.id);
      this.#log(row.id, 'claimed', worker);
      return this.operation(row.id)!;
    });
  }
  #held(op: Operation): Operation {
    const row = this.operation(op.id);
    if (!row || row.fence !== op.fence || row.lease_owner !== op.lease_owner || row.lease_until <= this.#clock()) throw new Fenced('lease lost');
    return row;
  }
  release(op: Operation, delayMs = 0): void {
    this.#tx(() => { this.#held(op); this.#run('UPDATE operations SET lease_until=0, lease_owner=NULL, not_before=? WHERE id=?', this.#clock() + delayMs, op.id); });
  }
  /**
   * Release the lease and try again later: after `minDelayMs`, or a twentieth of the operation's age, up to
   * 5 minutes. The age counts in whole seconds of delay, so a young operation is never held back by it.
   */
  retryLater(op: Operation, minDelayMs: number): void {
    const forAge = Math.floor((this.#clock() - op.created_at) / 20_000) * 1_000;
    this.release(op, Math.max(minDelayMs, Math.min(forAge, 300_000)));
  }
  /** Keep the broadcaster's answer for the operator. It is advice, never evidence. Repeats are not logged. */
  noteReply(op: Operation, reply: string): void {
    const event = `reply: ${reply.slice(0, 300)}`;
    this.#tx(() => {
      this.#held(op);
      if (this.#one<{ event: string }>("SELECT event FROM events WHERE operation_id=? AND event LIKE 'reply: %' ORDER BY seq DESC LIMIT 1", op.id)?.event !== event) this.#log(op.id, event, op.lease_owner);
    });
  }
  /** Record intent before sending. The outcome is then unknown until evidence says otherwise. */
  beginBroadcast(op: Operation): Operation {
    return this.#tx(() => {
      this.#held(op);
      this.#run("UPDATE operations SET state='unknown' WHERE id=?", op.id);
      this.#log(op.id, 'broadcast-intent', op.lease_owner);
      return this.operation(op.id)!;
    });
  }

  // --- reconciliation: outcomes come from verified evidence, never from a caller's word ---
  /** `proof`: our transaction is in a block. `conflict`: a different transaction spending one of our inputs is. */
  async reconcile(op: Operation, evidence: Evidence | null | undefined, headers: HeaderSource, minConfirmations: number): Promise<Operation> {
    const row = this.operation(op.id);
    if (!row || row.state !== 'unknown') return reject('nothing to reconcile');
    const own = parseStrict(Uint8Array.from(row.candidate!));
    const c = evidence?.conflict;
    let rawTx = own.raw;
    if (c) {
      const other = parseStrict(c.rawTx);
      const mine = new Set(own.inputs.map((i) => outpointKey(i.prevout)));
      if (other.txid === own.txid || !other.inputs.some((i) => mine.has(outpointKey(i.prevout)))) reject('not a conflicting spend');
      rawTx = other.raw;
    }
    const proof = c ? c.proof : evidence?.proof;
    const seen = await verifyInclusion({ network: this.network, rawTx, proof, headers, minConfirmations });
    const outcome = c ? 'conflict' : 'confirmed';
    return this.#tx(() => {
      if (this.#held(op).state !== 'unknown') reject('nothing to reconcile');
      this.#run('UPDATE operations SET state=?, evidence=?, lease_until=0, lease_owner=NULL WHERE id=?', outcome, canonical({ ...seen, index: proof!.index, nodes: proof!.nodes }), op.id);
      this.#hook('reconcile:in-tx');
      // What the mined transaction spent is gone. Anything else this operation held is free again.
      const spent = new Set(parseStrict(rawTx).inputs.map((i) => outpointKey(i.prevout)));
      for (const { outpoint } of this.#all<{ outpoint: string }>('SELECT outpoint FROM spent_inputs WHERE operation_id=?', op.id)) if (!spent.has(outpoint)) this.#run('DELETE FROM spent_inputs WHERE outpoint=?', outpoint);
      if (outcome === 'confirmed') this.#project(row);
      this.#refreeze(row);
      this.#log(op.id, outcome, op.lease_owner);
      return this.operation(op.id)!;
    });
  }
  /**
   * A voucher is frozen while any fact it rests on is in doubt: a block proof that no longer holds, or a
   * conflicting transaction that spent the voucher itself outside this ledger. A conflict that spent only
   * a fee input leaves it usable. Always derived from the stored facts, never set by hand.
   */
  #refreeze(op: Operation): void {
    this.#run(`UPDATE vouchers SET frozen=(
        EXISTS(SELECT 1 FROM operations o WHERE o.proof_ok=0 AND (o.payment_identity=vouchers.payment_identity
          OR (o.voucher_id=vouchers.id AND (o.state='confirmed' OR json_extract(o.payload,'$.outpoint')=vouchers.outpoint))))
        OR EXISTS(SELECT 1 FROM operations o JOIN spent_inputs s ON s.operation_id=o.id WHERE o.voucher_id=vouchers.id AND o.state='conflict' AND s.outpoint=vouchers.outpoint))
      WHERE id=? OR payment_identity=?`, op.voucher_id, op.payment_identity);
  }
  #project(op: Operation): void {
    const p = JSON.parse(op.payload) as Record<string, string & number>;
    const next = op.vout === null ? null : `${op.txid}:${op.vout}`;
    let n: number;
    if (op.kind === 'issue') n = this.#run("INSERT INTO vouchers VALUES(?,?,?,'USD',?,?,?,'active',0,0,?)", op.voucher_id, p.merchant!, p.cents!, p.termsHash!, p.owner!, next, op.payment_identity);
    else if (op.kind === 'transfer') n = this.#run("UPDATE vouchers SET owner=?, outpoint=?, revision=revision+1 WHERE id=? AND outpoint=? AND status='active'", p.newOwner!, next, op.voucher_id, p.outpoint!);
    else n = this.#run("UPDATE vouchers SET status='redeemed', revision=revision+1 WHERE id=? AND outpoint=? AND status='active'", op.voucher_id, p.outpoint!);
    if (n !== 1) throw new Error('ledger projection failed');
  }
  /**
   * Re-verify every settled operation (reorg check). A failed proof freezes the voucher; recovery thaws it.
   * Conflicts are included: if the block that ruled a transaction out is undone, that transaction could
   * still be mined, so the voucher (or its reissue) must not be used until that is resolved.
   * An outage is not a reorg: an operation whose block cannot be fetched keeps its state. The others
   * are still checked, and then this rejects, so an incomplete audit never looks like a clean one.
   * `depth` skips operations with more confirmations than that, unless their proof has already failed.
   */
  async auditProofs(headers: HeaderSource, minConfirmations: number, depth = Infinity): Promise<string[]> {
    const bad: string[] = [];
    const blocks = new Map<number, Promise<string | null>>(); // each block is fetched once
    const blockAt = (h: number): Promise<string | null> => { const b = blocks.get(h) ?? (async () => headers.headerAt(h))(); blocks.set(h, b); return b; };
    let due = 0;
    const ops = this.#all<Operation>("SELECT * FROM operations WHERE state IN ('confirmed','conflict')");
    const tip = ops.length ? await headers.tipHeight() : 0;
    const unread: string[] = [];
    for (const op of ops) {
      const e = JSON.parse(op.evidence!) as InclusionProof & { blockHash: string };
      if (op.proof_ok === 1 && tip - e.height + 1 > depth) continue;
      due++;
      let header: string | null;
      try { header = await blockAt(e.height); } catch (x) { unread.push((x as Error).message); continue; }
      const seen: HeaderSource = { headerAt: () => header, tipHeight: () => tip };
      let ok = 0;
      try { ok = (await verifyTxid({ network: this.network, txid: this.settledBy(op), proof: e, headers: seen, minConfirmations })).blockHash === e.blockHash ? 1 : 0; } catch { /* stays 0 */ }
      if (!ok) bad.push(op.id);
      if (ok !== op.proof_ok) this.#tx(() => {
        // Another worker may have renewed the proof while this one was checking the old one.
        if (this.#run('UPDATE operations SET proof_ok=? WHERE id=? AND evidence=?', ok, op.id, op.evidence!) !== 1) return;
        this.#refreeze(op);
        this.#log(op.id, ok ? 'proof-restored' : 'proof-invalidated');
      });
    }
    if (unread.length) throw new Error(`audit incomplete: ${unread.length} of ${due} operations could not be checked: ${unread[0]}`);
    return bad;
  }
  /** Settled operations whose block proof no longer holds. A voucher that depends on one is frozen. */
  unproven(): Operation[] { return this.#all<Operation>("SELECT * FROM operations WHERE state IN ('confirmed','conflict') AND proof_ok=0 ORDER BY rowid"); }
  /** The transaction whose block proof settled this operation: its own, or the one that ruled it out. */
  settledBy(op: Operation): string { return op.state === 'conflict' ? (JSON.parse(op.evidence!) as { txid: string }).txid : op.txid!; }
  /**
   * A reorganized transaction is usually mined again in another block. Its new proof replaces the failed
   * one. It must prove the same transaction as before: a different one is for a person to look at.
   */
  async renewProof(id: string, proof: InclusionProof | undefined, headers: HeaderSource, minConfirmations: number): Promise<Operation> {
    const op = this.operation(id);
    if (!op || (op.state !== 'confirmed' && op.state !== 'conflict') || op.proof_ok === 1) return reject('nothing to renew');
    const seen = await verifyTxid({ network: this.network, txid: this.settledBy(op), proof, headers, minConfirmations });
    return this.#tx(() => {
      if (this.#run('UPDATE operations SET evidence=?, proof_ok=1 WHERE id=? AND proof_ok=0 AND evidence=?', canonical({ ...seen, index: proof!.index, nodes: proof!.nodes }), id, op.evidence!) === 1) {
        this.#refreeze(op);
        this.#log(id, 'proof-renewed');
      }
      return this.operation(id)!;
    });
  }
}
