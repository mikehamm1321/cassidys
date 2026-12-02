# M5-T02 customer lookup verification

Verified 2026-11-08 against the local development hub and POS with installed Edge,
Playwright Core1.65.0 and a fresh1024×768 browser context. Latest passing run:
09:41:00–09:41:14UTC. This closes T02, not the M5 delivery milestone.

| Check | Evidence |
|---|---|
| Fresh pairing and PIN | Real paired DEV terminal, owner dev PIN, hub-issued session |
| Inline create/edit | Hub persisted canonical phone, two addresses, notes and VIP; UI fetched saved profile |
| Selected address | Work address remains selected after reopen/edit despite Home primary |
| Immutable order details | Editing CRM does not change the order until explicit Use this customer |
| Lost save response | Real PATCH committed; browser lost response; reload recovered same key/body; profile version advanced once |
| Hub unreachable | Profile lookup failed; detach queued with last-confirmed label; reconnect replayed it and cleared pending |
| Returning customer | Two button taps excluding typing; explicit choice among shared-number matches; result target≥56px |
| Layout | Editor, ticket, retry, queued and lookup screenshots reviewed at1024×768; no horizontal overflow |

Run with `pnpm --filter @cassidys/test-e2e smoke:customers`; setup and scope guards
are in tests/e2e/README.md. Raw report and screenshots are on disk under logs/
(`customer-browser-report.json`, `customer-*.png`). The committed runner replaces
repeated scratch browser scripts. Synthetic draft cancelled; fixture customers,
paired DEV devices and event histories retained. No real customer import, payment,
printer or live-shop action occurred. Existing uncertain printer alert stayed visible.

The initial live run caught loaded textarea contents becoming part of their implicit
label text. Added a failing component regression and explicit label/ID association
for private notes and address instructions; unchanged live assertions then passed.
Earlier independent review caught contact reset, abandoned lookup after sign-out and
offline detach access. All were reproduced/fixed and the narrow re-review approved.

POS176 component/unit tests and E2E3 unit tests cover the new paths; full ship gate
is recorded with the commit in PROGRESS. No failing assertions weakened. Owner
decisions still concern actual delivery fees/coverage(Q-06), hardware(Q-08), routing
and shop timings; this task introduces no new pricing or delivery policy.
