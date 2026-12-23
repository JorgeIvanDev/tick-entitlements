// What a BSV Broadcaster status says about a transaction. The documented order is RECEIVED,
// SENT_TO_NETWORK, ACCEPTED_BY_NETWORK, SEEN_ON_NETWORK, MINED, IMMUTABLE
// (bsvblockchain.com/docs/guides/services/broadcasting/). The live testnet service also reports
// SEEN_MULTIPLE_NODES, which the page did not list on 2026-12-23.
export type Verdict = 'accepted' | 'refused' | 'undecided';

const ACCEPTED: ReadonlySet<string> = new Set(['ACCEPTED_BY_NETWORK', 'SEEN_ON_NETWORK', 'SEEN_MULTIPLE_NODES', 'SEEN_ON_MULTIPLE_NODES', 'MINED', 'IMMUTABLE']);
const REFUSED: ReadonlySet<string> = new Set(['REJECTED', 'DOUBLE_SPEND_ATTEMPTED']);
/**
 * Only the statuses named above decide anything. RECEIVED and SENT_TO_NETWORK are given even to a
 * transaction no node can accept, and SEEN_IN_ORPHAN_MEMPOOL means that its parent is missing.
 */
export function verdictOf(status: string): Verdict {
  return ACCEPTED.has(status) ? 'accepted' : REFUSED.has(status) ? 'refused' : 'undecided';
}

/** Did the broadcaster's answer to the submission itself refuse it? Overload and outages are not refusals. */
export function refusedOutright(status: string): boolean {
  if (verdictOf(status) === 'refused') return true;
  const code = /^(?:HTTP_)?(4\d\d)$/.exec(status)?.[1];
  return code !== undefined && code !== '408' && code !== '429';
}
