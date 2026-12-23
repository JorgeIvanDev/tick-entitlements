// An in-memory stand-in for testnet, as the phones see it through the relay. It parses Extended Format,
// checks every script, the fee and double spends as a node does, and can be told to lose messages.
import { nodeCrypto as C } from '../../dist/crypto/node.js'; import * as P from '../../dist/protocol/index.js';
const verify = P.templateScriptVerifier(C);
/**
 * Extended Format (BRC-30) is the standard format plus a marker and three fields per input. This takes the
 * extra parts out and gives what is left to the parser that has been proven on real transactions, so that
 * this file cannot share a mistake with the code it checks.
 */
export function parseExtended(hex) {
  const b = P.hexToBytes(hex), standard = [], spent = []; let i = 0;
  const skip = (n) => { if (i + n > b.length) throw Error('truncated'); return b.slice(i, (i += n)); }, keep = (n) => { const x = skip(n); standard.push(x); return x; };
  const count = (read) => { const x = read(1)[0]; if (x < 0xfd) return x; if (x !== 0xfd) throw Error('too big'); const [lo, hi] = read(2); return lo + hi * 256; };
  keep(4); if (P.bytesToHex(skip(6)) !== '0000000000ef') throw Error('not Extended Format');
  for (let n = count(keep); n > 0; n--) { keep(36); keep(count(keep)); keep(4); const satoshis = P.readU64le(skip(8)); spent.push({ satoshis, lockingScript: skip(count(skip)) }); }
  keep(b.length - i); return { tx: P.parseTx(P.concatBytes(...standard), C.sha256), spent };
}
export class FakeNet {
  txs = new Map(); spends = new Map(); heights = new Map(); offline = false; loseReplies = 0; refuseKnown = false; sends = [];
  #up() { if (this.offline) throw Error('network down'); }
  /** A faucet payment, already in a block. */
  fund(pubKeyHash, satoshis = 100_000n) { const tx = P.finalizeTx({ version: 1, lockTime: 0, inputs: [{ prevout: { txid: P.bytesToHex(C.randomBytes(32)), vout: 0 }, unlockingScript: Uint8Array.of(0x51), sequence: 0xffffffff }], outputs: [{ satoshis, lockingScript: P.buildP2PKH(pubKeyHash) }] }, C.sha256); this.txs.set(tx.txid, tx); this.heights.set(tx.txid, 1); return tx; }
  add({ tx, spent }) {
    if (this.txs.has(tx.txid)) { if (this.refuseKnown) throw Error('already known'); return; }
    let fee = 0n; tx.inputs.forEach((x, n) => {
      const out = this.txs.get(x.prevout.txid)?.outputs[x.prevout.vout], key = P.outpointKey(x.prevout); if (!out) throw Error('missing parent'); if (this.spends.has(key)) throw Error('double spend');
      if (out.satoshis !== spent[n].satoshis || !P.equalBytes(out.lockingScript, spent[n].lockingScript)) throw Error('wrong previous output'); if (!verify(tx, n, out)) throw Error(`input ${n}: script failed`); fee += out.satoshis;
    });
    for (const o of tx.outputs) fee -= o.satoshis; if (fee * 1000n < BigInt(tx.raw.length)) throw Error(`fee too low: ${fee}`);
    for (const x of tx.inputs) this.spends.set(P.outpointKey(x.prevout), tx.txid); this.txs.set(tx.txid, tx);
  }
  async rawTx(txid) { this.#up(); const t = this.txs.get(txid); if (!t) throw Error('HTTP 404'); return P.bytesToHex(t.raw); }
  async utxos(address) { this.#up(); const lock = P.buildP2PKH(P.decodeTestnetAddress(address, C.sha256)), out = []; for (const t of this.txs.values()) t.outputs.forEach((o, vout) => { if (P.equalBytes(o.lockingScript, lock) && !this.spends.has(`${t.txid}:${vout}`)) out.push({ txid: t.txid, vout, satoshis: Number(o.satoshis), height: this.heights.get(t.txid) ?? 0 }); }); return out; }
  async spentBy(txid, vout) { this.#up(); return this.spends.get(`${txid}:${vout}`) ?? null; }
  async broadcastEf(hex) { this.#up(); let p; try { p = parseExtended(hex); this.sends.push(p.tx.txid); this.add(p); } catch (e) { return { ok: false, status: 'REJECTED', detail: e.message }; } if (this.loseReplies > 0) { this.loseReplies--; throw Error('connection reset'); } return { ok: true, status: 'RECEIVED', detail: '' }; }
  async broadcastStatus(txid) { this.#up(); return this.txs.has(txid) ? { txStatus: 'SEEN_ON_NETWORK' } : { status: 404 }; }
}
export function person() { const privateKeyBytes = C.randomBytes(32), publicKey = C.publicKeyFromPrivate(privateKeyBytes), pubKeyHash = C.hash160(publicKey); return { privateKeyBytes, publicKey, pubKeyHash, address: P.encodeTestnetAddress(pubKeyHash, C.sha256) }; }
export { C, P };
