# Tick Entitlements 0.2.0

Durable voucher ledger with a crash-safe operation journal. **No Tick transaction has been broadcast on any network.**
The chain in `sim/` is a simulation. Mainnet cannot be selected: the code and the database schema both refuse it.

Run: Node 22.13+, `npm install`, `npm test`. Design history: `docs/`. The v0.1.2 reference model (`src/`, `journal/`) and its 29 tests are unchanged.

## How it works
| Part | Role |
|---|---|
| `core/store.mjs` | One SQLite database holds journal and ledger, so an outcome and its ledger effect commit together. Uniqueness is enforced by the schema. |
| `core/worker.mjs` | claim, build, persist exact bytes, record intent, broadcast, reconcile. Leases carry a fencing number; a worker that lost its lease cannot write. |
| `core/proof.mjs`, `core/tx.mjs` | Transaction parser, merkle inclusion, header proof of work. |
| `core/auth.mjs`, `core/service.mjs` | Ed25519-signed, scoped, expiring intents; HMAC-verified payment events; HTTP API. Redemption needs owner and merchant signatures. |
| `sim/chain.mjs` | Simulated chain. Real serialization and merkle trees; no script or signature checks. |

States: `reserved -> prepared -> unknown -> confirmed | conflict`; a never-built transfer or redemption may become `cancelled`.
`unknown` leaves only on verified evidence: our transaction's inclusion proof, or the proof of a different confirmed transaction spending one of the same inputs.
A payment is identified by (provider, account, payment object). It is not keyed by webhook event, because one payment can produce several events. The merchant comes from the account binding, never from the request.

## What the tests show
- `test/processes.test.mjs`: separate OS processes released from a barrier. Except for cold open and the two-server test, each asserts that all processes' work windows overlapped on the host's monotonic clock. Cold open requires overlap in at least one of 10 rounds; the server test does not measure it.
- `test/crash.test.mjs`: real `SIGKILL` at seven points in issue and redeem, inside a reservation, and at random times across three workers; plus a process suspended past its lease. This shows recovery from process death, **not power loss**.
- `test/testnet-vector.test.mjs`: verifies a real third-party BSV testnet transaction's inclusion. Its full raw bytes were not retrieved.
- Tests called "sequential" or "repeated" are not concurrency tests.

## Known weaknesses
1. **No SDK, wallet or live testnet integration.** Issue, transfer and redeem have only run on the simulated chain.
2. **Candidate signatures and scripts are not verified.** A builder could persist an invalid transaction; it would stay `unknown` forever and block that voucher. A proven-dead abandon path is needed.
3. **Service keys are not spending keys.** Ed25519 principals are separate from BRC-100 identities. Who signs a transfer, the owner's wallet or a server builder, is undecided and must be settled before SDK work.
4. **A conflicted issue strands a paid customer.** The payment and voucher id stay bound; there is no reissue or refund path. Refunds and chargebacks are not handled at all.
5. **The header source is trusted.** Work is checked per header, but not chain linkage or most cumulative work. Testnet permits minimum-difficulty blocks, so one header is weak evidence.
6. **Reorg handling only freezes the voucher,** and only when `auditProofs` runs. Nothing schedules it.
7. **SQLite means one host.** It cannot run on Vercel functions, which have no durable shared disk. Several hosts need Postgres or similar.
8. **Leases use the host clock.** A jump can expire them early; fencing keeps that safe but wastes work.
9. No key rotation or recovery, admin authentication, rate limiting, TLS or partial redemption. No independent security review.
