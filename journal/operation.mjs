// Isolated simulation. Candidate bytes are opaque mock data, not validated BSV transactions.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const str=x=>{if(typeof x!=='string'||!x.trim())throw Error('invalid field');return x;};
export class Journal {
 constructor(path){this.db=new DatabaseSync(path);this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, candidate TEXT, digest TEXT);`);}
 get(id){return this.db.prepare('SELECT * FROM operations WHERE id=?').get(id);}
 reserve({merchant,paymentRef,voucherId,owner,cents,termsHash}){[merchant,paymentRef,voucherId,owner,termsHash].forEach(str);if(!Number.isSafeInteger(cents)||cents<=0||! /^[a-f0-9]{64}$/.test(termsHash))throw Error('invalid terms');const id=JSON.stringify([merchant,paymentRef]);const fingerprint=hash(JSON.stringify([voucherId,owner,cents,termsHash]));this.db.prepare("INSERT INTO operations(id,fingerprint,state) VALUES(?,?,'reserved') ON CONFLICT(id) DO NOTHING").run(id,fingerprint);const row=this.get(id);if(row.fingerprint!==fingerprint)throw Error('request mismatch');return row;}
 persist(id,candidate){str(candidate);const digest=hash(candidate);this.db.prepare("UPDATE operations SET candidate=?,digest=?,state='prepared' WHERE id=? AND state='reserved'").run(candidate,digest,id);const row=this.get(id);if(!row||row.candidate!==candidate)throw Error('candidate mismatch');return row;}
 beginBroadcast(id){this.db.prepare("UPDATE operations SET state='unknown' WHERE id=? AND state='prepared'").run(id);const row=this.get(id);if(!row||row.state!=='unknown')throw Error('not broadcastable');return row;}
 // Only a trusted external verifier may supply these outcomes; no verifier is implemented here.
 reconcile(id,digest,outcome){if(!['verified','conflict'].includes(outcome))throw Error('invalid outcome');this.db.prepare("UPDATE operations SET state=? WHERE id=? AND digest=? AND state='unknown'").run(outcome,id,digest);const row=this.get(id);if(!row||row.digest!==digest||row.state!==outcome)throw Error('reconciliation mismatch');return row;}
 close(){this.db.close();}
}
