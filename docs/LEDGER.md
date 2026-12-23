# Durable ledger

`src/ledger/` stores TICK1 vouchers durably and drives their transactions safely. It joins the two earlier branches: TICK1 (`claude/tick1-v0.2`) and the durable store (`thermopylae/durable-ledger`).

**It has run on live BSV testnet twice**, on 2026-12-23. The first run issued, transferred and redeemed one test voucher. The second also got two stuck transactions out of the way, and met a real block replacement. Transactions, one failed step and limits: [EVIDENCE.md](EVIDENCE.md). Everything else here is tested against `sim/`, a simulated chain.

## Flow
1. **Pay.** The payment provider's signed event records a payment.
2. **Reserve.** A signed intent reserves the operation: issue (merchant), transfer (owner) or redeem (owner and merchant).
3. **Sign.** The owner or merchant builds and signs the TICK1 transaction. **The server holds no private keys.**
4. **Submit.** The server checks every input signature, the fee, the TICK1 effect, and that every ordinary coin being spent is already in a block. Then it saves the exact bytes.
5. **Settle.** A worker records intent, broadcasts those bytes, and settles only on a verified proof.
6. **Watch.** `runWorker` does step 5 continuously and re-checks recent blocks on a timer. If a block is reorganized away, its voucher is frozen until the same transaction is proven in a new block. If nodes have dropped the transaction, the worker sends the same bytes again. It asks for the very transaction that settled the operation, so another one spending the same coins is never taken for it.
7. **Release, if it gets stuck.** See below.

States: `reserved -> prepared -> unknown -> confirmed | conflict`, or `reserved -> cancelled` for a transfer or redemption.

## Releasing a stuck transaction
A signed transaction cannot be cancelled: anyone who has a copy could still get it mined. So the ledger never frees a voucher because time has passed or a broadcaster said no. `Store.stuck()` lists what is waiting, for how long, and the broadcaster's last answer.

1. The owner of one of the transaction's ordinary inputs signs a **release** that spends that input elsewhere, usually back to themselves. For an issue this is the merchant's anchor; for a transfer or redemption it is the fee coin.
2. `POST /v1/release` checks it. It may not touch any voucher, and its own coins must be in a block. Saving it frees nothing.
3. The worker now sends the release instead of the stuck transaction. Only one of the two can ever be mined.
4. A verified block proof decides. If the release won, the operation ends as `conflict` and the voucher is usable again; for an issue, the payment can be used for a new voucher. If the original won after all, it is `confirmed` as usual.

If the block that proved a release is later undone, the voucher freezes, and the payment cannot be reissued, until the release is proven again.

The best release is one that is never needed. So at submission the ledger refuses whatever nodes would not mine, even if every signature is valid:
- a coin that is not in a block yet, or does not exist, or is a block reward with fewer than 100 confirmations;
- a fee below `minFeePerKb` (default 50 satoshis per 1,000 bytes; testnet asks for 1);
- a transaction that is not final, is not version 1, or has an unlocking script that is not in its shortest form. No signature covers unlocking scripts, so anyone could re-encode them;
- outputs other than vouchers, ordinary addresses and data, and inputs other than the reserved voucher and ordinary coins.

A transfer or redemption also needs a fee input separate from the voucher. Otherwise nothing but the voucher itself could release it.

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
- `test/ledger/release.test.mjs`: stuck issues, transfers and redemptions are released; a release cannot touch a voucher or be made by a stranger; `SIGKILL` at five points; three workers race three processes that submit releases, and the ledger agrees with the chain every time; reorganized releases.
- `test/ledger/coins.test.mjs` and `mineable.test.mjs`: each of the refusals listed above, before anything is saved, with its exact limit where it has one; an unreachable explorer decides nothing.
- `test/chain/ledger-sdk.test.mjs`: transactions built and signed by the official SDK pass through the ledger on the simulated chain. The complete lifecycle runner (`src/chain/ledger-run.ts`), with a restart, two stuck transactions and eleven requests that must be refused, passes there too.
- `test/ledger/live-lifecycle.test.mjs`: the real testnet transactions, replayed offline from their raw bytes, headers and merkle proofs.
- `src/cli/probe.ts` (workflow mode `probe`) checks the testnet connector against the **live** services. It needs no coins; it sends two made-up transactions that no node can accept. On 2026-12-23 UTC it verified a real third-party transaction's proof and reported a spent input as a verified conflict ([run 51255475625](https://github.com/JorgeIvanDev/tick-entitlements/actions/runs/51255475625)). That run then failed its later demo check because of the explorer's rate limit, since handled with retries.
- `src/cli/ledger-replay.ts` (also in `probe`) replays the recorded testnet voucher through a fresh ledger driven by `runWorker`, against live blocks. It then plants a wrong block in its throwaway database and requires the worker to notice and recover.

## Known weaknesses
1. **Two live runs are not much evidence.** Each used one machine holding every key, and one confirmation per step. To repeat them: Actions > "Testnet lifecycle (manual)" > `ledger`. See [TESTNET-RUNBOOK.md](TESTNET-RUNBOOK.md).
2. **A release needs the fee payer.** If a transaction gets stuck for a reason not listed above and they refuse, or have lost their key, the voucher stays locked for as long as the transaction is not mined. Let the merchant or a trusted sponsor pay the fee. The holder cannot yet replace a stuck transfer alone.
3. **Conflict detection trusts the explorer to answer.** The connector asks WhatsOnChain who spent each input and the ledger verifies the reply's block proof. An explorer that withholds the answer leaves the operation `unknown`.
4. **The header source is trusted.** Work is checked per header, but not chain linkage or most cumulative work. Testnet allows minimum-difficulty blocks, so one header is weak evidence.
5. **A reorganization can still need a person.** If a different transaction takes the place of the one that settled an operation, the voucher stays frozen (for a released issue, the payment stays blocked), and there is no tool yet to resolve it. Blocks more than 144 confirmations deep are not re-checked.
6. **Nothing hosts the ledger yet.** The HTTP service and `runWorker` have no server process around them. SQLite means one always-on host with a disk; it cannot run on Vercel functions. Several hosts need Postgres or similar.
7. **Refunds, chargebacks, partial redemption and lost holder keys are not handled.** A lost key means a lost voucher.
8. **A coin's block can be undone after it was checked.** If its owner then spends it differently, the transaction using it can never be mined or released. `createService` and the worker take `minConfirmations`; the default of 1 suits testnet, not real value.
9. **Coins must be mined before they can be used.** Change from one operation cannot pay for the next one until a block has come, so a busy merchant has to prepare small coins in advance.
10. No BRC-100 wallet adapter, admin authentication, rate limiting or TLS. `/v1/submit` and `/v1/release` verify signatures and ask the explorer about coins for anyone who asks, so they need rate limiting. No independent security review.
