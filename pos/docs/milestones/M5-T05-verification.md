# M5-T05b2a — Incomplete delivery drafts

Verified 2026-11-08. This is the draft representation foundation; address-derived
zone events, fresh submission eligibility and delivery review UI remain T05b2b/c.

## What works

- Hub failed quotes can persist for unsubmitted unpaid drafts and their cancellation.
- Five money projections are NULL together, never fabricated zero totals. The full
  meal remains in revision snapshots/events; the board counts those cart lines.
- Existing priced orders retain their totals. Submission requires a successful quote;
  receipts and kitchen routing reject unpriceable snapshots.
- POS shows the hub's error, preserves item names, hides totals and blocks Send/Ctrl+S.

## Evidence

Red contract/API/POS regressions preceded implementation. An additional self-review
item-count test failed with zero rather than one before the query was corrected.
Scoped checks: contracts27, database77, printing43, API155, POS199; types/lint checked.
Full release gate is recorded with the commit in PROGRESS.

The committed `tests/e2e/src/customer-live.mjs` calls `unpriced-live.mjs` using installed
Edge at1024×768. Live run11:41:40–11:42:05UTC passed against one fresh local hub after
stale hub preflight and additive migration2026110804. A synthetic delivery draft
starts, adds breadsticks, reloads with one durable item and null total, disables Send,
ignores Ctrl+S, and cancels through an event. Existing CRM/history lost-response
recovery also passed. Screenshot `logs/customer-unpriced-delivery.png` inspected;
report in `logs/customer-browser-report.json`. Logs are local evidence, not committed.

No FIRE or payment was sent, no real customer/provider/printer was contacted. The
pre-existing uncertain-print warning remains unrelated to this run. Real delivery
fees/areas and geocoder approval remain Q-06/Q-34. This slice does not yet establish
that a client-supplied zone matches the saved address; T05b2b must enforce that.


## T05b2b — Authoritative delivery integration

Hub mutations now resolve saved-address eligibility and record internal evidence;
submitted deliveries cannot use a forged zone or stale customer version. Repeat
uses the current menu with fresh eligibility. Independent review identified private
coordinates in restricted replies and two lock-order inversions; all were reproduced
with regressions, fixed, and re-reviewed approved. Deterministic concurrency tests
cover CRM location/customer and scheduled pickup counter/location interleavings.
Self-review additionally reproduced foreign-menu selection (201 instead of404) and
scoped menu lookup to the order location. Existing lifecycle assertions retained;
its delivery fixture now uses a saved synthetic address and explicit postal area.

Scoped database79/API163/domain393 pass. Full gate outcome is recorded in PROGRESS.
Live Edge run ended11:58:14UTC: injected a forged zone into original POS create,
verified hub clearance/CUSTOMER_REQUIRED, one durable meal/null total, reload and
blocked submission, event cancellation, plus CRM/history recovery. Screenshot
reviewed. First harness attempt used an out-of-band mutation and correctly met a
stale-revision409; the final harness follows the terminal's own request/revision.
No real fee/service area/provider activated. Delivery details/action UI remains T05c.


## T05c — Delivery details and operational recovery

The POS delivery header opens an address/status sheet with hub eligibility,
fee/minimum, lookup source/precision/last lookup, and stale-cache notices. Priced
fees use quote amounts, including waivers; unpriced configured fees are labeled.
Queued changes hide old eligibility and amounts. Recheck and pickup actions use
revisioned, idempotent order events and preserve meal, note and scheduled time.
The pizza builder may add an unpriced delivery line only when every hub error is
eligibility/minimum related; unavailable items/modifiers still block completion.
Kitchen submission remains blocked until the full order is priced by the hub.

Scoped POS214/E2E3/type/lint pass. Independent reviewer found and re-reviewed fixes
for queued pickup reverting after a later note, late pickup completion discarding
a newer note sheet, and fee waivers. All three were reproduced red; offline
pickup→note→drain also asserts exact original idempotency keys. Existing validation
assertions remain intact.

Live installed Edge1024×768 finished12:17:07UTC. Forged-zone creation was cleared;
pizza and breadsticks survived reload with null total; Send/Ctrl+S stayed blocked.
Details, recheck, Escape isolation and >=56px action targets passed. Pickup retained
the two items, cleared zone/evidence and restored the hub total ($33.34 synthetic
fixture), then cancelled through an event. Existing CRM/history recovery passed.
Screenshots `customer-delivery-{pizza-builder,details,to-pickup}.png` reviewed.
A prior runner keyboard action raced UI busy state; final harness synchronizes
button actions and awaits response promises together. Its exact interrupted DEV
draft was cancelled; temporary cleanup code was removed before commit.

Successful geometry/cache/fee/waiver states are covered by isolated API/component
checks. The live development menu was not reconfigured into an invented service
area; positive real-shop geography/provider/hardware remain unverified. Q-06 real
areas/fees/minimum and Q-34 provider remain owner decisions. T05 software is ready
for those configurations; it does not imply approval for shop operation.
