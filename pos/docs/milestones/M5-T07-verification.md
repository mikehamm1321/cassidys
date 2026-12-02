# M5-T07 driver shift verification

Backend shipped983e0d9. POS workflow and live verification passed; operational shifts
do not implement payroll, cash disbursement or settlement. Q-18 real policy remains
unanswered; there is no configured $20 default.

- Contracts enforce explicit safe integer cents, expected versions and allowed
  availability values. PostgreSQL tests cover one open shift, scoped staff references,
  concurrent/repeated commands, immutable events, old acknowledgement replay, stale
  updates, inactive/non-driver rejection, notification rollback and roster truncation.
- HTTP tests cover own versus manager controls, bank privacy, permission removal
  before HTTP replay, retained bank on close and refusal to edit closed shifts.
- POS tests cover exact parsing, blank bank, persistent retry across reload, blocked
  storage, late unmount, explicit clock-out confirmation, F4 entry and driver landing.
  Rejected-command storage cleanup reproduced an unhandled error before the fix.
- Independent backend review approved; UI review approved with an action-spacing
  correction, applied and checked live. POS238/E2E3/type/lint checks passed.
- Guarded installed Edge1024×768 passed2026-11-08T13:27:07.457Z: explicit20.05 became
  2005cents; a committed clock-in reply was dropped, reload/retry used the same key/body
  and retained one revision; availability toggled and clock-out preserved bank/history.
  A separate driver sign-in landed directly on self-only controls with no caller data.
  Controls met56px and opposite confirmation actions had >=8px spacing. Screenshots
  inspected under logs/customer-driver-*.png. Final repeat passed at13:29:39.006UTC
  after bank-input font/roster-width corrections, including a computed18px minimum
  input-font assertion. Final bank detail and roster screenshots reviewed.

The first browser attempt correctly rejected duplicate fixture PINs; the harness
was corrected to distinct PINs. Cleanup closed every fixture shift and deactivated
synthetic driver accounts, retaining history. No real cash, payroll or payment was
used. Migration2026110806 is applied to cassidys_dev. Before T08 dispatch ships,
active runs must prevent shift close/unavailability and double driver/order assignment.
