import { WOC, isAllowedWocPath, send, upstream } from './_guard.js';

// GET ?path=tx/{txid}/hex | tx/{txid}/{vout}/spent | tx/hash/{txid} | address/{testnet address}/unspent/all | chain/info
export default async function handler(req, res) {
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
  const path = String(req.query?.path ?? '');
  if (!isAllowedWocPath(path)) return send(res, 400, { error: 'path not allowed' });
  try {
    const r = await upstream(`${WOC}/${path}`, { headers: { Accept: 'application/json, text/plain' } });
    return send(res, r.status, r.text, r.contentType);
  } catch (e) {
    return send(res, 502, { error: 'WhatsOnChain testnet unreachable', detail: String(e?.message ?? e).slice(0, 200) });
  }
}
