# Testnet runbook

All keys here are BSV **testnet** keys. The tool refuses mainnet addresses, mainnet WIFs and
mainnet endpoints. Private keys never enter git, chat or workflow logs: they live in
`.secrets/` on a trusted machine and in the GitHub secret `TICK_TESTNET_KEYS`.

## One-time setup (repository owner, on a trusted machine)

```bash
git clone https://github.com/JorgeIvanDev/tick-entitlements && cd tick-entitlements
git checkout claude/tick1-v0.2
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
