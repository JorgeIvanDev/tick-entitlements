import { C, P, issue, key, randomTxid, transfer, world } from './fixtures.mjs';

export { C, P, key, randomTxid };

/** A voucher that was issued to alice and transferred to bob, as seen by the merchant's index. */
export function admitAndTransfer() {
  const w = world();
  const g = issue(w, { owner: w.alice });
  w.index.admit(g.tx, { sources: [w.funding] });
  const t = transfer(w, { from: g.outpoint, fromTx: g.tx, ownerSigner: w.alice, toPub: w.bob.pub, fields: g.fields });
  w.index.admit(t);
  const s = w.index.lookup(g.voucherIdHex);
  return {
    previousOwner: w.alice,
    currentOwner: w.bob,
    previousOutpoint: g.outpoint,
    currentOutpoint: s.current.outpoint,
    voucherId: g.voucher.voucherId,
  };
}
