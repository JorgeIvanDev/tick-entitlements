# Future applications (recorded, not scheduled)

Nothing here is in the current sprint. The current work is the voucher lifecycle on testnet and the durable ledger.

## Equipment service passports

Recorded 2026-12-22, from Operation Thermopylae Day 4 intelligence.

A service passport would be a history of **signed attestations** about a piece of equipment. It is a separate concept from TICK1 voucher rights and must not be modelled as a voucher:

| | Voucher right (TICK1, built) | Service attestation (future) |
|---|---|---|
| Says | The holder may claim something | The signer states that something happened |
| Use | Consumed once, on redemption | Never consumed; entries accumulate |
| Main risk | Double spend | False, missing or wrongly attributed statements |

A signature would prove who made a statement and that it is unaltered. It would not prove that the work was done.

No design, schema or code exists for this yet.
