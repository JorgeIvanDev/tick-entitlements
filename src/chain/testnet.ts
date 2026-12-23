// Testnet I/O. Every URL is built from TESTNET_ENDPOINTS and checked by
// assertTestnetEndpoint; there is no mainnet endpoint and no fallback to one.
// In browsers the same calls go through the demo's same-origin relay (/api/*),
// which applies the identical allowlist server-side.
import { Teranode, Transaction } from '@bsv/sdk';
import { fail } from '../protocol/errors.js';
import { TESTNET_ENDPOINTS, assertTestnetEndpoint, decodeTestnetAddress } from '../protocol/network.js';
import { sdkCrypto } from './sdk-crypto.js';

export interface Utxo {
  readonly txid: string;
  readonly vout: number;
  readonly satoshis: number;
  readonly height: number;
}

export interface BroadcastResult {
  readonly ok: boolean;
  readonly txid?: string;
  /** Broadcaster status text (e.g. RECEIVED, SEEN_ON_NETWORK, REJECTED) or error code. */
  readonly status: string;
  /** Short broadcaster message, kept verbatim for evidence. */
  readonly detail: string;
}

export interface TxInfo {
  readonly txid: string;
  readonly confirmations: number;
  readonly blockHeight?: number;
  readonly blockHash?: string;
}

const TXID_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^(?:[0-9a-f]{2})+$/;
const FINAL_FAILURES = new Set(['REJECTED', 'DOUBLE_SPEND_ATTEMPTED']);

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Hex for broadcasting: Extended Format (preferred by the broadcaster) when available, else raw. */
export function broadcastHex(tx: Transaction): string {
  const ef = (tx as unknown as { toHexEF?: () => string }).toHexEF;
  return typeof ef === 'function' ? ef.call(tx) : tx.toHex();
}

function clip(s: unknown, n = 400): string {
  const text = typeof s === 'string' ? s : JSON.stringify(s);
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

/** Interprets a BSV Broadcaster (arcade) JSON response. */
export function interpretBroadcaster(httpStatus: number, body: Record<string, unknown>): BroadcastResult {
  const txStatus = typeof body.txStatus === 'string' ? body.txStatus : undefined;
  const txid = typeof body.txid === 'string' && TXID_RE.test(body.txid) ? body.txid : undefined;
  const ok = httpStatus >= 200 && httpStatus < 300 && txStatus !== undefined && !FINAL_FAILURES.has(txStatus);
  const detail = clip(body.extraInfo ?? body.detail ?? body.title ?? body.message ?? body);
  const result: BroadcastResult = { ok, status: txStatus ?? `HTTP_${httpStatus}`, detail };
  return txid ? { ...result, txid } : result;
}

export class TestnetClient {
  readonly #fetch: FetchLike;
  readonly #relay: string | undefined;

  /** `relay`: same-origin prefix (e.g. '/api') for browsers; omit in Node to call the endpoints directly. */
  constructor(opts: { fetch?: FetchLike; relay?: string } = {}) {
    this.#fetch = opts.fetch ?? ((u, i) => globalThis.fetch(u, i));
    this.#relay = opts.relay;
  }

  #woc(path: string): string {
    if (this.#relay) return `${this.#relay}/woc?path=${encodeURIComponent(path)}`;
    return assertTestnetEndpoint(`${TESTNET_ENDPOINTS.whatsOnChainApi}/${path}`);
  }

  async #get(url: string): Promise<Response> {
    const res = await this.#fetch(url, { headers: { Accept: 'application/json, text/plain' } });
    if (!res.ok) fail('MISSING_EVIDENCE', `GET ${url} -> HTTP ${res.status}`);
    return res;
  }

  async rawTx(txid: string): Promise<string> {
    if (!TXID_RE.test(txid)) fail('BAD_FIELD', 'bad txid');
    const hex = (await (await this.#get(this.#woc(`tx/${txid}/hex`))).text()).trim().toLowerCase();
    if (!HEX_RE.test(hex)) fail('BAD_TX', 'explorer returned non-hex transaction');
    return hex;
  }

  /** Fetches and re-hashes: the returned transaction is guaranteed to have the requested txid. */
  async transaction(txid: string): Promise<Transaction> {
    const tx = Transaction.fromHex(await this.rawTx(txid));
    if (tx.id('hex') !== txid) fail('BAD_TX', 'explorer returned a transaction with a different txid');
    return tx;
  }

  /** Spendable coins, unconfirmed ones included (height 0). An explorer error is never read as "no coins". */
  async utxos(address: string): Promise<Utxo[]> {
    decodeTestnetAddress(address, sdkCrypto.sha256);
    const body = (await (await this.#get(this.#woc(`address/${address}/unspent/all`))).json()) as { result?: unknown; error?: unknown } | null;
    if (body?.error) fail('MISSING_EVIDENCE', `explorer could not list coins: ${clip(body.error, 200)}`);
    const list = body?.result === null ? [] : body?.result;
    if (!Array.isArray(list)) return fail('MISSING_EVIDENCE', 'explorer returned no coin list');
    return list.flatMap((u: unknown) => {
      const x = u as { tx_hash?: string; tx_pos?: number; value?: number; height?: number; isSpentInMempoolTx?: boolean };
      return x.isSpentInMempoolTx !== true && typeof x.tx_hash === 'string' && TXID_RE.test(x.tx_hash) && Number.isSafeInteger(x.tx_pos) && Number.isSafeInteger(x.value)
        ? [{ txid: x.tx_hash, vout: x.tx_pos!, satoshis: x.value!, height: x.height ?? 0 }]
        : [];
    });
  }

  async txInfo(txid: string): Promise<TxInfo> {
    if (!TXID_RE.test(txid)) fail('BAD_FIELD', 'bad txid');
    const j = (await (await this.#get(this.#woc(`tx/hash/${txid}`))).json()) as { confirmations?: number; blockheight?: number; blockhash?: string };
    const info: TxInfo = { txid, confirmations: j.confirmations ?? 0 };
    return { ...info, ...(j.blockheight ? { blockHeight: j.blockheight } : {}), ...(j.blockhash ? { blockHash: j.blockhash } : {}) };
  }

  /** Broadcasts to the official testnet BSV Broadcaster. A rejection is returned, not thrown. */
  async broadcast(tx: Transaction): Promise<BroadcastResult> {
    if (this.#relay) {
      const res = await this.#fetch(`${this.#relay}/broadcast`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rawTx: broadcastHex(tx) }) });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return interpretBroadcaster(res.status, body);
    }
    const url = assertTestnetEndpoint(`${TESTNET_ENDPOINTS.broadcaster}/tx`);
    const r = await tx.broadcast(new Teranode(url));
    if (r.status === 'success') return { ok: true, txid: r.txid, status: 'ACCEPTED', detail: clip(r.message) };
    const failure: BroadcastResult = { ok: false, status: r.code, detail: clip(r.description) };
    return r.txid ? { ...failure, txid: r.txid } : failure;
  }

  /** Sends a transaction already in Extended Format. A rejection is returned, not thrown. */
  async broadcastEf(hex: string): Promise<BroadcastResult> {
    if (!HEX_RE.test(hex)) fail('BAD_TX', 'not hex');
    const url = this.#relay ? `${this.#relay}/broadcast` : assertTestnetEndpoint(`${TESTNET_ENDPOINTS.broadcaster}/tx`);
    const res = await this.#fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rawTx: hex }) });
    return interpretBroadcaster(res.status, (await res.json().catch(() => ({}))) as Record<string, unknown>);
  }

  /** The transaction that spent an output, or null. 404 means unspent; any other failure throws. */
  async spentBy(txid: string, vout: number): Promise<string | null> {
    if (!TXID_RE.test(txid) || !Number.isSafeInteger(vout) || vout < 0) fail('BAD_FIELD', 'bad outpoint');
    const res = await this.#fetch(this.#woc(`tx/${txid}/${vout}/spent`), { headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    const body = res.ok ? ((await res.json()) as { txid?: unknown }) : null;
    return typeof body?.txid === 'string' && TXID_RE.test(body.txid) ? body.txid : fail('MISSING_EVIDENCE', `explorer returned HTTP ${res.status}`);
  }

  /** Broadcaster's view of a transaction (txStatus, competingTxs for double spends). */
  async broadcastStatus(txid: string): Promise<Record<string, unknown>> {
    if (!TXID_RE.test(txid)) fail('BAD_FIELD', 'bad txid');
    const url = this.#relay ? `${this.#relay}/tx-status?txid=${txid}` : assertTestnetEndpoint(`${TESTNET_ENDPOINTS.broadcaster}/tx/${txid}`);
    const res = await this.#fetch(url, { headers: { Accept: 'application/json' } });
    return (await res.json().catch(() => ({ httpStatus: res.status }))) as Record<string, unknown>;
  }
}
