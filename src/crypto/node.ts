// Node built-in crypto adapter. Zero dependencies; OpenSSL provides secp256k1.
import { createECDH, createHash, createPrivateKey, createPublicKey, ECDH, randomBytes, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Bytes } from '../protocol/bytes.js';
import { assertPrivateKey, isCompressedPublicKeyShape, isLowS, normalizeLowS, parseDerSignature } from '../protocol/crypto.js';
import type { CryptoPort } from '../protocol/crypto.js';

const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

function uncompressed(pub: Bytes): Buffer {
  return ECDH.convertKey(Buffer.from(pub), 'secp256k1', undefined, undefined, 'uncompressed') as Buffer;
}

function publicKeyObject(pub: Bytes): KeyObject {
  const u = uncompressed(pub);
  return createPublicKey({ key: { kty: 'EC', crv: 'secp256k1', x: b64u(u.subarray(1, 33)), y: b64u(u.subarray(33, 65)) }, format: 'jwk' });
}

function privateKeyObject(priv: Bytes): KeyObject {
  const e = createECDH('secp256k1');
  e.setPrivateKey(Buffer.from(priv));
  const u = e.getPublicKey(null, 'uncompressed');
  return createPrivateKey({
    key: { kty: 'EC', crv: 'secp256k1', d: b64u(priv), x: b64u(u.subarray(1, 33)), y: b64u(u.subarray(33, 65)) },
    format: 'jwk',
  });
}

const sha256 = (data: Bytes): Bytes => new Uint8Array(createHash('sha256').update(data).digest());

export const nodeCrypto: CryptoPort = {
  name: 'node:crypto',
  sha256,
  hash160: (data) => new Uint8Array(createHash('ripemd160').update(sha256(data)).digest()),
  randomBytes: (n) => new Uint8Array(randomBytes(n)),
  publicKeyFromPrivate(priv) {
    assertPrivateKey(priv);
    const e = createECDH('secp256k1');
    e.setPrivateKey(Buffer.from(priv));
    return new Uint8Array(e.getPublicKey(null, 'compressed'));
  },
  sign(priv, message) {
    assertPrivateKey(priv);
    const der = sign('sha256', message, { key: privateKeyObject(priv), dsaEncoding: 'der' });
    return normalizeLowS(new Uint8Array(der));
  },
  verify(pub, message, signature) {
    try {
      if (!isCompressedPublicKeyShape(pub) || parseDerSignature(signature) === null || !isLowS(signature)) return false;
      return verify('sha256', message, { key: publicKeyObject(pub), dsaEncoding: 'der' }, signature);
    } catch {
      return false;
    }
  },
  isValidPublicKey(pub) {
    if (!isCompressedPublicKeyShape(pub)) return false;
    try {
      uncompressed(pub);
      return true;
    } catch {
      return false;
    }
  },
};
