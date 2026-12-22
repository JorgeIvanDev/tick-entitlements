// Durable operation journal + entitlement ledger in ONE SQLite database, so that the
// journal transition and the ledger projection commit atomically or not at all.
// Every write runs in BEGIN IMMEDIATE; uniqueness is enforced by the schema, not by callers.
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {parseTx, pushes} from './tx.mjs';
import {verifyInclusion} from './proof.mjs';
import {canonical, digest, commitment} from './canonical.mjs';

export class Rejected extends Error {}   // the request is refused; retrying it will not help
export class Fenced extends Error {}     // this worker no longer owns the operation
const reject = m => { throw new Rejected(m); };
const text = (v, max = 200) => { if (typeof v !== 'string' || !v.trim() || v.length > max) reject('invalid field'); return v; };
const NETWORKS = ['simulation', 'testnet'];          // mainnet is deliberately not representable
const OPEN = "('reserved','prepared','unknown')";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(one INTEGER PRIMARY KEY CHECK(one=1), schema_version INTEGER NOT NULL, network TEXT NOT NULL CHECK(network IN('simulation','testnet'))) STRICT;
CREATE TABLE IF NOT EXISTS principals(id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN('merchant','holder')), public_key TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1) STRICT;
CREATE TABLE IF NOT EXISTS payment_accounts(provider TEXT NOT NULL, account TEXT NOT NULL, merchant TEXT NOT NULL REFERENCES principals(id), PRIMARY KEY(provider,account)) STRICT;
CREATE TABLE IF NOT EXISTS payments(identity TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, payment_id TEXT NOT NULL, merchant TEXT NOT NULL, cents INTEGER NOT NULL CHECK(cents>0), recorded_at INTEGER NOT NULL,
  UNIQUE(provider,account,payment_id), FOREIGN KEY(provider,account) REFERENCES payment_accounts(provider,account)) STRICT;
CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('issue','transfer','redeem')), voucher_id TEXT NOT NULL, principal TEXT NOT NULL, idem_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
  payment_identity TEXT UNIQUE REFERENCES payments(identity), payload TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('reserved','prepared','unknown','confirmed','conflict','cancelled')),
  candidate BLOB, txid TEXT UNIQUE, vout INTEGER, evidence TEXT, proof_ok INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT, fence INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  UNIQUE(principal,idem_key), CHECK((kind='issue')=(payment_identity IS NOT NULL)), CHECK(state IN('reserved','cancelled') OR (candidate IS NOT NULL AND txid IS NOT NULL))) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_open_operation_per_voucher ON operations(voucher_id) WHERE state IN ${OPEN};
CREATE TABLE IF NOT EXISTS voucher_reservations(voucher_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id)) STRICT;
CREATE TABLE IF NOT EXISTS vouchers(id TEXT PRIMARY KEY REFERENCES voucher_reservations(voucher_id), merchant TEXT NOT NULL, cents INTEGER NOT NULL CHECK(cents>0), currency TEXT NOT NULL CHECK(currency='USD'), terms_hash TEXT NOT NULL, salt TEXT NOT NULL,
  owner TEXT NOT NULL, outpoint TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN('active','redeemed')), revision INTEGER NOT NULL, frozen INTEGER NOT NULL DEFAULT 0, payment_identity TEXT NOT NULL UNIQUE REFERENCES payments(identity)) STRICT;
CREATE TABLE IF NOT EXISTS outpoints(outpoint TEXT PRIMARY KEY, voucher_id TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL, event TEXT NOT NULL, worker TEXT, at INTEGER NOT NULL) STRICT;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS voucher_no_delete BEFORE DELETE ON vouchers BEGIN SELECT RAISE(ABORT,'vouchers are permanent'); END;
CREATE TRIGGER IF NOT EXISTS voucher_terms_fixed BEFORE UPDATE ON vouchers WHEN NEW.id<>OLD.id OR NEW.merchant<>OLD.merchant OR NEW.cents<>OLD.cents OR NEW.currency<>OLD.currency OR NEW.terms_hash<>OLD.terms_hash OR NEW.salt<>OLD.salt OR NEW.payment_identity<>OLD.payment_identity
  BEGIN SELECT RAISE(ABORT,'voucher terms are immutable'); END;
CREATE TRIGGER IF NOT EXISTS voucher_redeemed_final BEFORE UPDATE ON vouchers WHEN OLD.status='redeemed' AND (NEW.status<>'redeemed' OR NEW.owner<>OLD.owner OR NEW.revision<>OLD.revision OR NEW.outpoint<>OLD.outpoint)
  BEGIN SELECT RAISE(ABORT,'redeemed is terminal'); END;
CREATE TRIGGER IF NOT EXISTS voucher_revision_step BEFORE UPDATE ON vouchers WHEN (NEW.owner<>OLD.owner OR NEW.status<>OLD.status OR NEW.outpoint<>OLD.outpoint) AND NEW.revision<>OLD.revision+1
  BEGIN SELECT RAISE(ABORT,'revision must advance by one'); END;
CREATE TRIGGER IF NOT EXISTS candidate_fixed BEFORE UPDATE ON operations WHEN OLD.candidate IS NOT NULL AND (NEW.candidate IS NOT OLD.candidate OR NEW.txid IS NOT OLD.txid OR NEW.vout IS NOT OLD.vout)
  BEGIN SELECT RAISE(ABORT,'candidate is immutable'); END;`;

export class Store {
  #tx = false;
  /** hook(name) is a test failpoint; it is called inside transactions where noted. */
  constructor(path, {network, clock = Date.now, hook = () => {}} = {}) {
    if (!NETWORKS.includes(network)) throw Error('network not permitted');
    this.network = network; this.clock = clock; this.hook = hook;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=30000');
    // SQLite can report "locked" at once, ignoring busy_timeout, while another process switches a
    // new file to WAL. Nothing has been written yet, so retrying is safe.
    for (let i = 0; ; i++) {
      try { this.db.exec('PRAGMA journal_mode=WAL'); break; }
      catch (e) { if (e.errcode !== 5 || i >= 500) { this.db.close(); throw e; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
    }
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    this.tx(() => {
      this.db.exec(SCHEMA);
      this.db.prepare('INSERT INTO meta VALUES(1,1,?) ON CONFLICT DO NOTHING').run(network);
      const m = this.db.prepare('SELECT * FROM meta').get();
      if (m.network !== network || m.schema_version !== 1) throw Error('database belongs to another network or schema');
    });
  }
  close() { this.db.close(); }
  tx(fn) {
    if (this.#tx) throw Error('nested transaction');
    this.db.exec('BEGIN IMMEDIATE'); this.#tx = true;
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch {} throw e; }
    finally { this.#tx = false; }
  }
  #one(sql, ...a) { return this.db.prepare(sql).get(...a); }
  #run(sql, ...a) { return this.db.prepare(sql).run(...a).changes; }
  #log(id, event, worker = null) { this.#run('INSERT INTO events(operation_id,event,worker,at) VALUES(?,?,?,?)', id, event, worker, this.clock()); }

  // --- administration (trusted caller only; never exposed over HTTP) ---
  addPrincipal(id, role, publicKeyPem) { text(id); text(publicKeyPem, 2000); this.#run('INSERT INTO principals(id,role,public_key) VALUES(?,?,?)', id, role, publicKeyPem); }
  deactivatePrincipal(id) { this.#run('UPDATE principals SET active=0 WHERE id=?', id); }
  bindPaymentAccount(provider, account, merchant) {
    if (this.principal(merchant)?.role !== 'merchant') reject('unknown merchant');
    this.#run('INSERT INTO payment_accounts VALUES(?,?,?)', text(provider), text(account), merchant);
  }
  principal(id) { return typeof id === 'string' ? this.#one('SELECT * FROM principals WHERE id=? AND active=1', id) : undefined; }

  // --- reads ---
  operation(id) { return this.#one('SELECT * FROM operations WHERE id=?', id); }
  voucher(id) { return this.#one('SELECT * FROM vouchers WHERE id=?', id); }
  events(id) { return this.db.prepare('SELECT event,worker,at FROM events WHERE operation_id=? ORDER BY seq').all(id); }
  outstanding(merchant) {
    const s = this.db.prepare("SELECT cents FROM vouchers WHERE merchant=? AND status='active'"); let n = 0n;
    for (const r of s.all(merchant)) n += BigInt(r.cents); return n;
  }

  // --- payments: identity is global (provider, account, payment object), never per merchant or per event ---
  /** Call only after the provider signature was verified. The merchant comes from the account binding. */
  recordPayment({provider, account, paymentId, cents, currency}) {
    [provider, account, paymentId].forEach(v => text(v));
    if (!Number.isSafeInteger(cents) || cents <= 0 || currency !== 'USD') reject('invalid payment amount');
    const identity = digest(['payment', 1, provider, account, paymentId]);
    return this.tx(() => {
      const bound = this.#one('SELECT merchant FROM payment_accounts WHERE provider=? AND account=?', provider, account);
      if (!bound) reject('unbound payment account');
      this.#run('INSERT INTO payments VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING', identity, provider, account, paymentId, bound.merchant, cents, this.clock());
      const p = this.#one('SELECT * FROM payments WHERE identity=?', identity);
      if (p.cents !== cents) reject('payment amount changed');
      return p;
    });
  }

  // --- reservations: callers must already have authenticated `principal` ---
  #reserve(kind, principal, idemKey, voucherId, payload, paymentIdentity, admit) {
    text(idemKey); text(voucherId);
    const fingerprint = digest([kind, principal, voucherId, payload, paymentIdentity]);
    return this.tx(() => {
      const prior = this.#one('SELECT * FROM operations WHERE principal=? AND idem_key=?', principal, idemKey)
        ?? (paymentIdentity && this.#one('SELECT * FROM operations WHERE payment_identity=?', paymentIdentity));
      if (prior) { if (prior.fingerprint !== fingerprint) reject('request mismatch'); return {operation: prior, created: false}; }
      const extra = admit() ?? {};
      if (this.#one(`SELECT 1 FROM operations WHERE voucher_id=? AND state IN ${OPEN}`, voucherId)) reject('voucher has an operation in flight');
      const id = randomBytes(16).toString('hex');
      this.#run("INSERT INTO operations(id,kind,voucher_id,principal,idem_key,fingerprint,payment_identity,payload,state,created_at) VALUES(?,?,?,?,?,?,?,?,'reserved',?)",
        id, kind, voucherId, principal, idemKey, fingerprint, paymentIdentity ?? null, canonical({...payload, ...extra}), this.clock());
      if (kind === 'issue') this.#run('INSERT INTO voucher_reservations VALUES(?,?)', voucherId, id);
      this.hook('reserve:in-tx');
      this.#log(id, 'reserved');
      return {operation: this.operation(id), created: true};
    });
  }
  reserveIssue(merchant, idemKey, {voucherId, owner, cents, termsHash, paymentIdentity}) {
    text(paymentIdentity); text(owner);
    if (!Number.isSafeInteger(cents) || cents <= 0) reject('invalid denomination');
    if (!/^[a-f0-9]{64}$/.test(termsHash)) reject('invalid terms hash');
    return this.#reserve('issue', merchant, idemKey, voucherId, {merchant, owner, cents, termsHash}, paymentIdentity, () => {
      if (this.principal(merchant)?.role !== 'merchant') reject('unauthorized merchant');
      if (!this.principal(owner)) reject('unknown owner');
      const p = this.#one('SELECT * FROM payments WHERE identity=?', paymentIdentity);
      if (!p || p.merchant !== merchant) reject('payment not verified for this merchant');
      if (p.cents !== cents) reject('payment amount mismatch');
      if (this.#one('SELECT 1 FROM voucher_reservations WHERE voucher_id=?', voucherId)) reject('voucher id already reserved');
      return {salt: randomBytes(32).toString('hex')};
    });
  }
  #spendable(voucherId, outpoint) {
    const v = this.voucher(voucherId);
    if (!v || v.status !== 'active' || v.outpoint !== outpoint) reject('stale or inactive voucher');
    if (v.frozen) reject('voucher frozen: proof invalidated');
    return v;
  }
  reserveTransfer(owner, idemKey, {voucherId, outpoint, newOwner}) {
    text(outpoint); text(newOwner);
    return this.#reserve('transfer', owner, idemKey, voucherId, {outpoint, owner: newOwner}, null, () => {
      if (this.#spendable(voucherId, outpoint).owner !== owner) reject('unauthorized owner');
      if (!this.principal(newOwner)) reject('unknown owner');
    });
  }
  reserveRedeem(owner, merchant, idemKey, {voucherId, outpoint}) {
    text(outpoint);
    return this.#reserve('redeem', owner, idemKey, voucherId, {outpoint, merchant}, null, () => {
      const v = this.#spendable(voucherId, outpoint);
      if (v.owner !== owner || v.merchant !== merchant || !this.principal(merchant)) reject('unauthorized redemption');
    });
  }

  // --- worker coordination: every claim raises `fence`; every later write must present it ---
  claim(worker, ttlMs) {
    text(worker); if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw Error('invalid lease');
    return this.tx(() => {
      const now = this.clock();
      const row = this.#one(`SELECT id FROM operations WHERE state IN ${OPEN} AND lease_until<=? AND not_before<=? ORDER BY not_before, created_at, id LIMIT 1`, now, now);
      if (!row) return null;
      this.#run('UPDATE operations SET lease_owner=?, fence=fence+1, lease_until=? WHERE id=?', worker, now + ttlMs, row.id);
      this.#log(row.id, 'claimed', worker);
      return this.operation(row.id);
    });
  }
  #held(op) {
    const row = this.operation(op.id);
    if (!row || row.fence !== op.fence || row.lease_owner !== op.lease_owner || row.lease_until <= this.clock()) throw new Fenced('lease lost');
    return row;
  }
  release(op, delayMs = 0) {
    this.tx(() => { this.#held(op); this.#run('UPDATE operations SET lease_until=0, lease_owner=NULL, not_before=? WHERE id=?', this.clock() + delayMs, op.id); });
  }
  /** What the candidate transaction must contain. Returned to builders; re-checked at persist. */
  requirements(op) {
    const p = JSON.parse(op.payload), v = op.kind === 'issue' ? null : this.voucher(op.voucher_id);
    const spends = v ? p.outpoint : null;
    if (op.kind === 'redeem') return {spends, commitment: null};
    const src = v ? {merchant: v.merchant, cents: v.cents, termsHash: v.terms_hash, salt: v.salt, revision: v.revision + 1} : {...p, revision: 0};
    return {spends, commitment: commitment({network: this.network, voucherId: op.voucher_id, merchant: src.merchant, cents: src.cents, termsHash: src.termsHash, salt: src.salt, owner: p.owner, revision: src.revision})};
  }
  #checkCandidate(op, raw, vout) {
    const tx = parseTx(raw), need = this.requirements(op);
    if (need.spends && !tx.inputs.some(i => i.outpoint === need.spends)) reject('candidate does not spend the voucher');
    if (need.commitment) {
      const out = Number.isSafeInteger(vout) ? tx.outputs[vout] : undefined;
      if (!out || !pushes(out.script)?.some(b => b.toString('hex') === need.commitment)) reject('candidate lacks the voucher commitment');
    } else if (vout !== null) reject('redemption has no successor output');
    return tx;
  }
  /** Commit the exact signed bytes BEFORE any broadcast. They can never be replaced. */
  persist(op, raw, vout = null) {
    const tx = this.#checkCandidate(op, raw, vout);
    return this.tx(() => {
      const row = this.#held(op);
      if (row.state !== 'reserved') reject('candidate already fixed');
      this.#run("UPDATE operations SET candidate=?, txid=?, vout=?, state='prepared' WHERE id=?", tx.raw, tx.txid, vout, op.id);
      this.#log(op.id, 'prepared', op.lease_owner); return this.operation(op.id);
    });
  }
  /** Record intent before sending. From here the outcome is unknown until evidence says otherwise. */
  beginBroadcast(op) {
    return this.tx(() => {
      const row = this.#held(op);
      if (row.state === 'prepared') this.#run("UPDATE operations SET state='unknown' WHERE id=?", op.id);
      else if (row.state !== 'unknown') reject('not broadcastable');
      this.#log(op.id, 'broadcast-intent', op.lease_owner); return this.operation(op.id);
    });
  }
  /** Only an operation that never had a candidate can be cancelled; nothing can be on chain for it. */
  cancel(id, principal) {
    this.tx(() => {
      const op = this.operation(id);
      if (!op || op.principal !== principal || op.kind === 'issue' || op.state !== 'reserved') reject('cannot cancel');
      this.#run("UPDATE operations SET state='cancelled', fence=fence+1, lease_until=0 WHERE id=?", id); this.#log(id, 'cancelled');
    });
  }

  // --- reconciliation: outcomes are derived from verified evidence, never from a caller's word ---
  /** evidence: {proof} for our candidate, or {conflict:{rawTx, proof}} for a confirmed double spend. */
  async reconcile(op, evidence, headers, minConfirmations) {
    const row = this.operation(op.id);
    if (!row || row.state !== 'unknown') reject('nothing to reconcile');
    const own = parseTx(row.candidate), c = evidence?.conflict;
    let outcome = 'confirmed', rawTx = own.raw, proof = evidence?.proof;
    if (c) {
      const other = parseTx(c.rawTx); outcome = 'conflict'; rawTx = other.raw; proof = c.proof;
      if (other.txid === own.txid || !other.inputs.some(i => own.inputs.some(j => j.outpoint === i.outpoint))) reject('not a conflicting spend');
    }
    const seen = await verifyInclusion({network: this.network, rawTx, proof, headers, minConfirmations});
    return this.tx(() => {
      const now = this.#held(op); if (now.state !== 'unknown' || now.txid !== own.txid) reject('nothing to reconcile');
      this.#run('UPDATE operations SET state=?, evidence=?, lease_until=0, lease_owner=NULL WHERE id=?', outcome, canonical({...seen, index: proof.index, nodes: proof.nodes}), op.id);
      this.hook('reconcile:in-tx');
      if (outcome === 'confirmed') this.#project(now);
      else if (now.kind !== 'issue') this.#run('UPDATE vouchers SET frozen=1 WHERE id=?', now.voucher_id);
      this.#log(op.id, outcome, op.lease_owner); return this.operation(op.id);
    });
  }
  #project(op) {
    const p = JSON.parse(op.payload), next = op.vout === null ? null : `${op.txid}:${op.vout}`;
    if (next) this.#run('INSERT INTO outpoints VALUES(?,?)', next, op.voucher_id);
    let n;
    if (op.kind === 'issue') n = this.#run("INSERT INTO vouchers VALUES(?,?,?,'USD',?,?,?,?,'active',0,0,?)", op.voucher_id, p.merchant, p.cents, p.termsHash, p.salt, p.owner, next, op.payment_identity);
    else if (op.kind === 'transfer') n = this.#run("UPDATE vouchers SET owner=?, outpoint=?, revision=revision+1 WHERE id=? AND outpoint=? AND status='active'", p.owner, next, op.voucher_id, p.outpoint);
    else n = this.#run("UPDATE vouchers SET status='redeemed', revision=revision+1 WHERE id=? AND outpoint=? AND status='active'", op.voucher_id, p.outpoint);
    if (Number(n) !== 1) throw Error('ledger projection failed');
  }
  /** Re-verify confirmed operations (reorg check). Any failure freezes the voucher; success thaws it. */
  async auditProofs(headers, minConfirmations) {
    const bad = [];
    for (const op of this.db.prepare("SELECT * FROM operations WHERE state='confirmed'").all()) {
      const e = JSON.parse(op.evidence); let ok = 1;
      try { const s = await verifyInclusion({network: this.network, rawTx: op.candidate, proof: e, headers, minConfirmations}); if (s.blockHash !== e.blockHash) ok = 0; }
      catch { ok = 0; }
      if (!ok) bad.push(op.id);
      if (ok !== op.proof_ok) this.tx(() => {
        this.#run('UPDATE operations SET proof_ok=? WHERE id=?', ok, op.id);
        this.#run("UPDATE vouchers SET frozen=EXISTS(SELECT 1 FROM operations WHERE voucher_id=? AND ((state='confirmed' AND proof_ok=0) OR (state='conflict' AND kind<>'issue'))) WHERE id=?", op.voucher_id, op.voucher_id);
        this.#log(op.id, ok ? 'proof-restored' : 'proof-invalidated');
      });
    }
    return bad;
  }
}
