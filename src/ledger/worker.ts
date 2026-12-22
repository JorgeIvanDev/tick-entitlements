// Drives one operation: claim -> record intent -> broadcast -> reconcile. After a crash the next
// worker resumes from durable state and only ever rebroadcasts the exact committed bytes.
import type { Bytes } from '../protocol/bytes.js';
import { Fenced } from './store.js';
import type { Evidence, Operation, Store } from './store.js';
import type { HeaderSource } from './proof.js';

export interface ChainPort {
  broadcast(raw: Bytes, sources: readonly Bytes[]): void | Promise<void>;
  evidence(raw: Bytes): Evidence | null | Promise<Evidence | null>;
  readonly headers: HeaderSource;
}
export type WorkResult = { readonly id: string; readonly state: Operation['state'] | 'fenced' | 'retry'; readonly error?: string };

export async function workOnce(o: { store: Store; chain: ChainPort; worker: string; ttlMs?: number; minConfirmations?: number; retryMs?: number; hook?: (name: string) => void }): Promise<WorkResult | null> {
  const { store, chain, minConfirmations = 1, retryMs = 1000, hook = () => {} } = o;
  let op = store.claim(o.worker, o.ttlMs ?? 30_000);
  if (!op) return null;
  hook('claimed');
  try {
    const raw = Uint8Array.from(op.candidate!);
    let evidence = op.state === 'unknown' ? await chain.evidence(raw) : null;
    if (!evidence) {
      op = store.beginBroadcast(op);
      hook('intent');
      try { await chain.broadcast(raw, store.sourcesOf(op)); } catch { /* a failed or lost response proves nothing; stay unknown */ }
      hook('sent');
      evidence = await chain.evidence(raw);
    }
    if (evidence) {
      hook('evidence');
      const r = await store.reconcile(op, evidence, chain.headers, minConfirmations);
      return { id: r.id, state: r.state };
    }
    store.release(op, retryMs);
    return { id: op.id, state: 'unknown' };
  } catch (e) {
    if (e instanceof Fenced) return { id: op.id, state: 'fenced' };
    try { store.release(op, retryMs); } catch (r) { if (!(r instanceof Fenced)) throw r; }
    return { id: op.id, state: 'retry', error: (e as Error).message };
  }
}
