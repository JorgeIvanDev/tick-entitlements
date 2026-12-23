// What a BSV Broadcaster status says about a transaction. The documented order is RECEIVED,
// SENT_TO_NETWORK, ACCEPTED_BY_NETWORK, SEEN_ON_NETWORK, MINED, IMMUTABLE
// (bsvblockchain.com/docs/guides/services/broadcasting/). The live testnet service also reports
// SEEN_MULTIPLE_NODES, which the page did not list on 2026-12-23.
export type Verdict = 'accepted' | 'refused' | 'undecided';

/** RECEIVED and SENT_TO_NETWORK are undecided: the service gives them even to a transaction no node can accept. */
export function verdictOf(status: string): Verdict {
  if (/^SEEN_[A-Z_]+$/.test(status) || status === 'ACCEPTED_BY_NETWORK' || status === 'MINED' || status === 'IMMUTABLE') return 'accepted';
  if (status === 'REJECTED' || status === 'DOUBLE_SPEND_ATTEMPTED') return 'refused';
  return 'undecided';
}

/** Did the broadcaster's answer to the submission itself refuse it? Overload and outages are not refusals. */
export function refusedOutright(status: string): boolean {
  if (verdictOf(status) === 'refused') return true;
  const code = /^(?:HTTP_)?(4\d\d)$/.exec(status)?.[1];
  return code !== undefined && code !== '408' && code !== '429';
}
