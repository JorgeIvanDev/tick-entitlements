// Connects the durable ledger to BSV testnet: broadcast through the official broadcaster, evidence
// and headers from WhatsOnChain. Every answer is re-verified by src/ledger/proof.ts, so the explorer
// can withhold evidence but cannot forge inclusion without doing the header's proof of work.
// If our transaction is unknown to the explorer, it asks who spent our inputs. A different, mined
// spender is returned as a conflict, which the ledger verifies in the same way.
import { Transaction } from '@bsv/sdk';
import { bytesToHex, concatBytes, hexToBytes, reverseBytes, u32le } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { nodeCrypto } from '../crypto/node.js';
import { TESTNET_ENDPOINTS, assertTestnetEndpoint } from '../protocol/network.js';
import { parseTx, txidOf } from '../protocol/tx.js';
import type { HeaderSource, InclusionProof } from '../ledger/proof.js';
import type { Evidence } from '../ledger/store.js';
import type { ChainPort } from '../ledger/worker.js';
import type { BroadcastResult } from './testnet.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function headerHex(b: { version: number; previousblockhash?: string; merkleroot: string; time: number; bits: string; nonce: number }): string {
  const rev = (h: string): Bytes => reverseBytes(hexToBytes(h));
  return bytesToHex(concatBytes(u32le(b.version), rev(b.previousblockhash || '0'.repeat(64)), rev(b.merkleroot), u32le(b.time), u32le(Number.parseInt(b.bits, 16)), u32le(b.nonce)));
}

export function testnetLedgerChain(o: { broadcaster: { broadcast(tx: Transaction): Promise<BroadcastResult> }; fetch?: FetchLike }): ChainPort {
  const doFetch: FetchLike = o.fetch ?? ((u, i) => globalThis.fetch(u, i));
  /** null = not found. Any other failure throws, so an outage is never read as "not mined". */
  const get = async <T>(path: string, missing: readonly number[] = [404]): Promise<T | null> => {
    const res = await doFetch(assertTestnetEndpoint(`${TESTNET_ENDPOINTS.whatsOnChainApi}/${path}`), { headers: { Accept: 'application/json' } });
    if (missing.includes(res.status)) return null;
    if (!res.ok) throw new Error(`explorer returned HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  const headers: HeaderSource = {
    async headerAt(height) {
      const b = await get<Parameters<typeof headerHex>[0]>(`block/height/${height}`);
      return b ? headerHex(b) : null;
    },
    async tipHeight() {
      const i = await get<{ blocks?: number }>('chain/info');
      if (!Number.isSafeInteger(i?.blocks)) throw new Error('explorer returned no tip height');
      return i!.blocks!;
    },
  };
  const mined = async (txid: string): Promise<InclusionProof | 'unconfirmed' | null> => {
    const info = await get<{ blockheight?: number }>(`tx/hash/${txid}`);
    if (!info) return null;
    if (!Number.isSafeInteger(info.blockheight) || info.blockheight! <= 0) return 'unconfirmed';
    const list = await get<{ index: number; nodes: string[] }[] | { index: number; nodes: string[] }>(`tx/${txid}/proof/tsc`);
    const p = Array.isArray(list) ? list[0] : list;
    return p ? { height: info.blockheight!, index: p.index, nodes: p.nodes } : 'unconfirmed';
  };
  return {
    headers,
    async broadcast(raw, sources) {
      const tx = Transaction.fromHex(bytesToHex(raw));
      const byId = new Map(sources.map((s) => [txidOf(s, nodeCrypto.sha256), s]));
      for (const input of tx.inputs) {
        const s = byId.get(input.sourceTXID ?? '');
        if (s) input.sourceTransaction = Transaction.fromHex(bytesToHex(s));
      }
      const r = await o.broadcaster.broadcast(tx); // advisory: only a verified proof settles an operation
      return `${r.status} ${r.detail}`.trim();
    },
    async evidence(raw, rivals = []): Promise<Evidence | null> {
      const tx = parseTx(raw, nodeCrypto.sha256);
      const own = await mined(tx.txid);
      if (own && own !== 'unconfirmed') return { proof: own };
      for (const rival of rivals) {
        const proof = await mined(txidOf(rival, nodeCrypto.sha256));
        if (proof && proof !== 'unconfirmed') return { conflict: { rawTx: rival, proof } };
      }
      if (own) return null;
      for (const { prevout } of tx.inputs) {
        // 404: the output is unspent. 400: the explorer has not seen it. Neither is a conflict, and
        // neither may stop the ledger from sending our transaction again.
        const s = await get<{ txid?: string }>(`tx/${prevout.txid}/${prevout.vout}/spent`, [400, 404]);
        if (!s || typeof s.txid !== 'string' || !/^[0-9a-f]{64}$/.test(s.txid) || s.txid === tx.txid) continue;
        const proof = await mined(s.txid);
        if (!proof || proof === 'unconfirmed') continue;
        const res = await doFetch(assertTestnetEndpoint(`${TESTNET_ENDPOINTS.whatsOnChainApi}/tx/${s.txid}/hex`));
        if (!res.ok) throw new Error(`explorer returned HTTP ${res.status}`);
        return { conflict: { rawTx: hexToBytes((await res.text()).trim()), proof } };
      }
      return null;
    },
  };
}
