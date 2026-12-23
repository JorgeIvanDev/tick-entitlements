# TICK Entitlements — v0.3

Reusable voucher infrastructure for Tick Enterprises on BSV. A **TICK1 voucher** is a 1-satoshi output that carries merchant-signed terms (value, currency, terms digest) and is locked to its holder's key. Transfers and redemptions are real BSV transactions. A verifier derives each voucher's state from the transaction graph.

> **Testnet only.** There is no mainnet code path. Coins and vouchers in this project have no value. Not a payment product. No merchant pilot until legal, payment, security and recovery review (see `legacy/v0.1/README.md`, "Commercial guardrails", which still apply unchanged).
>
> **Live:** on 2026-12-23 the first Tick voucher was issued, transferred and redeemed on BSV testnet. A second run rescued two stuck transactions. Transactions, limits and one failed step: [docs/EVIDENCE.md](docs/EVIDENCE.md). Demo: https://tick-entitlements.vercel.app. A shop and a customer can also use their own phones: [docs/TWO-PHONES.md](docs/TWO-PHONES.md).

## What changed from v0.1

v0.1 was an in-memory state machine whose "authorization" was string equality on caller-supplied names. The independent audit ([docs/AUDIT-v0.1.md](docs/AUDIT-v0.1.md)) demonstrates 11 weaknesses with executable probes. v0.2 replaces the model:

| Concern | v0.1 | v0.2 |
|---|---|---|
| Merchant authority | `actor === 'cafe'` | ECDSA signature over canonical fields + key registry with rotation and revocation |
| Ownership | `actor === owner` | UTXO locked to the holder's key; spends verified by script (two independent verifiers) |
| Outpoints | free-form strings | real txids; genesis anchored to a merchant UTXO named inside the signed terms |
| Redemption | flag flip | holder-signed spend into an OP_RETURN marker carrying merchant consent for that exact outpoint |
| Conflicts | impossible by construction | every competing spend tracked; fail closed until one confirms; reorg re-derives |
| Payments | per-merchant key, outpoint-coupled | global payment key bound to the receiving merchant account; rebuildable after failed broadcast |
| Retries | ambiguous errors | idempotency journal returns the same signed transaction |
| Network | n/a | hard testnet guard on endpoints, addresses, WIFs and the signed network field |

Protocol specification: [docs/PROTOCOL.md](docs/PROTOCOL.md). Official SDK, BRC-100 and overlay review: [docs/SDK-REVIEW.md](docs/SDK-REVIEW.md). What has been executed versus what is pending: [docs/EVIDENCE.md](docs/EVIDENCE.md).

## Layout

```
src/protocol/   dependency-free core (Node + browsers): fields, signatures, scripts,
                tx parser + sighash, VoucherIndex, IssuanceService, SpendJournal, guard
src/crypto/     node:crypto CryptoPort
src/ledger/     durable SQLite ledger, workers, proofs, signed HTTP API (server only)
sim/            simulated chain for tests; not a network
src/chain/      @bsv/sdk 4.0.1: tx builders, SDK CryptoPort, testnet client, demo flow
src/cli/        keys.ts (offline key generation), lifecycle.ts (testnet run + evidence)
src/phones/     the shop phone and the customer phone: codes, vouchers, approval (docs/TWO-PHONES.md)
src/qr/         QR code generator without dependencies
web/, api/      mobile demo, shop page, wallet page (in-browser keys, offline self-test) + testnet-only relay
test/core/      48 tests with real signed transactions (run anywhere)
test/ledger/    114 ledger tests, including separate-process, SIGKILL, reorganization and stuck-transaction tests
test/phones/    19 tests of the two phones, including attacks, on a stand-in network that checks scripts
test/chain/     SDK interop + client tests, including what the phones build (need the real SDK; run in CI)
legacy/v0.1/    original model, its 19 tests, and the 11 audit probes
```

## Run

```bash
npm install          # needs registry access; commit the resulting package-lock.json
npm test             # strict build with real SDK types, legacy, core and chain suites
npm run build:web    # demo into web/
node scripts/check-guards.mjs
```

Offline (no npm access): `npm run test:offline` builds with the any-typed SDK shim and runs the legacy, core and ledger suites. SDK-dependent code is not exercised there.

### Testnet demonstration

```bash
npm run build && TICK_NETWORK=test npm run testnet:keys   # creates .secrets/testnet-keys.json (mode 600, git-ignored)
# fund the printed merchant address with >= 12,000 testnet sat in one payment (bsvfaucet.com)
TICK_NETWORK=test npm run testnet:lifecycle               # writes evidence/testnet-run-*.json
```

The run splits the faucet coin into fee slots and does the following. Rejections are expected where marked:

- issue voucher A to alice
- transfer A from alice to bob
- **unauthorized transfer by eve** (rejected)
- issue voucher B, then a **double spend** of B (one rejected)
- point-of-sale presentation, including an **old-screenshot replay** (rejected)
- redeem A
- **duplicate redemption** (rejected)
- re-fetch everything from WhatsOnChain into a fresh index that checks scripts with the SDK interpreter

The same flow runs in the browser demo (`web/`), with keys generated and kept in the browser.

## Security notes

- Private keys never leave the machine that generated them, are never printed, and are never committed. CI fails if key-shaped strings or mainnet endpoints appear in shipped code.
- The SDK's default fee model, broadcaster and chain tracker point at mainnet services; v0.2 never uses them (see SDK-REVIEW.md).
- The demo relay accepts only allowlisted testnet paths, and the pages load nothing from any other server. `@bsv/sdk` is the file from the pinned npm package, copied to `web/lib` by the build; the CSP allows scripts and requests only on the site's own origin.
- The durable store and its limits are described in [docs/LEDGER.md](docs/LEDGER.md).
- Not yet built: a BRC-100 wallet adapter and an overlay host. See SDK-REVIEW.md.
