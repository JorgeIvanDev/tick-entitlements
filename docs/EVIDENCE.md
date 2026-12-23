# Evidence log

Only things that were actually executed are recorded here. Anything not yet run is listed under **Pending**, together with what blocks it. No blockchain result is claimed without a txid that resolves on test.whatsonchain.com.

## Live on BSV testnet (23 Dec 2026)

[Run 51257391800](https://github.com/JorgeIvanDev/tick-entitlements/actions/runs/51257391800), commit `c94e77d`. One voucher went through the signed HTTP API and the durable ledger. All 23 steps passed: 15 that had to succeed and 8 attacks or repeats that had to be refused.

| Step | Transaction | Block | Mined (UTC) |
|---|---|---|---|
| Funding split | [`78ed7b7c0e5b334c6021da4adf349059af5a2f5d0a56fb5e5d640a87d31057bb`](https://test.whatsonchain.com/tx/78ed7b7c0e5b334c6021da4adf349059af5a2f5d0a56fb5e5d640a87d31057bb) | 1776442 | 05:52:54 |
| Issue to Alice | [`1842d8bdcb4ee0fd552c77d876257a2570496d3bd6157adb01c7fecd8f005220`](https://test.whatsonchain.com/tx/1842d8bdcb4ee0fd552c77d876257a2570496d3bd6157adb01c7fecd8f005220) | 1776442 | 05:52:54 |
| Transfer to Bob | [`d82b95965444801e28c7da4bfd6be97a755b0ec980e0aee93e8dcaa786700907`](https://test.whatsonchain.com/tx/d82b95965444801e28c7da4bfd6be97a755b0ec980e0aee93e8dcaa786700907) | 1776443 | 06:12:55 |
| Redeem at the merchant | [`dab4b5bf17eaed2735c945985ac4ac21533852b7f601b4ee74f7985e71fac754`](https://test.whatsonchain.com/tx/dab4b5bf17eaed2735c945985ac4ac21533852b7f601b4ee74f7985e71fac754) | 1776444 | 06:32:56 |

Refused by the live network: a theft signed with the wrong key, `506d5e99aca753f768aad5c72b760589faa998127141a9abe64ede20472bbe9f` ("Transaction unlocking scripts are invalid", then `REJECTED`).

- The run's own record: [`evidence/ledger-testnet-run-51257391800.json`](evidence/ledger-testnet-run-51257391800.json).
- Raw transactions, block headers and merkle proofs, collected separately afterwards: [`evidence/live-lifecycle-2026-12-23.json`](evidence/live-lifecycle-2026-12-23.json). `test/ledger/live-lifecycle.test.mjs` re-verifies them on every CI run, without network access.

**What this does not show.** The $25.00 is a test value; the payment was a signed test event and no money moved. All five roles were keys on one runner, not separate people. Each step waited for one confirmation. The ledger was closed and reopened during the run, but not killed; forced kills are tested only on the simulated chain. It is one run.

## Commits

| Commit | Content |
|---|---|
| `a02cdf0` | v0.1 imported verbatim (zip SHA-256 `d1ac9539…f19f`) |
| `a282c46` | v0.2 protocol core + v0.1 audit probes |
| `ac92d91` | @bsv/sdk chain layer, testnet demo flow, demo UI, relay |
| `618499a` | CI workflows, source guards, offline key generation |

## Verified (18 Dec 2026, offline workspace: Node 22.23.5, TypeScript 6.0.3)

Full log: [`evidence/offline-test-run-2026-12-18.txt`](evidence/offline-test-run-2026-12-18.txt) (code commit `618499a`).

| Suite | Result |
|---|---|
| v0.1 original tests | 19/19 pass (reproduced) |
| v0.1 audit probes | 11/11 pass, so all 11 weaknesses are confirmed present in v0.1 |
| v0.2 core (`test/core`) | **46/46 pass**. The tests build and sign real BSV transactions (BIP143/FORKID sighash, secp256k1 via node:crypto) and run them through the lineage index: issuance, transfer, redemption, unauthorized transfer, counterfeit copy, forged merchant, tampered fields, altered value, multiple successors, double spend, duplicate and stale redemption, reorg, presentation replay, cross-merchant payment reuse, retries. |
| Known-answer vectors | secp256k1 private key 1 → `0279be66…1798`; hash160 `751e76e8…3bd6`; Base58Check `1BgGZ9tc…SAMH`, `KwDiBf89…noWn`, testnet `mrCDrCyb…BC8r`; Bitcoin genesis coinbase parses to txid `4a5e1e4b…a33b` and re-serializes byte-identically |
| Mutation check | 10 deliberate breakages of security checks (owner signature, successor equality, anchor spent, anchor ownership, merchant signature, conflict detection, low-S, presentation expiry, payment-merchant binding, registry honours) were each caught by at least one failing test |
| Source guard | no mainnet endpoints or key material in shipped code |

## Pending (not claimed)

| Item | State |
|---|---|
| "Run full demonstration" on the live demo page | Not run live yet. The page loads, reads testnet and passes its self-test at https://tick-entitlements.vercel.app. The button needs its own testnet coins. |
| BRC-100 wallet, overlay host | Not built |
| Merchant pilot, real payments | Not started. See the guardrails in `legacy/v0.1/README.md`. |

Done since this log began: the GitHub repository and CI, the `package-lock.json`, the real-SDK tests, the Vercel project, and the testnet transactions above.

## Testnet roles of the older in-memory demonstration (public data only)

Keys were generated offline with node:crypto into a git-ignored, mode-600 file. They are not in this repository.

| Role | Testnet address |
|---|---|
| merchant (fund this) | `mvn85JAucnLko1yYPWhNvTCuRF4bgF1oCN` |
| sponsor | `msgUSPPNmuNLyCDpAZQqCT4WyqnuX2vGXx` |
| alice | `myQDN4qz14r5tNWeXCS1o4gdTbcRc2dFPM` |
| bob | `mtSBwwkwF91mDhe2ZHEovmuuhkrtCxnkN6` |
| eve | `muHNDE6xZfjDxqYou1nB1LsMYCHcsWF1i6` |
