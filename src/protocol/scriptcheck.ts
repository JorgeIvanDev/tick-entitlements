import { concatBytes, equalBytes } from './bytes.js';
import type { Bytes } from './bytes.js';
import { isCompressedPublicKeyShape } from './crypto.js';
import type { CryptoPort } from './crypto.js';
import { parseP2PKH, parseScript, parseVoucherLockingScript } from './script.js';
import { SIGHASH_ALL_FORKID, sighashPreimage } from './tx.js';
import type { TxView, UnsignedTx } from './tx.js';

export interface SpentOutput {
  readonly satoshis: bigint;
  readonly lockingScript: Bytes;
}

/**
 * Decides whether input `inputIndex` of `tx` validly spends `spent`.
 * Implementations: `templateScriptVerifier` (below, no dependencies, supports
 * exactly the two TICK1 templates) and the @bsv/sdk `Spend` interpreter
 * (src/chain/sdk.ts). CI checks that both agree on SDK-built transactions.
 */
export type ScriptVerifier = (tx: TxView, inputIndex: number, spent: SpentOutput) => boolean;

function checksig(crypto: CryptoPort, pubKey: Bytes, sigWithType: Bytes, tx: UnsignedTx, inputIndex: number, spent: SpentOutput): boolean {
  if (sigWithType.length < 9 || sigWithType[sigWithType.length - 1] !== SIGHASH_ALL_FORKID) return false;
  const der = sigWithType.subarray(0, sigWithType.length - 1);
  const preimage = sighashPreimage(tx, inputIndex, spent.lockingScript, spent.satoshis, SIGHASH_ALL_FORKID, crypto.sha256);
  // CryptoPort hashes once more, so the signed digest is SHA256d(preimage) as consensus requires.
  return crypto.verify(pubKey, crypto.sha256(preimage), der);
}

/** Fail-closed verifier for the voucher lock and P2PKH. Anything else returns false. */
export function templateScriptVerifier(crypto: CryptoPort): ScriptVerifier {
  return (tx, inputIndex, spent) => {
    const input = tx.inputs[inputIndex];
    if (!input) return false;
    let chunks;
    try {
      chunks = parseScript(input.unlockingScript);
    } catch {
      return false;
    }
    const voucherLock = parseVoucherLockingScript(spent.lockingScript);
    if (voucherLock) {
      const sig = chunks.length === 1 ? chunks[0]!.data : undefined;
      return sig !== undefined && checksig(crypto, voucherLock.ownerPubKey, sig, tx, inputIndex, spent);
    }
    const pkh = parseP2PKH(spent.lockingScript);
    if (pkh) {
      if (chunks.length !== 2) return false;
      const sig = chunks[0]!.data;
      const pub = chunks[1]!.data;
      if (!sig || !pub || !isCompressedPublicKeyShape(pub) || !equalBytes(crypto.hash160(pub), pkh)) return false;
      return checksig(crypto, pub, sig, tx, inputIndex, spent);
    }
    return false;
  };
}

/** Core signer (SIGHASH_ALL|FORKID). Used by tests and as an SDK cross-check; production builds use @bsv/sdk. */
export function signInput(crypto: CryptoPort, privateKey: Bytes, tx: UnsignedTx, inputIndex: number, spent: SpentOutput): Bytes {
  const preimage = sighashPreimage(tx, inputIndex, spent.lockingScript, spent.satoshis, SIGHASH_ALL_FORKID, crypto.sha256);
  return concatBytes(crypto.sign(privateKey, crypto.sha256(preimage)), Uint8Array.of(SIGHASH_ALL_FORKID));
}
