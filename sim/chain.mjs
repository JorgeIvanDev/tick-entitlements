// SIMULATED chain in its own SQLite file, shared by processes. Real serialization, txids,
// merkle roots and headers; trivial difficulty; NO script or signature checks; NO network.
import {DatabaseSync} from 'node:sqlite';
import {parseTx, serializeTx, hash256, displayHash, internalHash} from '../core/tx.mjs';
import {parseHeader, POW_LIMITS} from '../core/proof.mjs';
import {randomBytes} from 'node:crypto';
export class SimChain {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS txs(txid TEXT PRIMARY KEY, raw BLOB NOT NULL, height INTEGER, idx INTEGER, nodes TEXT);
      CREATE TABLE IF NOT EXISTS spends(outpoint TEXT PRIMARY KEY, txid TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blocks(height INTEGER PRIMARY KEY, header TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sends(n INTEGER PRIMARY KEY, txid TEXT NOT NULL);`);
    this.headers = {headerAt: h => this.db.prepare('SELECT header FROM blocks WHERE height=?').get(h)?.header ?? null,
      tipHeight: () => this.db.prepare('SELECT coalesce(max(height),-1) h FROM blocks').get().h};
  }
  close() { this.db.close(); }
  #tx(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  /** Accept into the mempool, then mine immediately unless autoMine is off. */
  broadcast(raw, {autoMine = true} = {}) {
    const tx = parseTx(raw);
    this.#tx(() => {
      this.db.prepare('INSERT INTO sends(txid) VALUES(?)').run(tx.txid);
      if (this.db.prepare('SELECT 1 FROM txs WHERE txid=?').get(tx.txid)) return;
      for (const i of tx.inputs) {
        if (this.db.prepare('SELECT 1 FROM spends WHERE outpoint=?').get(i.outpoint)) throw Error('double spend');
        this.db.prepare('INSERT INTO spends VALUES(?,?)').run(i.outpoint, tx.txid);
      }
      this.db.prepare('INSERT INTO txs(txid,raw) VALUES(?,?)').run(tx.txid, tx.raw);
      if (autoMine) this.#mine();
    });
  }
  mine() { this.#tx(() => this.#mine()); }
  #mine() {
    const height = this.headers.tipHeight() + 1;
    const coinbase = serializeTx({inputs: [{outpoint: `${'0'.repeat(64)}:4294967295`, script: Buffer.concat([Buffer.from([8]), randomBytes(8)])}], outputs: [{satoshis: 1, script: Buffer.from([0x51])}]});
    const txs = [coinbase, ...this.db.prepare('SELECT raw FROM txs WHERE height IS NULL ORDER BY txid').all().map(r => r.raw)].map(parseTx);
    const paths = txs.map(() => []); let level = txs.map(t => internalHash(t.txid)), pos = txs.map((_, i) => i);
    while (level.length > 1) {
      pos.forEach((p, i) => { const s = p ^ 1; paths[i].push(s < level.length ? displayHash(level[s]) : '*'); });
      const up = []; for (let i = 0; i < level.length; i += 2) up.push(hash256(Buffer.concat([level[i], level[i + 1] ?? level[i]])));
      level = up; pos = pos.map(p => p >> 1);
    }
    const h = Buffer.alloc(80); h.writeUInt32LE(1, 0);
    const prev = this.headers.headerAt(height - 1); if (prev) hash256(Buffer.from(prev, 'hex')).copy(h, 4);
    level[0].copy(h, 36); h.writeUInt32LE(height, 68); h.writeUInt32LE(POW_LIMITS.simulation, 72);
    for (let n = 0; ; n++) { h.writeUInt32LE(n, 76); try { parseHeader(h.toString('hex'), POW_LIMITS.simulation); break; } catch {} }
    this.db.prepare('INSERT INTO blocks VALUES(?,?)').run(height, h.toString('hex'));
    txs.forEach((t, i) => i && this.db.prepare('UPDATE txs SET height=?,idx=?,nodes=? WHERE txid=?').run(height, i, JSON.stringify(paths[i]), t.txid));
  }
  /** Drop the tip block; its transactions return to the mempool. */
  reorgTip() { this.#tx(() => { const h = this.headers.tipHeight(); this.db.prepare('DELETE FROM blocks WHERE height=?').run(h); this.db.prepare('UPDATE txs SET height=NULL,idx=NULL,nodes=NULL WHERE height=?').run(h); }); }
  #proof(txid) { const r = this.db.prepare('SELECT * FROM txs WHERE txid=? AND height IS NOT NULL').get(txid); return r && {raw: r.raw, proof: {height: r.height, index: r.idx, nodes: JSON.parse(r.nodes)}}; }
  evidence(raw) {
    const tx = parseTx(raw), own = this.#proof(tx.txid); if (own) return {proof: own.proof};
    for (const i of tx.inputs) {
      const s = this.db.prepare('SELECT txid FROM spends WHERE outpoint=?').get(i.outpoint), other = s && s.txid !== tx.txid && this.#proof(s.txid);
      if (other) return {conflict: {rawTx: other.raw, proof: other.proof}};
    }
    return null;
  }
}
/** Unsigned, structurally valid transactions. Random funding input, so rebuilding gives different bytes. */
export const simBuilder = {build(op, need) {
  const inputs = [{outpoint: `${randomBytes(32).toString('hex')}:0`}]; if (need.spends) inputs.unshift({outpoint: need.spends});
  const script = need.commitment ? Buffer.concat([Buffer.from([32]), Buffer.from(need.commitment, 'hex'), Buffer.from([0x75, 0x51])]) : Buffer.from([0x51]);
  return {rawTx: serializeTx({inputs, outputs: [{satoshis: 1, script}]}), vout: need.commitment ? 0 : null};
}};
