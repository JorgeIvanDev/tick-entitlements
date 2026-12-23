# Evidence log

Only things that were actually executed are recorded here. Anything not yet run is listed under **Pending**, together with what blocks it. No blockchain result is claimed without a txid that resolves on test.whatsonchain.com.

## Second live run: stuck transactions and a real reorganization (23 Dec 2026)

[Run 51405081629](https://github.com/JorgeIvanDev/tick-entitlements/actions/runs/51405081629), commit `3dbff11`. **42 of 43 steps passed.** All 11 attacks and repeats were refused. The step that failed was the last re-check of the block proofs, explained below.

| Step | Transaction | Block |
|---|---|---|
| Funding split | [`d3a85d448ba7b66edbc3ee0783dea15bad7d0e2384b5e82fb7e14b6b816a3d30`](https://test.whatsonchain.com/tx/d3a85d448ba7b66edbc3ee0783dea15bad7d0e2384b5e82fb7e14b6b816a3d30) | 1776492 |
| Issue to Alice | [`bccb1b12a6b06b01ac0ad8312b1bb1a2e6193d3a495c0b130ca60625e2ea5552`](https://test.whatsonchain.com/tx/bccb1b12a6b06b01ac0ad8312b1bb1a2e6193d3a495c0b130ca60625e2ea5552) | 1776494, replaced once |
| Release of a second voucher that was stuck | [`7b2223c3ee92b5457c21d9ce4c12855a115606e7fa6aec761266a2b5c904f1e0`](https://test.whatsonchain.com/tx/7b2223c3ee92b5457c21d9ce4c12855a115606e7fa6aec761266a2b5c904f1e0) | 1776494, replaced once |
| Second voucher issued again | [`772dac16a480396934ebcff9cdf59d65481b68aa0a715286abe1f9949d172f32`](https://test.whatsonchain.com/tx/772dac16a480396934ebcff9cdf59d65481b68aa0a715286abe1f9949d172f32) | 1776495 |
| Release of Alice's transfer that was stuck | [`4f85ed9453118bcfda6d0e51b44406034d452d31508204c33109683900efaeef`](https://test.whatsonchain.com/tx/4f85ed9453118bcfda6d0e51b44406034d452d31508204c33109683900efaeef) | 1776495 |
| Transfer to Bob | [`05f11f97346fe0c304bf0fb05660a6801946fe38546461e3ad4135b34e7135ce`](https://test.whatsonchain.com/tx/05f11f97346fe0c304bf0fb05660a6801946fe38546461e3ad4135b34e7135ce) | 1776496 |
| Redeem at the merchant | [`5dd41236a2912851e12303cf9334801632baeddcaa03d71a39d272fe065d539f`](https://test.whatsonchain.com/tx/5dd41236a2912851e12303cf9334801632baeddcaa03d71a39d272fe065d539f) | 1776497 |

Refused by the live network:
- the two transactions made to get stuck, because they paid no fee: `54f27cc1d834882d95e2de27bce6d3b823d5cacf833933adad79181f56315caf` (issue) and `e446940153a77c8f709c8630112f763bc7016d5571550d27b2e378bf9d350fad` (transfer);
- a theft signed with the wrong key: `dddd4a77f0c516b9608530e1eb6b7beafa57e3e480fdf1251f9956765cb62c4d`.

**The failed step.** After the run had verified the issue and the first release in block 1776494, testnet replaced that block: `000000003cf02a0c5e895587fa8e960f89aea1c69f141c3d85cb7f84d84fe6c1` gave way to `000000005d776c317cba3da99b82c6e633830e1e0c23f7bcd1cf87d8f140b697`. Both transactions are in the new block. The ledger noticed and reported two proofs as invalid, as it should, but the script ended there instead of letting the ledger renew them. It now does. `test/chain/ledger-sdk.test.mjs` replays the run with blocks replaced on the way.

- The run's own record, unchanged: [`evidence/ledger-testnet-run-51405081629.json`](evidence/ledger-testnet-run-51405081629.json).
- `npm run verify:evidence` rechecks both recorded runs from the public chain: transaction ids from raw bytes, every input's authorization with two independent verifiers, block proofs, and that the blocks form one chain. [Run 51434954744](https://github.com/JorgeIvanDev/tick-entitlements/actions/runs/51434954744) (23 Dec 2026): every recorded transaction verified, with 4 to 9 confirmations for the second run.

**What this does not show.** The same limits as the first run below: test payments, all keys on one runner, one confirmation per step. The renewal of proofs has been tested on the simulated chain and with a planted wrong block, not yet inside a live run.

## First live run (23 Dec 2026)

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

**What this does not show.** The $25.00 is a test value; the payment was a signed test event and no money moved. All five roles were keys on one runner, not separate people. Each step waited for one confirmation. The ledger was closed and reopened during the run, but not killed; forced kills are tested only on the simulated chain.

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
