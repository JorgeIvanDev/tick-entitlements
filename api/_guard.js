// Shared server-side guard for the demo relay. The browser talks only to this
// origin (enforced by the page CSP: connect-src 'self'); these functions talk
// only to the official TESTNET endpoints below. There is no mainnet endpoint.
export const BROADCASTER = 'https://arcade-v2-testnet-us-1.bsvblockchain.tech';
export const WOC = 'https://api.whatsonchain.com/v1/bsv/test';

const TXID = /^[0-9a-f]{64}$/;
const WOC_PATHS = [/^tx\/[0-9a-f]{64}\/hex$/, /^tx\/[0-9a-f]{64}\/\d{1,5}\/spent$/, /^tx\/hash\/[0-9a-f]{64}$/, /^address\/[mn][1-9A-HJ-NP-Za-km-z]{25,34}\/unspent\/all$/, /^chain\/info$/];

export const isTxid = (s) => typeof s === 'string' && TXID.test(s);
export const isAllowedWocPath = (p) => typeof p === 'string' && WOC_PATHS.some((r) => r.test(p));

export function isTxHex(s) {
  return typeof s === 'string' && s.length >= 20 && s.length <= 2_000_000 && s.length % 2 === 0 && /^[0-9a-f]+$/.test(s);
}

export async function upstream(url, init = {}) {
  if (!url.startsWith(`${BROADCASTER}/`) && !url.startsWith(`${WOC}/`)) throw new Error('relay refused a non-testnet URL');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  const reads = (init.method ?? 'GET') === 'GET';
  try {
    for (let n = 1; ; n++) {
      const res = await fetch(url, { ...init, signal: ctrl.signal });
      // WhatsOnChain limits requests per second. Reads are retried; a broadcast is sent once.
      if (reads && res.status === 429 && n < 4) {
        await res.arrayBuffer();
        await new Promise((r) => setTimeout(r, 1_000 * n));
        continue;
      }
      return { status: res.status, contentType: res.headers.get('content-type') ?? 'text/plain', text: await res.text() };
    }
  } finally {
    clearTimeout(timer);
  }
}

export function send(res, status, body, contentType = 'application/json') {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', contentType);
  res.status(status).send(typeof body === 'string' ? body : JSON.stringify(body));
}
