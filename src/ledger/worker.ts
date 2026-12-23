// Drives one operation: claim -> record intent -> broadcast -> reconcile. After a crash the next
// worker resumes from durable state and only ever sends exact committed bytes: the operation's own
// transaction or, once someone has submitted one, its release.
import type { Bytes } from '../protocol/bytes.js';
import { Fenced } from './store.js';
import type { Evidence, Operation, Store } from './store.js';
import type { HeaderSource } from './proof.js';

export interface ChainPort {
  /** May return the broadcaster's answer. It is kept for the operator and never treated as evidence. */
  broadcast(raw: Bytes, sources: readonly Bytes[]): string | void | Promise<string | void>;
  /** `rivals`: known transactions that spend one of the same inputs, so that they can be looked up directly. */
  evidence(raw: Bytes, rivals?: readonly Bytes[]): Evidence | null | Promise<Evidence | null>;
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
    const releases = store.releasesOf(op);
    const rivals = releases.map((r) => r.raw);
    let evidence = op.state === 'unknown' ? await chain.evidence(raw, rivals) : null;
    if (!evidence) {
      op = store.beginBroadcast(op);
      hook('intent');
      const send = releases[0] ?? { raw, sources: store.sourcesOf(op) };
      let reply = 'none';
      try { reply = (await chain.broadcast(send.raw, send.sources)) ?? reply; } catch (e) { reply = `failed: ${(e as Error).message}`; } // proves nothing; stay unknown
      hook('sent');
      store.noteReply(op, reply);
      evidence = await chain.evidence(raw, rivals);
    }
    if (evidence) {
      hook('evidence');
      const r = await store.reconcile(op, evidence, chain.headers, minConfirmations);
      return { id: r.id, state: r.state };
    }
    store.retryLater(op, retryMs);
    return { id: op.id, state: 'unknown' };
  } catch (e) {
    if (e instanceof Fenced) return { id: op.id, state: 'fenced' };
    try { store.retryLater(op, retryMs); } catch (r) { if (!(r instanceof Fenced)) throw r; }
    return { id: op.id, state: 'retry', error: (e as Error).message };
  }
}
