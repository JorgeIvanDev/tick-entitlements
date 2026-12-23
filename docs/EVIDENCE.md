# Evidence log

Only things that were actually executed are recorded here. Anything not yet run is listed under **Pending**, together with what blocks it. No blockchain result is claimed without a txid that resolves on test.whatsonchain.com.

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

## Pending (blocked; not claimed)

| Item | Blocker | Unblocked by |
|---|---|---|
| GitHub repo, push, CI run | No repository-creation tool is available to Claude | User creates `JorgeIvanDev/tick-entitlements`. Claude then attaches it and pushes this history; CI runs on push. |
| Real-SDK typecheck and `test/chain` (SDK interop, both directions) | This workspace cannot reach npm | First CI run, or the Vercel Sandbox |
| `package-lock.json` | Needs one networked install | Sandbox or CI, then commit it |
| Isolated Vercel preview | The Vercel connector returned **403 Forbidden** on project creation (`POST /v11/projects` and implicit creation via `POST /v13/deployments`) | User creates/imports a Vercel project named `tick-entitlements` (Git-linked to the repo, which also gives automatic previews) |
| Vercel Sandbox (approved by the user) | API requires a `projectId`; the only existing project is Dexter's and is off-limits | Same Vercel project as above |
| Testnet txids (issue, transfer, redeem; rejected attack attempts) | Needs testnet coins and a network-capable runner | Fund the merchant address below, then run in the sandbox, CI, or the browser preview |
| Screenshots | Needs the preview | Vercel project |

## Testnet roles (public data only)

Keys were generated offline with node:crypto into a git-ignored, mode-600 file. They are not in this repository.

| Role | Testnet address |
|---|---|
| merchant (fund this) | `mvn85JAucnLko1yYPWhNvTCuRF4bgF1oCN` |
| sponsor | `msgUSPPNmuNLyCDpAZQqCT4WyqnuX2vGXx` |
| alice | `myQDN4qz14r5tNWeXCS1o4gdTbcRc2dFPM` |
| bob | `mtSBwwkwF91mDhe2ZHEovmuuhkrtCxnkN6` |
| eve | `muHNDE6xZfjDxqYou1nB1LsMYCHcsWF1i6` |
