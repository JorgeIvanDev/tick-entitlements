// Drives one operation: claim -> record intent -> broadcast -> reconcile. After a crash the next
// worker resumes from durable state and only ever sends exact committed bytes: the operation's own
// transaction or, once someone has submitted one, its release.
import { setTimeout as sleep } from 'node:timers/promises';
import { nodeCrypto } from '../crypto/node.js';
import type { Bytes } from '../protocol/bytes.js';
import { txidOf } from '../protocol/tx.js';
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

export interface AuditResult {
  /** Operations whose transaction was found in a new block after a reorganization. */
  readonly renewed: readonly string[];
  /** Operations still without a valid block proof. Their vouchers stay frozen. */
  readonly unproven: readonly string[];
  /** The first explorer failure, if any. The audit is then incomplete. */
  readonly error?: string;
}
/** One reorganization check: re-verify block proofs, then look for new ones where the old block is gone. */
export async function auditOnce(o: { store: Store; chain: ChainPort; minConfirmations?: number; depth?: number }): Promise<AuditResult> {
  const { store, chain, minConfirmations = 1, depth } = o;
  const renewed: string[] = [];
  let error: string | undefined;
  try { await store.auditProofs(chain.headers, minConfirmations, depth); } catch (e) { error = (e as Error).message; }
  for (const op of store.unproven()) {
    try {
      const settledBy = store.settledBy(op), original = { txid: op.txid!, raw: Uint8Array.from(op.candidate!), sources: store.sourcesOf(op) };
      const rivals = [original, ...store.releasesOf(op)];
      // Ask about the very transaction that settled this operation. Others can spend the same coins: once a
      // transfer is released, the voucher's next transfer does. Such a one must neither be taken for the
      // release nor hide that nodes dropped it.
      const asked = rivals.find((r) => r.txid === settledBy) ?? original;
      const seen = await chain.evidence(asked.raw, rivals.filter((r) => r !== asked).map((r) => r.raw));
      // Anything but the transaction that settled this operation before means that another one took its
      // place. That is for a person to resolve.
      const proof = asked.txid === settledBy ? seen?.proof : seen?.conflict && txidOf(seen.conflict.rawTx, nodeCrypto.sha256) === settledBy ? seen.conflict.proof : undefined;
      if (proof) { await store.renewProof(op.id, proof, chain.headers, minConfirmations); renewed.push(op.id); }
      // Nodes normally keep a transaction whose block is undone, but they may drop it. Send the same bytes again.
      else if (!seen && asked.txid === settledBy) try { await chain.broadcast(asked.raw, asked.sources); } catch { /* proves nothing; the next audit looks again */ }
    } catch (e) { error ??= (e as Error).message; }
  }
  return { renewed, unproven: store.unproven().map((op) => op.id), ...(error === undefined ? {} : { error }) };
}

export type WorkerEvent = { readonly kind: 'settle'; readonly result: WorkResult } | { readonly kind: 'audit'; readonly result: AuditResult };
export interface WorkerOptions {
  readonly store: Store;
  readonly chain: ChainPort;
  readonly worker: string;
  readonly signal: AbortSignal;
  readonly onEvent?: (e: WorkerEvent) => void;
  readonly minConfirmations?: number;
  /** Wait when nothing is due. */
  readonly idleMs?: number;
  /** Wait before asking again about a transaction that is not in a block yet. */
  readonly retryMs?: number;
  /** Lease per operation. Keep it longer than the explorer client's own retries, or finished checks are thrown away. */
  readonly ttlMs?: number;
  readonly auditMs?: number;
  /** Used instead of `auditMs` while an audit is incomplete or a voucher is frozen. */
  readonly auditRetryMs?: number;
  /** Confirmations after which a block is no longer re-checked. */
  readonly auditDepth?: number;
}
/**
 * A standing worker. It settles operations as they come due and checks for reorganized blocks at
 * start-up and on a timer. The two run side by side, so a long audit does not hold up settlement.
 * Explorer failures are reported and retried; a database failure ends it with an error.
 * After `signal` aborts it finishes the step in hand and resolves.
 */
export async function runWorker(o: WorkerOptions): Promise<void> {
  const { store, chain, worker, signal, onEvent = () => {}, minConfirmations = 1, idleMs = 1_000, retryMs = 20_000, ttlMs = 5 * 60_000, auditMs = 10 * 60_000, auditRetryMs = 60_000, auditDepth = 144 } = o;
  // Node fires a timer at once when its delay is out of range, which would turn a loop into a flood.
  for (const ms of [idleMs, retryMs, auditMs, auditRetryMs]) if (!(ms >= 0 && ms < 2 ** 31)) throw new Error('invalid interval');
  if (signal.aborted) return;
  const stop = new AbortController();
  const halt = (): void => stop.abort();
  signal.addEventListener('abort', halt, { once: true });
  /** Repeats `step`, waiting as long as it asks. If either loop fails, both stop. */
  const loop = async (step: () => Promise<number>): Promise<void> => {
    try { while (!stop.signal.aborted) await sleep(await step(), undefined, { signal: stop.signal }).catch(() => {}); } finally { halt(); }
  };
  const loops = [
    loop(async () => {
      const result = await workOnce({ store, chain, worker, ttlMs, minConfirmations, retryMs });
      if (!result) return idleMs;
      onEvent({ kind: 'settle', result });
      return 0;
    }),
    loop(async () => {
      const began = Date.now();
      const result = await auditOnce({ store, chain, minConfirmations, depth: auditDepth });
      onEvent({ kind: 'audit', result });
      // Rest at least as long as the audit took. A voucher that stays frozen must not keep the explorer busy.
      return Math.max(result.error !== undefined || result.unproven.length > 0 ? auditRetryMs : auditMs, Date.now() - began);
    }),
  ];
  try { await Promise.all(loops); } finally { await Promise.allSettled(loops); signal.removeEventListener('abort', halt); }
}
