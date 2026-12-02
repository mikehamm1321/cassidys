# M5-T09b / T10 — Delivery cash collection and settlement

Verified2026-11-08. Q-18/Q-35/Q-36 owner decisions are recorded in OPEN_QUESTIONS.
The shared ledger preceded settlement; no parallel financial ledger or fake paid
flag was introduced. This is local development software, not shop deployment.

## What now works

Drivers use **My cash** alongside **My run** to collect partial/full customer cash,
receive the hub's change instruction, and declare additional cash tips they keep.
Managers open **Driver shifts → Manage driver → Cash collection and settlement**
to issue the actual bank, record counted hand-ins, pay captured card tips from a
drawer, and accept an explained difference with cash/receipt confirmations.
**Cash records and recovery** also reaches drawer setup and saved actions.

Initial drawer count happens once per physical drawer, not each morning. The
operational bank declaration does not issue funds. Hand-in and tip payout are
separate facts. Partial/prior tip payouts allocate existing earned sources; full
tips remain protected from fees/shortage deductions. Company vehicles introduce
no invented mileage reimbursement. Settlement blocks active runs, unpaid delivered
work and unpaid card tips. Settled shifts cannot depart again; clock out separately.

Every cash action saves its exact intent/key locally before sending. The hub
rechecks current permission before cached/durable replay and commits payment,
order event, ledger, immutable receipt and notification together. UI recovery
survives lost replies, reload, hub restart and storage cleanup failures. It never
invites a second physical cash transfer when retrying. Stale order/version changes
close open forms. Denied/session-expired views purge private financial state.

## Tests and independent review

- Shared projection and immutable database tests cover the owner example: opening
  drawer10000, bank2000, captured cash18000, tips3500, actual hand-in19500, shortage500.
  Final drawer24000, driver cash0, tips owed0; sales and retained cash tips unchanged.
  Overages, partial/prior payouts, concurrent/repeated keys, malformed SQL facts,
  source caps, rollback, settled-shift departure races and close bypasses are covered.
- API189 tests include own/manager scope, current authorization before replay,
  partial cash/change, exact recovery after service restart/HTTP cache eviction,
  no public fabricated card/earn-tip command, and ID-only money notifications.
- UI90/POS262/driver24 tests cover precision, durable-before-send, corrupted storage,
  employee/device/location isolation, lost reply/reload, denied/stale-session reads
  and writes, explicit partial tip payout and settlement confirmations.
- Independent read-only reviews found and verified fixes for uppercase legacy
  receipt replay, post-ack storage-read ordering, and losing a confirmed change
  instruction on transient refresh failure. Each defect reproduced red before
  the fix. Reviewer approved the final recovery changes; lead ran all checks.
- A red driver regression caught missing money-event refresh after cash changed an
  order revision. My run now updates before delivery confirmation. No test was
  weakened to preserve an old unpaid-close behavior.

Full repository gate is required at ship; see PROGRESS and the commit for its
result. Scoped counts are implementation evidence, not claims about future M6.

## Live browser evidence

Reusable runner: `pnpm --filter @cassidys/test-e2e smoke:cash`. It extends the
existing guarded dispatch fixture, uses installed Edge and only loopback URLs.
POS1024×768; driver390×844. Stale hubs were stopped before each realtime run.
Final pass: **2026-11-08T22:59:09.874Z**, synthetic location
`01a1bd60-442f-7217-9fd3-c8b233198c80`; report `logs/cash-browser-report.json`.

The owner/driver signed in through the real UI. Manager counted10000 drawer cents
and issued2000. Driver collected the hub-priced1899 order from2399 tendered cents;
the response was lost after commit, then reload/retry returned the original500
change and zero due with the same key/body. Delivery and return used the updated
order revision. Driver declared1200 retained cash-tip cents. A second order used
one guarded synthetic internal captured-card fact, earning3500 tip cents only on
successful delivery. No provider/reader/key/card data was involved.

Manager recorded3399 actual hand-in, paid the full3500 tips separately, recovered
another committed/lost reply after reload with the same key/body, accepted the
500 shortage with a reason and both confirmations, then clocked out. Drawer7899;
driver cash0; card tips owed0; immutable summary exact. The remaining operational
shift closed and the unused order was cancelled through events; history retained.

Screenshots inspected on disk: `logs/cash-mobile-collect-review.png`,
`cash-mobile-returned.png`, `cash-payout-review.png`, `cash-settlement-review.png`,
`cash-settled.png`. Mobile controls fit390px with no horizontal overflow; direct
My run/My cash navigation avoids scrolling through stops to collect. Settlement
summary is available in the POS's scrollable workspace. No browser errors.

The first browser attempt used an overly strict label selector for the drawer
dropdown. Its accessible combobox name was correct; the runner was corrected and
the accessible-name test retained. Its only financial fact was a synthetic opening
drawer; setup also left two unfunded shifts and three synthetic unassigned orders.
That original fixture location/history remains on disk. Subsequent runs
used a fresh synthetic location and completed cleanup successfully.

## Limits and remaining owner inputs

No new decision is needed for the approved cash workflow. Real menu/tax/areas,
geocoder/telephone provider, physical printer inventory and customer export remain
the existing open questions. Actual Stripe/provider integration, off-site phone
transport, counter checkout/refunds, physical drawer kick, payroll export and shop
rollout remain later work/gates. Capture-only kitchen routing was verified in
database regressions; this cash browser bench has a KDS station and no printer.
Verified provider facts must be durably retained for reconciliation before future
accounting ingestion; the guarded synthetic seed is never a production adapter.
