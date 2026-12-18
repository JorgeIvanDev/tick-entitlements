import { BROADCASTER, isTxHex, send, upstream } from './_guard.js';

// POST { rawTx: hex (EF or raw) } -> BSV Broadcaster (testnet) POST /tx
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const rawTx = req.body && typeof req.body === 'object' ? req.body.rawTx : undefined;
  if (!isTxHex(rawTx)) return send(res, 400, { error: 'rawTx must be lowercase hex' });
  try {
    const r = await upstream(`${BROADCASTER}/tx`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ rawTx }) });
    let body;
    try {
      body = JSON.parse(r.text);
    } catch {
      body = { detail: r.text.slice(0, 500) };
    }
    return send(res, r.status, body);
  } catch (e) {
    return send(res, 502, { error: 'testnet broadcaster unreachable', detail: String(e?.message ?? e).slice(0, 200) });
  }
}
