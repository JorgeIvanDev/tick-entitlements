// Offline tests of the testnet client with an injected fetch: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TestnetClient, interpretBroadcaster } from '../../dist/chain/testnet.js';
import { TestnetKey } from '../../dist/chain/sdk.js';

function recorder(responder) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body } = responder(url, init);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch };
}

test('direct mode only ever requests allowlisted testnet URLs', async () => {
  const k = TestnetKey.generate();
  // The documented reply: unconfirmed coins have no height; coins already spent in the mempool are flagged.
  const coin = (over) => ({ tx_pos: 1, tx_hash: 'ab'.repeat(32), value: 12345, isSpentInMempoolTx: false, ...over });
  const r = recorder((url) => (url.endsWith('/unspent/all') ? { body: { address: k.address, result: [coin({ height: 5 }), coin({ tx_pos: 2 }), coin({ tx_pos: 3, isSpentInMempoolTx: true })], error: '' } } : { body: {} }));
  const c = new TestnetClient({ fetch: r.fetch });
  const utxos = await c.utxos(k.address);
  assert.deepEqual(utxos, [{ txid: 'ab'.repeat(32), vout: 1, satoshis: 12345, height: 5 }, { txid: 'ab'.repeat(32), vout: 2, satoshis: 12345, height: 0 }]);
  assert.equal(r.calls[0].url, `https://api.whatsonchain.com/v1/bsv/test/address/${k.address}/unspent/all`);
});

test('no coins and "cannot say" are different answers', async () => {
  const k = TestnetKey.generate(), ask = (body, status) => new TestnetClient({ fetch: recorder(() => ({ body, status })).fetch }).utxos(k.address);
  for (const result of [[], null]) assert.deepEqual(await ask({ result, error: '' }), []);
  for (const [body, status] of [[{ result: null, error: 'index unavailable' }], [{}], ['null'], [{ result: [] }, 500]]) await assert.rejects(ask(body, status), (e) => e.code === 'MISSING_EVIDENCE', JSON.stringify(body));
});

test('mainnet addresses are refused before any request is made', async () => {
  const r = recorder(() => ({ body: [] }));
  const c = new TestnetClient({ fetch: r.fetch });
  await assert.rejects(c.utxos('1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH'), (e) => e.code === 'NETWORK_GUARD');
  assert.equal(r.calls.length, 0);
});

test('explorer responses are re-hashed: a transaction with the wrong txid is refused', async () => {
  // Bitcoin genesis coinbase served for an unrelated txid.
  const genesisHex =
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000';
  const r = recorder(() => ({ body: genesisHex }));
  const c = new TestnetClient({ fetch: r.fetch });
  await assert.rejects(c.transaction('cd'.repeat(32)), (e) => e.code === 'BAD_TX');
  const ok = await c.transaction('4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
  assert.equal(ok.id('hex'), '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
});

test('relay mode routes through the same-origin relay and interprets broadcaster statuses', async () => {
  const r = recorder((url) => (url === '/api/broadcast' ? { status: 202, body: { txid: 'ef'.repeat(32), status: 202, txStatus: 'RECEIVED' } } : { body: {} }));
  const c = new TestnetClient({ fetch: r.fetch, relay: '/api' });
  const fakeTx = { toHex: () => '00', id: () => 'ef'.repeat(32) };
  const res = await c.broadcast(fakeTx);
  assert.deepEqual({ ok: res.ok, status: res.status, txid: res.txid }, { ok: true, status: 'RECEIVED', txid: 'ef'.repeat(32) });
  assert.equal(JSON.parse(r.calls[0].init.body).rawTx, '00');
  assert.equal(interpretBroadcaster(200, { txStatus: 'DOUBLE_SPEND_ATTEMPTED', competingTxs: ['aa'] }).ok, false);
  assert.equal(interpretBroadcaster(422, { title: 'Unprocessable', detail: 'script failed' }).ok, false);
});
