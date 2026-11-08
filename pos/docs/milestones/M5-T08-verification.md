# M5-T08 grouped dispatch verification

2026-11-08, lead self-review and independent file-scoped read-only review.

## Result

Dispatch supports one to three ordered stops, explicit departure, individual
delivery and return. One active assignment per order/driver is enforced atomically
by the hub and database. Totals, payment status and declared bank are preserved.
F3 opens the permission-scoped board; active-run drivers are unavailable for a new
run. Zones and late warnings need no external geocoder or map service.

## Evidence

- Red-first contract, database, API, component and pending-storage tests. Latest
  scoped suites: contracts38, database102, API178, POS257, browser guards4.
- Concurrency/rollback tests include competing departures, clock-out races,
  whole-group rollback, lost HTTP cache, durable replay and repeatable-read detail.
- Privacy tests cover foreign locations, other drivers, returned runs, lean contact
  projection and late authorization denial after a sibling request fails.
- Independent review findings fixed with regression tests: paid stop completion
  during a run, torn detail reads, leaked contact identifiers, swallowed late403,
  busy drivers outside the bounded board and non-advancing late warnings.
- Installed Edge live check passed at 2026-11-08T14:25:50.512Z. Real hub calls fired
  three synthetic orders into a KDS-only station. A READY event refreshed the board;
  two selected stops were reordered and departed. The actual successful reply was
  dropped; reload/retry preserved the key/body and one run version. Duplicate
  assignment and premature return were rejected. Both stops were delivered and
  the driver returned with totals, UNPAID state and2005-cent bank unchanged.
- Five screenshots inspected: ready board, departure review, uncertain-request
  recovery, on-road board and returned driver. Confirmation touch target and action
  spacing checked in the browser. No browser page errors.

Full ship gate is required before commit; the subsequent PROGRESS entry records
the actual commit and gate result. Reusable runner: tests/e2e/src/dispatch-live.mjs.
Local evidence: logs/dispatch-browser-report.json and dispatch-*.png.

## Fixture and limits

The guarded setup created a separate DEV location with placeholder prices, synthetic
staff/customers, test ZIP zone and KDS-only routing. Existing location/menu untouched.
Cleanup returned the run, closed both shifts and cancelled the unused order through
events; delivered unpaid orders and all history remain. No real printers, cash,
payment providers, geocoding, real customers or imports were used.

Real areas/fees Q-06, geocoder Q-34, settlement Q-18 and failed-delivery exceptions
Q-35 remain owner gates. Unresolved stops cannot be falsely delivered merely to
return a driver. Driver mobile UI is T09; this report verifies the dispatcher UI.
