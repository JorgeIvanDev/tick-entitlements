// Test fixtures that build REAL signed BSV transactions with the dependency-free
// core signer (BIP143/FORKID sighash + secp256k1 via node:crypto). In CI the
// same shapes are built with @bsv/sdk and cross-verified (test/chain).
import { nodeCrypto as C } from '../../dist/crypto/node.js';
import * as P from '../../dist/protocol/index.js';

export { C, P };

export function key() {
  for (;;) {
    const priv = C.randomBytes(32);
    try {
      const pub = C.publicKeyFromPrivate(priv);
      return { priv, pub, pkh: C.hash160(pub) };
    } catch {
      /* out of range: retry */
    }
  }
}

export const randomTxid = () => P.bytesToHex(C.randomBytes(32));
const SEQ = 0xffffffff;

/**
 * inputs: [{ prevout, spent: {satoshis, lockingScript}, signer: {priv,pub}, kind: 'voucher'|'p2pkh'|'raw', unlockingScript? }]
 * outputs: [{ satoshis: bigint, lockingScript: Uint8Array }]
 */
export function buildSigned({ inputs, outputs, version = 1, lockTime = 0 }) {
  const unsigned = { version, lockTime, outputs, inputs: inputs.map((i) => ({ prevout: i.prevout, unlockingScript: new Uint8Array(0), sequence: SEQ })) };
  const signedInputs = inputs.map((i, idx) => {
    if (i.kind === 'raw') return { prevout: i.prevout, unlockingScript: i.unlockingScript, sequence: SEQ };
    const sig = P.signInput(C, i.signer.priv, unsigned, idx, i.spent);
    const unlockingScript = i.kind === 'voucher' ? P.encodePush(sig) : P.concatBytes(P.encodePush(sig), P.encodePush(i.signer.pub));
    return { prevout: i.prevout, unlockingScript, sequence: SEQ };
  });
  return P.finalizeTx({ version, lockTime, outputs, inputs: signedInputs }, C.sha256);
}

/** A synthetic funding transaction paying `n` P2PKH outputs to `to`. Supplied to the index as a source. */
export function fundingTx(to, n = 16, satoshis = 10_000n) {
  return P.finalizeTx(
    {
      version: 1,
      lockTime: 0,
      inputs: [{ prevout: { txid: randomTxid(), vout: 0 }, unlockingScript: Uint8Array.of(0x51, 0x51), sequence: SEQ }],
      outputs: Array.from({ length: n }, () => ({ satoshis, lockingScript: P.buildP2PKH(to.pkh) })),
    },
    C.sha256,
  );
}

export function world({ merchantStatus = 'active', retiredAtHeight } = {}) {
  const merchant = key();
  const merchant2 = key(); // second key of the same merchant (rotation / redemption terminal)
  const outsider = key(); // a valid key that is NOT in the registry
  const alice = key();
  const bob = key();
  const eve = key();
  const sponsor = key();
  const records = [
    { merchantId: 'cafe-tick', displayName: 'Cafe Tick', publicKey: merchant.pub, status: merchantStatus, ...(retiredAtHeight ? { retiredAtHeight } : {}) },
    { merchantId: 'cafe-tick', displayName: 'Cafe Tick terminal 2', publicKey: merchant2.pub, status: 'active' },
  ];
  const registry = new P.MerchantRegistry(records, C);
  const index = new P.VoucherIndex({ crypto: C, registry, verifyScript: P.templateScriptVerifier(C) });
  const funding = fundingTx(merchant);
  const outsiderFunding = fundingTx(outsider);
  const eveFunding = fundingTx(eve);
  const sponsorFunding = fundingTx(sponsor);
  // Funding outputs 0..7 are for anchors, 8..15 for merchant fee inputs; sponsor outputs cycle.
  return { merchant, merchant2, outsider, alice, bob, eve, sponsor, registry, index, funding, outsiderFunding, eveFunding, sponsorFunding, cursors: { sponsor: 0, fee: 0 } };
}

const TERMS = 'Cafe Tick $25 voucher. Redeemable for food and drink at Cafe Tick. No expiry, no fees. Testnet demonstration only.';

/** Merchant issues a voucher to `owner`, spending funding output `anchorVout` as the anchor. */
export function issue(w, { owner, cents = 2500, anchorVout = 0, signer = w.merchant, funding = w.funding, fieldsHook, termsText = TERMS } = {}) {
  const anchor = { txid: funding.txid, vout: anchorVout };
  const terms = { network: 'test', voucherId: C.randomBytes(16), merchantPubKey: signer.pub, cents, currency: 'USD', termsDigest: P.termsDigestOf(C, termsText), anchor };
  const voucher = P.signVoucherTerms(C, signer.priv, terms);
  let fields = P.encodeVoucherFields(voucher);
  if (fieldsHook) fields = fieldsHook(fields);
  const tx = buildSigned({
    inputs: [{ prevout: anchor, spent: funding.outputs[anchorVout], signer, kind: 'p2pkh' }],
    outputs: [
      { satoshis: 1n, lockingScript: P.buildVoucherLockingScript(owner.pub, fields) },
      { satoshis: 9_000n, lockingScript: P.buildP2PKH(signer.pkh) },
    ],
  });
  return { tx, voucher, fields, voucherIdHex: P.bytesToHex(voucher.voucherId), outpoint: { txid: tx.txid, vout: 0 }, anchor };
}

/** Owner spends the voucher at `from` into a successor locked to `toPub`; a sponsor pays the fee. */
export function transfer(w, { from, fromTx, ownerSigner, toPub, fields, satoshis = 1n, extraOutputs = [], successorCount = 1 }) {
  const sponsorVout = w.cursors.sponsor++ % w.sponsorFunding.outputs.length;
  const outs = [];
  for (let i = 0; i < successorCount; i++) outs.push({ satoshis, lockingScript: P.buildVoucherLockingScript(toPub, fields) });
  outs.push(...extraOutputs, { satoshis: 9_000n, lockingScript: P.buildP2PKH(w.sponsor.pkh) });
  return buildSigned({
    inputs: [
      { prevout: from, spent: fromTx.outputs[from.vout], signer: ownerSigner, kind: 'voucher' },
      { prevout: { txid: w.sponsorFunding.txid, vout: sponsorVout }, spent: w.sponsorFunding.outputs[sponsorVout], signer: w.sponsor, kind: 'p2pkh' },
    ],
    outputs: outs,
  });
}

/** Owner + merchant build a redemption: owner signs the voucher input, merchant pays the fee and signs the marker. */
export function redeem(w, { from, fromTx, ownerSigner, voucherId, redeemer = w.merchant, markerOutpoint = from, extraOutputs = [] }) {
  const { redeemerPubKey, signature } = P.signRedemption(C, redeemer.priv, voucherId, markerOutpoint);
  const feeVout = 8 + (w.cursors.fee++ % 8);
  return buildSigned({
    inputs: [
      { prevout: from, spent: fromTx.outputs[from.vout], signer: ownerSigner, kind: 'voucher' },
      { prevout: { txid: w.funding.txid, vout: feeVout }, spent: w.funding.outputs[feeVout], signer: w.merchant, kind: 'p2pkh' },
    ],
    outputs: [
      { satoshis: 0n, lockingScript: P.buildRedemptionMarker(voucherId, redeemerPubKey, signature) },
      ...extraOutputs,
      { satoshis: 9_000n, lockingScript: P.buildP2PKH(w.merchant.pkh) },
    ],
  });
}

export const confirmed = (height, blockHash = P.bytesToHex(C.randomBytes(32))) => ({ state: 'confirmed', height, blockHash });
