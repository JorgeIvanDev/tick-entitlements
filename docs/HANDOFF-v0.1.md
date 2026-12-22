# Tick Entitlements — 0.1.0 reference model

Research baseline: December 17, 2026, user-supplied Day 1 voucher thread. The original X posts were inaccessible during the brief; no later installment verified.

**Simulation only. No real payments, BSV transactions, keys, SDK integration, overlay, persistent database, web UI, or cryptographic authentication.** Outpoints and principals are simulated strings. Do not expose this class as an API. It is a synchronous, single-process state machine, not a concurrency-safe ledger across processes. State vanishes on restart. No expiry or consumer fees. Redemption is full only, with no forfeiture of unused paid value permitted in a future commercial UI; implement partial redemption before selling general-purpose gift cards.

## Run
Node 22+, TypeScript 5.8.3. `npm install` then `npm test`. In the authoring environment the globally installed compiler was used; no dependencies downloaded. See test-results.txt for actual output. The package is private and has no publish workflow.

## Claude handoff — next milestone: real testnet lifecycle
1. Create a private dedicated repository `tick-entitlements` and import this source. Add CI with a locked npm dependency tree. Keep Dexter and Cnidaria production untouched.
2. Read official SDK https://bsvblockchain.com/docs/sdk/typescript/ ; wallet https://brc100.org/ ; overlays https://bsvblockchain.com/docs/guides/overlays/ . Pin compatible versions and document the wallet implementation, testnet support, and actual API signatures. No invented SDK calls.
3. Design versioned canonical merchant-signed immutable voucher metadata (random voucher ID, merchant key ID, integer cents, USD, terms digest); document exact script encoding, signature preimages, replay domain/network separation and key rotation. Do not put PII or raw payment identifiers on-chain. Choose a locking script and explain whether it enforces or merely authorizes transitions; invalid protocol spends must not be treated as valid successor vouchers. Document arbitrary burns and recovery limitations. Validate one-satoshi policy with actual testnet broadcaster/miner. Do not claim it works before acceptance.
4. Implement BRC-100 wallet adapter (testnet only), transaction building, and evidence capture. Merchant authorization and current owner control must be cryptographic, not arbitrary actor IDs. Provide separate test wallets, fee funding and verified transaction proof. No real funds, keys in git, or mainnet network fallback. Add a hard network guard.
5. Add overlay topic admission and lookup: verify BEEF/transaction ancestry, exact outpoint, script, issuer signature, single successor, unchanged terms/value, terminal redemption, and conflicts. Do not treat an overlay response as chain consensus; fail closed on missing/conflicting evidence. Record unconfirmed/confirmed/conflicted separately. Test chain reorg and overlay rebuild.
6. Add durable transactional payment-idempotency and spend reservations; a transactional database and outbox/reconciliation worker prevent issuance duplicates and split-brain. Transfer and redemption must have authenticated, scoped and expiring intent, ownership proof, and idempotency keys. Do not trust UI or QR as authority. Prevent same payment reused across merchants via authoritative payment account+event binding.
7. Produce tests and evidence: one actual testnet issue -> transfer -> redeem with txids and network links; invalid merchant signature, incorrect owner signature, altered value, wrong network, multiple successors, repeated payment, concurrent redemption from two processes, old screenshot, conflict/reorg, restart/retry, wallet loss and overlay outage. If faucet or BRC-100 wallet cannot operate, report blocker and retain simulated tests separately. No real merchant pilot until legal, payment, security and recovery review.

## Commercial guardrails
- No expiration or post-purchase consumer fees for the pilot. Merchant SaaS fees are separate from the voucher value. Illinois 815 ILCS 505/2SS and federal 12 CFR 1005.20 apply depending on product type; obtain counsel on gift cards, promotions, money transmission, unclaimed property, refunds, accounting, and consumer disclosures before sale. Avoid multi-merchant stored value and secondary trading initially.
- Merchant-settled fiat payments only after processor approval; payment webhooks signed and verified server-side, reconcile disputes, no unilateral cancellation of an innocent holder's rights without reviewed contractual/legal mechanism. No customer funds held by Tick.
- Pilot with adult opt-in, free merchant-funded rewards, no pay-to-enter chance mechanics, no live phone-toss safety risk, no children targeted. Merchant dashboard tracks coupon redemption and repeat visits. Keep a testnet-only proof distinct from actual discount commitments.
- No expiry or fees in reference model, no claim that a single satoshi secures a dollar entitlement. Merchant promise supplies value; wallet/overlay design must be reviewed.

## Opportunity register (initial, provisional judgement)
- D1-A shared entitlement primitive (build priority): reusable state machine and proof adapter; first testnet trace is next milestone.
- D1-B merchant-funded promotional vouchers (commercial entry): low friction, no paid stored value; validate with 5 merchant interviews.
- D1-C paid single-merchant vouchers: proven category, high competition, payment/consumer-law and partial redemption gates.
- D1-D Cnidaria sponsor integration: separate feature flag/review branch, no production changes, safe non-toss demo first.
- D1-E Dexter verified entitlement inspection: read-only first; no secondary trading until legal, issuer transfer terms and settlement model reviewed.
- D1-F event admission or farm pickup passes: later, reuse issuance and redemption; avoid regulated/financial claims.
