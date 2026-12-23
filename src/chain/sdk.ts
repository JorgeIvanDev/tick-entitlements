// Transaction construction with the official @bsv/sdk (4.0.1). Every SDK call
// here appears in the SDK's published reference; see docs/SDK-REVIEW.md.
import { LockingScript, P2PKH, SatoshisPerKilobyte, Script, Spend, Transaction, UnlockingScript } from '@bsv/sdk';
import type { PrivateKey, TransactionInput } from '@bsv/sdk';
import { bytesToHex, hexToBytes } from '../protocol/bytes.js';
import type { Bytes } from '../protocol/bytes.js';
import { fail } from '../protocol/errors.js';
import { decodeTestnetWif, encodeTestnetAddress, encodeTestnetWif } from '../protocol/network.js';
import { buildRedemptionMarker, buildVoucherLockingScript, parseVoucherLockingScript } from '../protocol/script.js';
import type { ScriptVerifier } from '../protocol/scriptcheck.js';
import { parseTxHex } from '../protocol/tx.js';
import type { Outpoint, TxView } from '../protocol/tx.js';
import { encodeVoucherFields, newVoucherId, signRedemption, signVoucherTerms } from '../protocol/voucher.js';
import type { SignedVoucher, VoucherTerms } from '../protocol/voucher.js';
import { sdkCrypto, sdkPrivateKey } from './sdk-crypto.js';

/**
 * Explicit fee model. The SDK's default (`LivePolicy`) reads the MAINNET
 * GorillaPool policy endpoint, so it is never used here (network guard).
 * 100 sat/kB is above the 1 sat/kB the testnet broadcaster accepted in Nov 2026.
 */
export const DEFAULT_FEE_SAT_PER_KB = 100;

/** A testnet key held as raw bytes; WIF import/export goes through the network guard. */
export class TestnetKey {
  readonly #priv: Bytes;
  readonly publicKey: Bytes;
  readonly pubKeyHash: Bytes;
  readonly address: string;

  private constructor(priv: Bytes) {
    this.#priv = Uint8Array.from(priv);
    this.publicKey = sdkCrypto.publicKeyFromPrivate(this.#priv);
    this.pubKeyHash = sdkCrypto.hash160(this.publicKey);
    this.address = encodeTestnetAddress(this.pubKeyHash, sdkCrypto.sha256);
  }

  static generate(): TestnetKey {
    for (;;) {
      try {
        return new TestnetKey(sdkCrypto.randomBytes(32));
      } catch {
        /* astronomically unlikely out-of-range scalar */
      }
    }
  }

  static fromWif(wif: string): TestnetKey {
    return new TestnetKey(decodeTestnetWif(wif, sdkCrypto.sha256));
  }

  static fromBytes(priv: Bytes): TestnetKey {
    return new TestnetKey(priv);
  }

  /** Testnet WIF (prefix c). Never log this. */
  toWif(): string {
    return encodeTestnetWif(this.#priv, sdkCrypto.sha256);
  }

  get privateKeyBytes(): Bytes {
    return Uint8Array.from(this.#priv);
  }

  sdk(): PrivateKey {
    return sdkPrivateKey(this.#priv);
  }

  p2pkhLock(): LockingScript {
    return new P2PKH().lock(Array.from(this.pubKeyHash));
  }
}

export function toLockingScript(script: Bytes): LockingScript {
  return new LockingScript(Script.fromHex(bytesToHex(script)).chunks);
}

/**
 * Unlock template for the voucher lock (<ownerPubKey> OP_CHECKSIG ...): one
 * push, the owner's SIGHASH_ALL|FORKID signature. The signature is produced
 * by the SDK's own P2PKH signer (same sighash over the spent output's actual
 * locking script); the P2PKH public-key push is dropped because the voucher
 * lock already contains the key.
 */
export function voucherUnlock(owner: TestnetKey): { sign: (tx: Transaction, inputIndex: number) => Promise<UnlockingScript>; estimateLength: () => Promise<number> } {
  return {
    sign: async (tx: Transaction, inputIndex: number): Promise<UnlockingScript> => {
      const full = await new P2PKH().unlock(owner.sdk(), 'all', false).sign(tx, inputIndex);
      const sig = full.chunks[0];
      if (!sig || !sig.data || full.chunks.length !== 2) fail('BAD_SIGNATURE', 'unexpected P2PKH unlocking script shape');
      return new UnlockingScript([sig]);
    },
    estimateLength: async (): Promise<number> => 74,
  };
}

export interface SourceUtxo {
  readonly sourceTransaction: Transaction;
  readonly vout: number;
}

const outpointOf = (u: SourceUtxo): Outpoint => ({ txid: u.sourceTransaction.id('hex'), vout: u.vout });

function voucherFieldsOf(u: SourceUtxo): { ownerPubKey: Bytes; fields: Bytes[] } {
  const out = u.sourceTransaction.outputs[u.vout];
  if (!out) fail('BAD_TX', 'source output does not exist');
  const parsed = parseVoucherLockingScript(hexToBytes(out.lockingScript.toHex()));
  if (!parsed) fail('BAD_SCRIPT', 'source output is not a TICK1 voucher');
  return parsed;
}

async function finish(tx: Transaction, feeRate: number): Promise<Transaction> {
  await tx.fee(new SatoshisPerKilobyte(feeRate));
  await tx.sign();
  return tx;
}

/** Splits one P2PKH UTXO into equal P2PKH outputs for the given recipients (plus change to the payer). */
export async function buildSplitTx(p: { payer: TestnetKey; source: SourceUtxo; recipients: readonly TestnetKey[]; satoshisEach: number; feeRate?: number }): Promise<Transaction> {
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: p.source.sourceTransaction, sourceOutputIndex: p.source.vout, unlockingScriptTemplate: new P2PKH().unlock(p.payer.sdk()) });
  for (const r of p.recipients) tx.addOutput({ lockingScript: r.p2pkhLock(), satoshis: p.satoshisEach });
  tx.addOutput({ lockingScript: p.payer.p2pkhLock(), change: true });
  return finish(tx, p.feeRate ?? DEFAULT_FEE_SAT_PER_KB);
}

/**
 * Release for a stuck transaction: spends one of its inputs back to that input's owner. Once this is in
 * a block, the stuck transaction can never be.
 */
export async function buildReleaseTx(p: { owner: TestnetKey; input: SourceUtxo; feeRate?: number }): Promise<Transaction> {
  return buildSplitTx({ payer: p.owner, source: p.input, recipients: [], satoshisEach: 0, ...(p.feeRate === undefined ? {} : { feeRate: p.feeRate }) });
}

/** Genesis: the merchant spends `anchor` (its own P2PKH UTXO) and creates the 1-sat voucher output. */
export async function buildIssueTx(p: {
  merchant: TestnetKey;
  anchor: SourceUtxo;
  recipientPubKey: Bytes;
  cents: number;
  termsDigest: Bytes;
  voucherId?: Bytes;
  feeRate?: number;
}): Promise<{ tx: Transaction; voucher: SignedVoucher; voucherOutpoint: Outpoint }> {
  const terms: VoucherTerms = {
    network: 'test',
    voucherId: p.voucherId ?? newVoucherId(sdkCrypto),
    merchantPubKey: p.merchant.publicKey,
    cents: p.cents,
    currency: 'USD',
    termsDigest: p.termsDigest,
    anchor: outpointOf(p.anchor),
  };
  const voucher = signVoucherTerms(sdkCrypto, p.merchant.privateKeyBytes, terms);
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: p.anchor.sourceTransaction, sourceOutputIndex: p.anchor.vout, unlockingScriptTemplate: new P2PKH().unlock(p.merchant.sdk()) });
  tx.addOutput({ lockingScript: toLockingScript(buildVoucherLockingScript(p.recipientPubKey, encodeVoucherFields(voucher))), satoshis: 1 });
  tx.addOutput({ lockingScript: p.merchant.p2pkhLock(), change: true });
  await finish(tx, p.feeRate ?? DEFAULT_FEE_SAT_PER_KB);
  return { tx, voucher, voucherOutpoint: { txid: tx.id('hex'), vout: 0 } };
}

/**
 * Transfer: `owner` signs the voucher input; `feePayer` funds the fee.
 * `fieldsOverride` and `successorCount` exist only to build negative test cases.
 */
export async function buildTransferTx(p: {
  voucher: SourceUtxo;
  owner: TestnetKey;
  newOwnerPubKey: Bytes;
  feeSource: SourceUtxo;
  feePayer: TestnetKey;
  feeRate?: number;
  fieldsOverride?: Bytes[];
  successorCount?: number;
}): Promise<Transaction> {
  const { fields } = voucherFieldsOf(p.voucher);
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: p.voucher.sourceTransaction, sourceOutputIndex: p.voucher.vout, unlockingScriptTemplate: voucherUnlock(p.owner) });
  tx.addInput({ sourceTransaction: p.feeSource.sourceTransaction, sourceOutputIndex: p.feeSource.vout, unlockingScriptTemplate: new P2PKH().unlock(p.feePayer.sdk()) });
  const successor = toLockingScript(buildVoucherLockingScript(p.newOwnerPubKey, p.fieldsOverride ?? fields));
  for (let i = 0; i < (p.successorCount ?? 1); i++) tx.addOutput({ lockingScript: successor, satoshis: 1 });
  tx.addOutput({ lockingScript: p.feePayer.p2pkhLock(), change: true });
  return finish(tx, p.feeRate ?? DEFAULT_FEE_SAT_PER_KB);
}

/**
 * Redemption: owner signs the voucher input (SIGHASH_ALL commits to the marker),
 * the merchant signs consent for exactly this outpoint and pays the fee.
 */
export async function buildRedeemTx(p: {
  voucher: SourceUtxo;
  owner: TestnetKey;
  redeemer: TestnetKey;
  feeSource: SourceUtxo;
  feeRate?: number;
  consentOutpointOverride?: Outpoint;
}): Promise<Transaction> {
  const { fields } = voucherFieldsOf(p.voucher);
  const voucherId = fields[2]!;
  const consent = signRedemption(sdkCrypto, p.redeemer.privateKeyBytes, voucherId, p.consentOutpointOverride ?? outpointOf(p.voucher));
  const tx = new Transaction();
  tx.addInput({ sourceTransaction: p.voucher.sourceTransaction, sourceOutputIndex: p.voucher.vout, unlockingScriptTemplate: voucherUnlock(p.owner) });
  tx.addInput({ sourceTransaction: p.feeSource.sourceTransaction, sourceOutputIndex: p.feeSource.vout, unlockingScriptTemplate: new P2PKH().unlock(p.redeemer.sdk()) });
  tx.addOutput({ lockingScript: toLockingScript(buildRedemptionMarker(voucherId, consent.redeemerPubKey, consent.signature)), satoshis: 0 });
  tx.addOutput({ lockingScript: p.redeemer.p2pkhLock(), change: true });
  return finish(tx, p.feeRate ?? DEFAULT_FEE_SAT_PER_KB);
}

/** Core view of an SDK transaction; asserts that both implementations agree on the txid. */
export function txView(tx: Transaction): TxView {
  const view = parseTxHex(tx.toHex(), sdkCrypto.sha256);
  if (view.txid !== tx.id('hex')) fail('BAD_TX', 'core and SDK disagree on txid');
  return view;
}

/** Script check with the SDK interpreter (`Spend`), independent of the core sighash code. */
export function sdkScriptVerifier(): ScriptVerifier {
  return (view, inputIndex, spent) => {
    try {
      const tx = Transaction.fromHex(bytesToHex(view.raw));
      const input = tx.inputs[inputIndex];
      const prevout = view.inputs[inputIndex]?.prevout;
      if (!input || !prevout || !input.unlockingScript) return false;
      const spend = new Spend({
        sourceTXID: prevout.txid,
        sourceOutputIndex: prevout.vout,
        sourceSatoshis: Number(spent.satoshis),
        lockingScript: toLockingScript(spent.lockingScript),
        transactionVersion: tx.version,
        otherInputs: tx.inputs.filter((_: unknown, i: number) => i !== inputIndex),
        outputs: tx.outputs,
        unlockingScript: input.unlockingScript,
        inputSequence: input.sequence ?? 0xffffffff,
        inputIndex,
        lockTime: tx.lockTime,
      });
      return spend.validate();
    } catch {
      return false;
    }
  };
}

/**
 * Local script check of THIS transaction's inputs before broadcast, using the
 * SDK interpreter. (`tx.verify('scripts only')` also walks every unproven
 * ancestor, which fails for faucet parents fetched without their own inputs.)
 */
export function verifyScriptsLocally(tx: Transaction): boolean {
  const view = txView(tx);
  const check = sdkScriptVerifier();
  return tx.inputs.every((input: TransactionInput, i: number) => {
    const src = input.sourceTransaction?.outputs[input.sourceOutputIndex];
    if (!src || src.satoshis === undefined) return false;
    return check(view, i, { satoshis: BigInt(src.satoshis), lockingScript: hexToBytes(src.lockingScript.toHex()) });
  });
}
