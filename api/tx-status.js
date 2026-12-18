import { BROADCASTER, isTxid, send, upstream } from './_guard.js';

// GET ?txid= -> BSV Broadcaster (testnet) GET /tx/{txid}
export default async function handler(req, res) {
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
  const txid = String(req.query?.txid ?? '');
  if (!isTxid(txid)) return send(res, 400, { error: 'bad txid' });
  try {
    const r = await upstream(`${BROADCASTER}/tx/${txid}`, { headers: { Accept: 'application/json' } });
    return send(res, r.status, r.text, r.contentType);
  } catch (e) {
    return send(res, 502, { error: 'testnet broadcaster unreachable', detail: String(e?.message ?? e).slice(0, 200) });
  }
}
