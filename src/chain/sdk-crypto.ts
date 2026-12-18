// CryptoPort backed by @bsv/sdk. Used in browsers (no node:crypto there) and
// cross-checked against src/crypto/node.ts in CI and in the demo's self-test.
import { Hash, PrivateKey, PublicKey, Signature } from '@bsv/sdk';
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { assertPrivateKey, isCompressedPublicKeyShape, isLowS, normalizeLowS, parseDerSignature } from '../protocol/crypto.js';
import type { CryptoPort } from '../protocol/crypto.js';
import { fail } from '../protocol/errors.js';

const arr = (b: Bytes): number[] => Array.from(b);
const u8 = (a: number[]): Bytes => Uint8Array.from(a);

export function sdkPrivateKey(priv: Bytes): PrivateKey {
  assertPrivateKey(priv);
  return PrivateKey.fromString(bytesToHex(priv), 'hex');
}

export function sdkPublicKeyBytes(key: PrivateKey): Bytes {
  const hex = key.toPublicKey().toDER('hex') as string;
  const pub = hexToBytes(hex);
  if (!isCompressedPublicKeyShape(pub)) fail('BAD_KEY', 'SDK returned a non-compressed public key');
  return pub;
}

export const sdkCrypto: CryptoPort = {
  name: '@bsv/sdk',
  sha256: (d) => u8(Hash.sha256(arr(d))),
  hash160: (d) => u8(Hash.hash160(arr(d))),
  randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
  publicKeyFromPrivate: (priv) => sdkPublicKeyBytes(sdkPrivateKey(priv)),
  sign(priv, message) {
    const sig = sdkPrivateKey(priv).sign(arr(message));
    return normalizeLowS(u8(sig.toDER() as number[]));
  },
  verify(pub, message, signature) {
    try {
      if (!isCompressedPublicKeyShape(pub) || parseDerSignature(signature) === null || !isLowS(signature)) return false;
      return PublicKey.fromString(bytesToHex(pub)).verify(arr(message), Signature.fromDER(arr(signature)));
    } catch {
      return false;
    }
  },
  isValidPublicKey(pub) {
    if (!isCompressedPublicKeyShape(pub)) return false;
    try {
      PublicKey.fromString(bytesToHex(pub));
      return true;
    } catch {
      return false;
    }
  },
};
