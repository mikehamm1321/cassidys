# M5 browser cleanup after settlement guards

2026-11-08. Development tooling correction after M6 foundation d247dfd. No
application, payment state, cash command, price or database guard changed.

The older operational runner tried to CLOSE a shift with delivered unpaid orders.
The completed settlement implementation correctly rejects that. Cleanup now reads
the hub's cash view and retains unpaid/unsettled operational shifts, reporting their
IDs/reasons explicitly. Runs return and unused orders cancel through existing
commands; eligible shifts close and their persisted status is verified. It never
invents a receipt, payment or settlement to tidy a test fixture. Create a fresh
isolated dispatch bench per run; retain prior synthetic history without deletion.

Cash-mode acceptance remains stricter: every fixture shift must close. Any unpaid
work/unsettled cash, active run, denied read, failed close or false acknowledgement
fails that run. Tests cover these branches, including unknown balances and zero-due
eligible closures. Red before implementation; E2E13/type/lint green afterward.

## Live evidence

- Operational/mobile Edge pass2026-11-08T23:58:50.124Z, location
  01a1bd99-1f41-72b4-acad-a314ea554b50. Run returned, unused order cancelled,
  unpaid shift98f50959-7e4a-479b-b5bb-fbf78d09dfc4 retained OPEN, other shift
  b654a371-4b78-42ad-99d2-589945ae683e CLOSED. Report
  logs/driver-mobile-browser-report.json; no cash moved or payment state changed.
- Cash Edge pass2026-11-08T23:59:56.411Z, fresh location
  01a1bd9a-3d5f-721b-b32c-1a46834c1115. Both fixture shifts CLOSED; collection/
  payout lost-reply recovery and settlement assertions passed. Drawer7899 from
  opening10000, bank2000, collection1899, hand-in3399, tip payout3500, shortage500;
  no driver cash or card-tip liability remains. Report logs/cash-browser-report.json.
- Stale hubs stopped before each run; local-only fresh Edge profiles, synthetic
  KDS-only routing, no external requests. POS1024x768/driver390x844. Inspected
  cash-settled.png and driver-mobile-returned.png; no overflow or browser errors.

Self-review: read/close errors remain failures, unknown balances never imply zero,
cash-mode requirements were not weakened, and no generic exception is swallowed.
Final full ship gate and restored normal hub are recorded in PROGRESS. The separate
Stripe sandbox/account setup remains future work; the fake provider is never used
to make these synthetic operational orders appear paid.
