// Drives one operation at a time: claim -> build -> persist -> record intent -> broadcast -> reconcile.
// After a crash at any point the next worker resumes from the durable state, and only ever
// rebroadcasts the exact persisted bytes.
import {Fenced} from './store.mjs';
/** chain: {broadcast(raw), evidence(raw) -> evidence|null, headers}; builder.build(op, need) -> {rawTx, vout} */
export async function workOnce({store, chain, builder, worker, ttlMs = 30_000, minConfirmations = 1, retryMs = 1000, hook = () => {}}) {
  let op = store.claim(worker, ttlMs); if (!op) return null;
  hook('claimed');
  try {
    if (op.state === 'reserved') {
      const {rawTx, vout = null} = await builder.build(op, store.requirements(op));
      hook('built'); op = store.persist(op, rawTx, vout); hook('persisted');
    }
    let evidence = op.state === 'unknown' ? await chain.evidence(op.candidate) : null;
    if (!evidence) {
      op = store.beginBroadcast(op); hook('intent');
      try { await chain.broadcast(op.candidate); } catch { /* a failed or lost response proves nothing; stay unknown */ }
      hook('sent');
      evidence = await chain.evidence(op.candidate);
    }
    if (evidence) { hook('evidence'); return await store.reconcile(op, evidence, chain.headers, minConfirmations); }
    store.release(op, retryMs); return store.operation(op.id);
  } catch (e) {
    if (e instanceof Fenced) return {id: op.id, state: 'fenced'};
    try { store.release(op, retryMs); } catch (r) { if (!(r instanceof Fenced)) throw r; }
    return {id: op.id, state: 'retry', error: e.message};
  }
}
