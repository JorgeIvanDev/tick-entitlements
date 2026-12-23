import { test } from 'node:test'; import assert from 'node:assert/strict'; import { refusedOutright, verdictOf } from '../../dist/chain/tx-status.js';
test('broadcaster statuses: only acceptance by a node counts as accepted', () => {
  for (const s of ['ACCEPTED_BY_NETWORK', 'SEEN_ON_NETWORK', 'SEEN_MULTIPLE_NODES', 'SEEN_ON_MULTIPLE_NODES', 'MINED', 'IMMUTABLE']) assert.equal(verdictOf(s), 'accepted', s);
  for (const s of ['REJECTED', 'DOUBLE_SPEND_ATTEMPTED']) assert.equal(verdictOf(s), 'refused', s);
  for (const s of ['RECEIVED', 'SENT_TO_NETWORK', 'PENDING_RETRY', 'ACCEPTED', 'STORED', 'UNKNOWN', 'HTTP_202', '', 'seen_on_network', 'NOT_SEEN_', 'SEEN_IN_ORPHAN_MEMPOOL', 'SEEN_SOMETHING_NEW', 'MINED_IN_STALE_BLOCK', 'constructor']) assert.equal(verdictOf(s), 'undecided', s);
});
test('an overloaded or unreachable broadcaster is not a refusal', () => { for (const s of ['HTTP_400', '422', 'REJECTED']) assert.equal(refusedOutright(s), true, s); for (const s of ['HTTP_429', 'HTTP_408', 'HTTP_503', '503', 'HTTP_502', 'UNREACHABLE', 'ERR_UNKNOWN', 'RECEIVED']) assert.equal(refusedOutright(s), false, s); });
