# M5-T12 three-driver operational shift simulation

2026-11-08. Test: apps/api/test/delivery-shift-pg.test.ts, in the normal API suite.
No production behavior changed. This is an API/PostgreSQL integration simulation,
not a physical-road test or financial settlement acceptance.

## Scenario

- A dedicated cassidys_test_api_delivery_shift database is reset/migrated. Three
  synthetic drivers each receive a distinct paired device and explicit bank
  declaration:2005,3000 and0 cents. A fake clock spans12:00–20:00UTC.
- Two waves create nine customer-attached delivery orders through real hub APIs.
  The hub prices each synthetic pizza1599+zone fee300=1899 cents, then submits,
  fires to a KDS-only station and marks READY. No hand-seeded READY snapshots.
- Two dispatch commands compete for the same three orders. Exactly one succeeds;
  the other conflicts. The remaining drivers receive separate three-stop groups.
  The board and active assignment rows each contain exactly nine unique orders.
- Active-run shift closure, premature return, coworker detail access and stale
  delivery versions are rejected. The Fastify service is closed/reconstructed
  against the same database after deleting the winning departure's HTTP cache.
  Its original key/body replays the original acknowledgement, and the existing
  driver session still reads its run. Advancing10 minutes expires staff sessions, which
  sign in again before delivery; database state and assigned runs remain intact.
- Every delivery response is discarded, its HTTP-cache entry removed, and the
  original command/key replayed through the durable store. Returns replay too.
  Driver access to contacts ends on return. At8 hours all three shifts close.

## Assertions

18 delivered/unpaid orders retain their original hub quotes:34182 cents total.
Six runs are returned, no active stop assignments remain, and every driver bank
is unchanged. Every order has exactly one OutForDelivery and one Delivered event,
unique event sequence numbers and exactly two dispatch-related revisions.
Exactly30 run events and30 dispatch outbox notifications exist;18 original kitchen
tickets and zero print jobs. No cash ledger, payment, reimbursement or settlement
was invented. Test database only; the normal development hub is untouched.

The first complete scenario passed; no production fix was needed. Scoped API suite
passes179 tests/typecheck; cleanup typing lint is corrected before the final gate.
Independent review identified missing direct replay/session assertions across
service reconstruction; those are now explicit before advancing the fake clock.
Final recheck and ship result are recorded in PROGRESS.
This complements the live dispatcher/mobile tests documented in T08/T09 reports.

Financial full-shift balancing remains M5-T10/M6, gated by Q-18/H-PAY. Actual road
connectivity, hardware and the150-order Friday-rush release gate remain later work.
