import { base58CheckDecode, base58CheckEncode, concatBytes } from './bytes.js';
import type { Bytes } from './bytes.js';
import { fail } from './errors.js';

/**
 * Hard network guard. v0.2 has exactly one network and no code path for any
 * other: there is no 'main' branch to fall back to, no default endpoint that
 * points at mainnet, and mainnet addresses/WIFs are refused on decode.
 */
export type Network = 'test';

export function assertTestnet(network: unknown): asserts network is Network {
  if (network !== 'test') fail('NETWORK_GUARD', `refusing network ${JSON.stringify(network)}; v0.2 is testnet-only`);
}

/** Official testnet endpoints, from bsvblockchain.com/docs/reference/networks (Dec 2026). */
export const TESTNET_ENDPOINTS = Object.freeze({
  /** BSV Broadcaster. Use @bsv/sdk `Teranode` with `${broadcaster}/tx`. Accepts EF or raw, not BEEF. */
  broadcaster: 'https://arcade-v2-testnet-us-1.bsvblockchain.tech',
  whatsOnChainApi: 'https://api.whatsonchain.com/v1/bsv/test',
  explorer: 'https://test.whatsonchain.com',
});

const ALLOWED_ENDPOINT_PREFIXES = [`${TESTNET_ENDPOINTS.broadcaster}/`, `${TESTNET_ENDPOINTS.whatsOnChainApi}/`];

/** Every outbound URL built by this package passes through here. */
export function assertTestnetEndpoint(url: string): string {
  if (typeof url !== 'string') fail('NETWORK_GUARD', 'endpoint must be a string');
  // Reject anything a URL parser could normalise into a different path (e.g. /test/../main/).
  if (/%2e|\\|(^|\/)\.\.?(\/|$|\?|#)/i.test(url)) fail('NETWORK_GUARD', 'endpoint URL contains dot segments or escapes');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail('NETWORK_GUARD', 'endpoint is not a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash) {
    fail('NETWORK_GUARD', 'endpoint must be plain https without credentials, port or fragment');
  }
  if (parsed.href !== url) fail('NETWORK_GUARD', 'endpoint must already be in canonical form');
  if (!ALLOWED_ENDPOINT_PREFIXES.some((p) => parsed.href.startsWith(p))) {
    fail('NETWORK_GUARD', `endpoint is not on the testnet allowlist: ${url}`);
  }
  return url;
}

export function explorerTxUrl(txid: string): string {
  if (!/^[0-9a-f]{64}$/.test(txid)) fail('BAD_FIELD', 'txid must be 64 lowercase hex characters');
  return `${TESTNET_ENDPOINTS.explorer}/tx/${txid}`;
}

export const TESTNET_P2PKH_VERSION = 0x6f;
export const MAINNET_P2PKH_VERSION = 0x00;
export const TESTNET_WIF_VERSION = 0xef;
export const MAINNET_WIF_VERSION = 0x80;

type Sha = (b: Bytes) => Bytes;

/** Decodes a testnet P2PKH address to its 20-byte hash. Mainnet addresses are refused. */
export function decodeTestnetAddress(address: string, sha256: Sha): Bytes {
  const payload = base58CheckDecode(address, sha256);
  if (payload.length !== 21) fail('BAD_ENCODING', 'P2PKH address payload must be 21 bytes');
  if (payload[0] === MAINNET_P2PKH_VERSION) fail('NETWORK_GUARD', 'mainnet address refused');
  if (payload[0] !== TESTNET_P2PKH_VERSION) fail('BAD_ENCODING', 'unsupported address version');
  return payload.subarray(1);
}

export function encodeTestnetAddress(hash160: Bytes, sha256: Sha): string {
  if (hash160.length !== 20) fail('BAD_ENCODING', 'hash160 must be 20 bytes');
  return base58CheckEncode(concatBytes(Uint8Array.of(TESTNET_P2PKH_VERSION), hash160), sha256);
}

/** Only compressed-key testnet WIFs are accepted. */
export function decodeTestnetWif(wif: string, sha256: Sha): Bytes {
  const payload = base58CheckDecode(wif, sha256);
  if (payload[0] === MAINNET_WIF_VERSION) fail('NETWORK_GUARD', 'mainnet WIF refused');
  if (payload[0] !== TESTNET_WIF_VERSION) fail('BAD_ENCODING', 'unsupported WIF version');
  if (payload.length !== 34 || payload[33] !== 0x01) fail('BAD_KEY', 'only compressed-key WIFs are supported');
  return payload.slice(1, 33);
}

export function encodeTestnetWif(privateKey: Bytes, sha256: Sha): string {
  if (privateKey.length !== 32) fail('BAD_KEY', 'private key must be 32 bytes');
  return base58CheckEncode(concatBytes(Uint8Array.of(TESTNET_WIF_VERSION), privateKey, Uint8Array.of(0x01)), sha256);
}
