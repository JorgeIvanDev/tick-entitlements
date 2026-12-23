# Durable ledger

`src/ledger/` stores TICK1 vouchers durably and drives their transactions safely. It joins the two earlier branches: TICK1 (`claude/tick1-v0.2`) and the durable store (`thermopylae/durable-ledger`).

**It has run on live BSV testnet once.** On 2026-12-23 one test voucher was issued, transferred and redeemed through this ledger, in blocks 1776442 to 1776444. Transactions and limits: [EVIDENCE.md](EVIDENCE.md). Everything else here is tested against `sim/`, a simulated chain.

## Flow
1. **Pay.** The payment provider's signed event records a payment.
2. **Reserve.** A signed intent reserves the operation: issue (merchant), transfer (owner) or redeem (owner and merchant).
3. **Sign.** The owner or merchant builds and signs the TICK1 transaction. **The server holds no private keys.**
4. **Submit.** The server checks every input signature, value conservation and the TICK1 effect, then saves the exact bytes.
5. **Settle.** A worker records intent, broadcasts those bytes, and settles only on a verified proof.
6. **Watch.** `runWorker` does step 5 continuously and re-checks recent blocks on a timer. If a block is reorganized away, its voucher is frozen until the same transaction is proven in a new block.

States: `reserved -> prepared -> unknown -> confirmed | conflict`, or `reserved -> cancelled` for a transfer or redemption.

## Which version of each overlap was kept
| Concern | Kept | Why |
|---|---|---|
| Transaction parsing, scripts, voucher rules | TICK1 | One rule set for every verifier; the ledger adds duplicate-input and 64-byte checks |
| Identity | Voucher keys | A holder is whoever can spend the voucher. The separate Ed25519 accounts are gone. |
| Payment identity | Ledger: (provider, account, payment object) | TICK1's in-memory service keys by event id, and one payment can produce several events |
| Retries and reservations | Ledger | Durable and safe across processes. `IssuanceService` and `SpendJournal` remain for the browser demo and tests; do not use them on a server. |
| Merkle and header checks | Ledger | TICK1 had none |

## What the tests show
- `test/ledger/processes.test.mjs`: separate OS processes released from a barrier. Six tests assert that all processes overlapped. Cold open needs overlap in at least one of 10 rounds. The two-server test does not measure it.
- `test/ledger/crash.test.mjs`: real `SIGKILL` at five worker points, inside the reservation and submission transactions, and at random across three workers; plus a process suspended past its lease. This shows recovery from process death, **not power loss**.
- `test/ledger/standing-worker.test.mjs`: `runWorker` settles, freezes after a reorganization and recovers without being called; an explorer outage freezes nothing.
- `test/chain/ledger-sdk.test.mjs`: transactions built and signed by the official SDK pass through the ledger on the simulated chain. The complete lifecycle runner (`src/chain/ledger-run.ts`), with a restart and eight attacks or repeats that must be refused, passes there too.
- `test/ledger/live-lifecycle.test.mjs`: the real testnet transactions, replayed offline from their raw bytes, headers and merkle proofs.
- `src/cli/probe.ts` (workflow mode `probe`) checks the testnet connector against the **live** services. It needs no coins; it sends one made-up transaction that no node can accept. On 2026-12-23 UTC it verified a real third-party transaction's proof and reported a spent input as a verified conflict ([run 51255475625](https://github.com/JorgeIvanDev/tick-entitlements/actions/runs/51255475625)). That run then failed its later demo check because of the explorer's rate limit, since handled with retries.
- `src/cli/ledger-replay.ts` (also in `probe`) replays the recorded testnet voucher through a fresh ledger driven by `runWorker`, against live blocks. It then plants a wrong block in its throwaway database and requires the worker to notice and recover.

## Known weaknesses
1. **One live run is not much evidence.** It used one voucher, one machine holding every key, and one confirmation per step. To repeat it: Actions > "Testnet lifecycle (manual)" > `ledger`. See [TESTNET-RUNBOOK.md](TESTNET-RUNBOOK.md).
2. **A valid transaction that never confirms** (fee too low, dropped) stays `unknown` and holds its voucher. Whoever paid the fee can end it by spending the fee coin elsewhere: once that is mined, the ledger records the conflict and releases the voucher. Nothing does this automatically.
3. **Conflict detection trusts the explorer to answer.** The connector asks WhatsOnChain who spent each input and the ledger verifies the reply's block proof. An explorer that withholds the answer leaves the operation `unknown`.
4. **The header source is trusted.** Work is checked per header, but not chain linkage or most cumulative work. Testnet allows minimum-difficulty blocks, so one header is weak evidence.
5. **A reorganization can still need a person.** If another transaction took the original's place, the voucher stays frozen. Conflicts are not re-checked, so a reissue after a proven conflict assumes that conflict is never reorganized away. Blocks more than 144 confirmations deep are not re-checked.
6. **Nothing hosts the ledger yet.** The HTTP service and `runWorker` have no server process around them. SQLite means one always-on host with a disk; it cannot run on Vercel functions. Several hosts need Postgres or similar.
7. **Refunds, chargebacks, partial redemption and lost holder keys are not handled.** A lost key means a lost voucher.
8. No BRC-100 wallet adapter, admin authentication, rate limiting or TLS. `/v1/submit` verifies signatures for anyone who asks, so it needs rate limiting. No independent security review.
