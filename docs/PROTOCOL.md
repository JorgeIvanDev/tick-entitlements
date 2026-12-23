# TICK1 voucher protocol (v0.2, testnet only)

A TICK1 voucher is a 1-satoshi BSV output that carries merchant-signed terms and is locked to its current holder's key. The merchant's promise supplies the value; the satoshi is only a carrier.

**Design principle: the chain authorizes, the verifier enforces.** Script decides *who* may spend a voucher (the holder's key). It cannot see the spending transaction's outputs, so it cannot decide *what* the spend means. Verifiers (`VoucherIndex`, a future overlay topic manager) apply the rules below. A spend that breaks them is valid on chain but ends the voucher as **burned**. It never creates a new voucher.

## 1. Keys and roles

| Role | Key use |
|---|---|
| Merchant issuing key | Signs voucher terms at issuance. Must be `active` in the merchant registry. Its P2PKH output is the genesis anchor. |
| Merchant redemption key | Signs consent to redeem one exact voucher state. Any non-revoked key of the same `merchantId` in the registry. |
| Holder (owner) key | Locks the voucher output. Signs transfers and redemptions (SIGHASH_ALL\|FORKID). |
| Fee payer | Any P2PKH input. Paying fees carries no protocol meaning. |

All keys are secp256k1, 33-byte compressed. Signatures: ECDSA over `SHA-256(preimage)`, strict DER (BIP66), low-S. Both implementations (`src/crypto/node.ts`, `src/chain/sdk-crypto.ts`) must agree. CI cross-checks them.

## 2. Voucher fields

Pushed in this order into the locking script:

| # | Field | Size | Encoding |
|---|---|---|---|
| F0 | protocol tag | 5 | ASCII `TICK1` (tag + version) |
| F1 | network | 4 | ASCII `test`. Anything else is refused (`NETWORK_GUARD`). |
| F2 | voucherId | 16 | random bytes chosen by the issuer |
| F3 | merchant issuing key | 33 | compressed public key |
| F4 | value | 8 | unsigned big-endian integer cents, 1 to 1,000,000 |
| F5 | currency | 3 | ASCII `USD` |
| F6 | terms digest | 32 | SHA-256 of the exact UTF-8 bytes of the terms document |
| F7 | anchor | 36 | txid (32 bytes, display order) ‖ u32be(vout) of the merchant UTXO the genesis must spend |
| F8 | merchant signature | 8–72 | strict DER, low-S, over the issuance preimage |

No personal data is ever on chain: only public keys, an amount, a hash of the terms and outpoints.

## 3. Preimages (domain-separated)

`lp(x)` = u16be(len(x)) ‖ x.

| Purpose | Preimage |
|---|---|
| Issuance | `"TICK1/issue\0"` ‖ lp(F0) ‖ … ‖ lp(F7) |
| Redemption consent | `"TICK1/redeem\0"` ‖ lp("test") ‖ lp(voucherId) ‖ lp(spentOutpoint36) ‖ lp(redeemerPubKey) |
| Point-of-sale presentation | `"TICK1/present\0"` ‖ lp("test") ‖ lp(merchantPubKey) ‖ lp(voucherId) ‖ lp(nonce16) ‖ lp(u64be(expiresAt)) ‖ lp(currentOutpoint36) |

These preimages begin with an ASCII domain, so none of them can collide with a transaction sighash digest (SHA-256d of a binary preimage). The network string is inside every preimage, so testnet signatures cannot be replayed under another network label.

## 4. Scripts

**Voucher lock** (PushDrop "lock before" layout, decodable by `@bsv/sdk` `PushDrop.decode`):

```
<holderPubKey> OP_CHECKSIG <F0> <F1> … <F8> OP_2DROP OP_2DROP OP_2DROP OP_2DROP OP_DROP
```

Unlock: one push, `<DER signature ‖ 0x41>`. The parser accepts only this exact canonical encoding, so each voucher state has exactly one script.

**Redemption marker** (0 sat, unspendable):

```
OP_0 OP_RETURN <"TICK1"> <"redeem"> <voucherId:16> <redeemerPubKey:33> <redemptionSig:DER>
```

**Anchor and fees:** standard P2PKH.

## 5. Transactions

| Kind | Inputs | Outputs |
|---|---|---|
| Issue (genesis) | merchant P2PKH UTXO = **anchor** (merchant signs) | `[0]` voucher lock → recipient, 1 sat; change |
| Transfer | `[0]` voucher (holder signs); fee input(s) | exactly one voucher lock with **byte-identical F0–F8** → new holder, 1 sat; change |
| Redeem | `[0]` voucher (holder signs, committing to the marker); merchant fee input | redemption marker; change |

## 6. Validation rules (normative)

**Genesis.** An output whose script parses as a voucher lock with 9 fields, and which is not a successor candidate of a voucher spent in the same transaction, is admitted only if:

1. the fields decode strictly (tag, `test`, sizes, `USD`, 1 ≤ cents ≤ cap, strict-DER signature);
2. it carries exactly 1 satoshi;
3. it is the only output in the transaction with that voucherId;
4. the merchant signature verifies over the issuance preimage;
5. the registry honours the merchant key at the genesis height (`active`, or `retired` with genesis confirmed below `retiredAtHeight`);
6. the transaction spends the anchor outpoint;
7. the anchor's source output is P2PKH to `hash160(F3)` (source transaction must be supplied);
8. if unconfirmed, the anchor input's script verifies.

Rules 4, 6 and 7 together make genesis **unique on chain**. The signature fixes the anchor, and only the merchant can spend the anchor, once. Copying a real voucher's fields into another transaction fails rule 6 (`ANCHOR_NOT_SPENT`).

**Spends of a tracked voucher state.** For unconfirmed transactions the holder's input script must verify first. Otherwise the whole transaction is refused (`SCRIPT_INVALID`), so a forged spend cannot even create a conflict. Then:

| Successor outputs (same voucherId) | Marker for this voucherId | Result |
|---|---|---|
| 1, fields byte-identical, 1 sat | none | **transfer** |
| 1, any field changed | — | burn `ALTERED_SUCCESSOR` |
| 1, wrong satoshis | — | burn `WRONG_SATOSHIS` |
| ≥ 2 | — | burn `MULTIPLE_SUCCESSORS` (none is a voucher) |
| ≥ 1 | ≥ 1 | burn `AMBIGUOUS_REDEMPTION` |
| 0 | exactly 1, authorized key, signature valid for **this outpoint** | **redeem** (terminal) |
| 0 | unauthorized key / bad signature | burn `REDEMPTION_NOT_AUTHORIZED` / `REDEMPTION_SIGNATURE_INVALID` |
| 0 | 0 or ≥ 2 | burn |

Burned and redeemed vouchers are terminal. Their merchant liability is zero.

## 7. Conflicts, confirmations, reorgs

The index records **every** valid spender of each voucher outpoint. State is derived from genesis by following the spender at each step:

- one spender → follow it;
- several spenders, exactly one confirmed → follow the confirmed one;
- otherwise → **conflicted**: no current holder, counted as outstanding liability, and nothing may be redeemed against it (fail closed).

`markConfirmed` may only follow a verified merkle proof (the index trusts its SPV caller for this). `disconnectBlock` reverts confirmations, which re-derives state (tested: conflicted → active → conflicted). `evict` removes a transaction the network rejected.

## 8. Point-of-sale presentation

A QR code or screenshot is never authority. The merchant issues a fresh challenge (16-byte nonce, 120 s expiry, single use). The holder's wallet signs it together with the current outpoint, using the key that locks that outpoint. The merchant verifies the signature against the holder key and outpoint from **its own index**, never from the customer. An old screenshot fails three ways: wrong nonce, spent outpoint, and a previous holder's key.

## 9. Network separation (hard guard)

- There is one network type, `'test'`. No code path exists for any other network.
- Every outbound URL must be canonical https on an allowlist of the official testnet endpoints. Dot-segment, encoding, port and credential tricks are refused.
- Mainnet addresses (version 0x00) and WIFs (0x80) are refused on decode.
- The SDK's default fee model (`LivePolicy`) and default broadcaster/chain tracker point at mainnet services and are never used.
- In the demo, the page CSP limits the browser to its own origin, and the relay re-applies the allowlist server-side.
- CI greps shipped code for mainnet endpoints and key material.

## 10. Keys: rotation, compromise, loss

- **Rotation:** register the new key `active`, mark the old one `retired` with a height. Vouchers whose genesis confirmed before that height stay valid; later ones do not.
- **Compromise:** mark `revoked`; nothing it signed is honoured. This deliberately fails existing holders. A production policy needs an off-chain reissue process (legal review required).
- **Holder key loss:** the voucher is unrecoverable. There is deliberately no issuer clawback, because a merchant-spendable path would let the merchant cancel an innocent holder's rights. Recovery would need a different lock (for example holder-or-merchant after a timelock) and contractual review. This is not in v0.2.
- **Arbitrary burns:** a holder can always destroy their own voucher by spending it any other way. The verifier records the burn; the merchant liability ends.

## 11. Carrier satoshi and fees

Each voucher output holds exactly 1 sat. Fees are paid by separate inputs at an explicit 100 sat/kB (the testnet broadcaster accepted 1 sat/kB in Nov 2026 per the official docs). Whether 1-sat outputs relay and mine on testnet is an **empirical claim recorded only from real broadcasts** (see EVIDENCE.md). It is not assumed.

## 12. Overlay mapping (not deployed)

`VoucherIndex.admit` plays the role of a topic manager: it admits genesis and successor outputs and retains spent history. `lookup` plays the role of a lookup service. A production overlay would receive BEEF via `TopicBroadcaster` (SHIP), verify ancestry with SPV before `admit`, and answer `LookupResolver` queries (SLAP). Per the official guide no public testnet overlay runs every topic, so this requires an `@bsv/overlay-express` host. An overlay answer is never treated as chain consensus.

## 13. Requirement matrix (README step 7)

| Case | Covered by | Status |
|---|---|---|
| Issue → transfer → redeem | `lineage` lifecycle; `sdk-interop` SDK lifecycle; testnet `DemoRun` | core ✔; SDK ✔; testnet ✔ through the durable ledger (`docs/EVIDENCE.md`) |
| Invalid merchant signature | "tampered fields…", "unregistered key…" | ✔ |
| Incorrect owner signature | "unauthorized transfer…", "previous owner…" | ✔ |
| Altered value | "altered value on transfer…" | ✔ |
| Wrong network | voucher "wrong network…", guard tests | ✔ |
| Multiple successors | "multiple successors…" | ✔ |
| Repeated payment | "issuance (fixes W3/W4/W7)" | ✔ |
| Concurrent redemption | "duplicate redemption…" (conflict until confirmed) | ✔ in-process; across processes in `src/ledger/` |
| Old screenshot | "presentation: old screenshot…" | ✔ |
| Conflict / reorg | "conflicting transactions…" | ✔ |
| Restart / retry | `SpendJournal`, `IssuanceService` anchors | ✔ in memory; durable in `src/ledger/` |
| Wallet loss | documented limitation (§10) | by design |
| Overlay outage | index runs in-process; fail-closed `MISSING_EVIDENCE` | partial |
