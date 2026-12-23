# Testnet runbook

All keys here are BSV **testnet** keys. The tool refuses mainnet addresses, mainnet WIFs and
mainnet endpoints. Private keys never enter git, chat or workflow logs: they live in
`.secrets/` on a trusted machine and in the GitHub secret `TICK_TESTNET_KEYS`.

## Durable ledger run (no computer or secret needed)

1. Actions > "Testnet lifecycle (manual)" > Run workflow > `ledger`.
2. After about 2 minutes the **merchant** address appears in the run's "Create throwaway testnet keys" step and on the `ci-logs` branch at `testnet/<run id>/addresses.txt`.
3. Within 3 hours, send at least 10,000 testnet satoshis to it in ONE payment (https://bsvfaucet.com/, sign-in required; 20,000 is comfortable).
4. The run continues by itself: issue, transfer and redeem, two transactions that pay no fee and have to be released, and requests that must be refused. It needs at least 5 blocks. Testnet blocks have been about 17 minutes apart, so expect an hour and a half to two hours. Evidence goes to the `ci-logs` branch under `testnet/<run id>/`.

Testnet does replace blocks now and then. The run waits until the ledger has proven the affected transactions in their new block, and records where they moved.

To recheck recorded runs later, without coins or keys: `npm run verify:evidence`, or the workflow in mode `probe`.

The keys exist only on that runner and are deleted with it. Leftover test coins are lost. The payment event is a test event: no money moves.

## Older in-memory demonstration

### One-time setup (repository owner, on a trusted machine)

```bash
git clone https://github.com/JorgeIvanDev/tick-entitlements && cd tick-entitlements
npm ci
npm run build
npm run testnet:keys                 # writes .secrets/testnet-keys.json (mode 600), prints ADDRESSES only
gh secret set TICK_TESTNET_KEYS < .secrets/testnet-keys.json
```

Or paste the file contents into Settings > Secrets and variables > Actions > New repository secret.
Then send about 100,000 testnet satoshis, in ONE payment, to the **merchant** address that
the command printed (faucet: https://bsvfaucet.com/).

## Running

Actions > "Testnet lifecycle (manual)" > Run workflow:

1. `status`: prints the five addresses and the merchant balance. No transaction is sent.
2. `run`: split, issue, transfer, unauthorized transfer, double spend, presentation replay,
   redeem, duplicate redemption, then re-verification from the public explorer.

Output (txids, per-step pass/fail, explorer re-verification) is attached as an artifact and
copied to the `ci-logs` branch under `testnet/<run id>/`. Every txid can be checked at
https://test.whatsonchain.com/tx/<txid>.

## Rules

- A step that cannot be completed is reported as a blocker. Nothing is simulated in this run.
- Do not reuse these keys on mainnet and do not send mainnet coins to these addresses.
