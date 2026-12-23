// SIMULATED chain in its own SQLite file, shared by processes. Real serialization, txids, merkle
// roots and headers; trivial difficulty; tracks double spends but runs NO scripts; NO network.
import { DatabaseSync } from 'node:sqlite';
import * as P from '../dist/protocol/index.js';
import { nodeCrypto as C } from '../dist/crypto/node.js';
import { POW_LIMITS, hash256, parseHeader } from '../dist/ledger/proof.js';
const show = (b) => P.bytesToHex(P.reverseBytes(b)), internal = (h) => P.reverseBytes(P.hexToBytes(h)), parse = (raw) => P.parseTx(Uint8Array.from(raw), C.sha256);
export class SimChain {
  /** `minFee`: refuse transactions that pay less, as real nodes do. Needs their source transactions. */
  constructor(path, { minFee = 0n } = {}) {
    this.minFee = minFee;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS txs(txid TEXT PRIMARY KEY, raw BLOB NOT NULL, height INTEGER, idx INTEGER, nodes TEXT, coin INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS spends(outpoint TEXT PRIMARY KEY, txid TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blocks(height INTEGER PRIMARY KEY, header TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sends(n INTEGER PRIMARY KEY, txid TEXT NOT NULL);`);
    this.headers = { headerAt: (h) => this.db.prepare('SELECT header FROM blocks WHERE height=?').get(h)?.header ?? null, tipHeight: () => this.db.prepare('SELECT coalesce(max(height),-1) h FROM blocks').get().h };
  }
  close() { this.db.close(); }
  #tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  /** Accept and mine at once. A repeated broadcast is recorded in `sends` but changes nothing. */
  broadcast(raw, sources = []) {
    const tx = parse(raw);
    if (this.minFee > 0n && this.#fee(tx, sources) < this.minFee) throw Error('fee too low');
    this.#tx(() => {
      this.db.prepare('INSERT INTO sends(txid) VALUES(?)').run(tx.txid);
      if (this.db.prepare('SELECT 1 FROM txs WHERE txid=?').get(tx.txid)) return;
      for (const i of tx.inputs) {
        const o = P.outpointKey(i.prevout);
        if (this.db.prepare('SELECT 1 FROM spends WHERE outpoint=?').get(o)) throw Error('double spend');
        this.db.prepare('INSERT INTO spends VALUES(?,?)').run(o, tx.txid);
      }
      this.db.prepare('INSERT INTO txs(txid,raw) VALUES(?,?)').run(tx.txid, tx.raw);
      this.#mine();
    });
  }
  /** Put a coin in a block without asking where it came from. Marked `coin` so that tests can count the rest. */
  fund(raw) { const tx = parse(raw); this.#tx(() => { if (this.db.prepare('INSERT INTO txs(txid,raw,coin) VALUES(?,?,1) ON CONFLICT DO NOTHING').run(tx.txid, tx.raw).changes) this.#mine(); }); }
  #fee(tx, sources) {
    const known = new Map(sources.map(parse).map((t) => [t.txid, t])), from = (id) => { const r = known.has(id) ? null : this.db.prepare('SELECT raw FROM txs WHERE txid=?').get(id); if (r) known.set(id, parse(r.raw)); if (!known.has(id)) throw Error('unknown parent'); return known.get(id); };
    return tx.inputs.reduce((n, i) => n + from(i.prevout.txid).outputs[i.prevout.vout].satoshis, 0n) - tx.outputs.reduce((n, o) => n + o.satoshis, 0n);
  }
  mine() { this.#tx(() => this.#mine()); }
  #mine() {
    const height = this.headers.tipHeight() + 1;
    const coinbase = P.serializeTx({ version: 1, lockTime: 0, inputs: [{ prevout: { txid: '0'.repeat(64), vout: 0xffffffff }, unlockingScript: P.encodePush(C.randomBytes(8)), sequence: 0xffffffff }], outputs: [{ satoshis: 1n, lockingScript: Uint8Array.of(0x51) }] });
    const txs = [coinbase, ...this.db.prepare('SELECT raw FROM txs WHERE height IS NULL ORDER BY txid').all().map((r) => r.raw)].map(parse);
    const paths = txs.map(() => []); let level = txs.map((t) => internal(t.txid)), pos = txs.map((_, i) => i);
    while (level.length > 1) {
      pos.forEach((p, i) => { const s = p ^ 1; paths[i].push(s < level.length ? show(level[s]) : '*'); });
      const up = []; for (let i = 0; i < level.length; i += 2) up.push(hash256(P.concatBytes(level[i], level[i + 1] ?? level[i]))); level = up; pos = pos.map((p) => p >> 1);
    }
    const prev = this.headers.headerAt(height - 1), head = P.concatBytes(P.u32le(1), prev ? hash256(P.hexToBytes(prev)) : new Uint8Array(32), level[0], P.u32le(height), P.u32le(POW_LIMITS.simulation));
    let hex; for (let n = 0; ; n++) { hex = P.bytesToHex(P.concatBytes(head, P.u32le(n))); try { parseHeader(hex, POW_LIMITS.simulation); break; } catch { /* next nonce */ } }
    this.db.prepare('INSERT INTO blocks VALUES(?,?)').run(height, hex);
    txs.forEach((t, i) => i && this.db.prepare('UPDATE txs SET height=?,idx=?,nodes=? WHERE txid=?').run(height, i, JSON.stringify(paths[i]), t.txid));
  }
  /** Drop the tip block; its transactions return to the mempool. */
  reorgTip() { this.#tx(() => { const h = this.headers.tipHeight(); this.db.prepare('DELETE FROM blocks WHERE height=?').run(h); this.db.prepare('UPDATE txs SET height=NULL,idx=NULL,nodes=NULL WHERE height=?').run(h); }); }
  /** Nodes drop a transaction that is not in a block, as they may after a reorganization. */
  forget(txid) { this.#tx(() => { if (this.db.prepare('DELETE FROM txs WHERE txid=? AND height IS NULL').run(txid).changes) this.db.prepare('DELETE FROM spends WHERE txid=?').run(txid); }); }
  #proof(txid) { const r = this.db.prepare('SELECT * FROM txs WHERE txid=? AND height IS NOT NULL').get(txid); return r && { raw: Uint8Array.from(r.raw), proof: { height: r.height, index: r.idx, nodes: JSON.parse(r.nodes) } }; }
  // Same order as the testnet connector: the transaction itself, the rivals it was told about, then whatever spent its inputs.
  evidence(raw, rivals = []) {
    const tx = parse(raw), own = this.#proof(tx.txid); if (own) return { proof: own.proof };
    for (const r of rivals) { const rival = this.#proof(parse(r).txid); if (rival) return { conflict: { rawTx: rival.raw, proof: rival.proof } }; }
    for (const i of tx.inputs) {
      const s = this.db.prepare('SELECT txid FROM spends WHERE outpoint=?').get(P.outpointKey(i.prevout)), other = s && s.txid !== tx.txid && this.#proof(s.txid);
      if (other) return { conflict: { rawTx: other.raw, proof: other.proof } };
    }
    return null;
  }
}
