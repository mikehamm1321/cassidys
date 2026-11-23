# POS architecture gaps (audit of 2026-11-19)

What the system is made of, where one failure stops the shop, and what is still missing in
the structure itself. Written from the second playbook audit (`docs/CassidysPOSDebugReview`);
defects that were found and fixed are in `POS_RISK_REGISTER.md`, not here. "Verified" means a
person or a test ran it; "read" means the code was read and not run.

## 1. What runs where

| Part | Where | Talks to | State it owns |
|---|---|---|---|
| Hub (`apps/api`, Fastify) | The shop's Windows mini-PC | PostgreSQL on the same PC; terminals, kitchen screens and driver phones over the LAN (HTTP or HTTPS, WebSocket); the website service, the texting provider and the map provider over the internet | Everything: orders (events, revisions, projections), payments recorded as Cash or Credit, the menu versions, staff, the print queue, the outbox |
| PostgreSQL | Same PC | Hub, printing service, backup scripts | The only authoritative copy |
| Printing service (`services/hardware`) | Same PC, its own scheduled task | PostgreSQL (print jobs, drawer requests), printers over TCP 9100 or the Windows spooler | Nothing of its own; it claims jobs and reports results |
| Monitor (`services/worker`, `monitor-main`) | Same PC, every minute | PostgreSQL, the backups folder, the disk | Nothing; it reports |
| Terminals (`apps/pos`), kitchen screens (`apps/kds`), driver page (`apps/driver`), back office (`apps/admin`) | Browsers on the LAN | Hub only | The terminal keeps unsent orders in IndexedDB until the hub confirms them; nothing else lives on a client |
| Website service (`apps/cloud-api`, `packages/ordering`) and site (`apps/ordering`) | Hosted (ADR-0015; host not final, Q-58) | Customers; the hub PULLS orders from it and pushes the menu to it | Web orders waiting for the shop, for at most a day |
| Phone agent | Outside this repository | Hub integration routes with an API key | Nothing here |
| Card terminals (Echelon) | Standalone on the counter | Not connected to the POS at all (ADR-0014) | The card money; the POS only records "Credit" |

Every state change goes through the hub. A client never computes a total, and never shows an
order as sent or paid before the hub says so. Side effects (kitchen tickets, timed sends,
screen updates, texts, the menu push) are rows in the hub's outbox written in the same
transaction as the change, and are delivered at least once to handlers that ignore repeats.

## 2. Where one failure stops the shop

| Single point | What stops | What exists today | Gap |
|---|---|---|---|
| The hub PC | Every terminal: no sign-in, no new orders reach the kitchen (terminals keep taking and queueing orders already signed in) | Backups every 5 minutes, a timed restore drill, a disaster-recovery runbook, paper fallback in the outage runbook | No standby PC is kept ready. The restore has only been run on a development PC; the time to recover on a spare PC at the shop has never been measured (M11) |
| The hub PC's disk | The database and the backups folder are on the same disk | Disk-space alarm; a full disk during a backup no longer stays full (fixed 2026-11-19) | Off-site copies are built but not installed (Q-19). Until then a dead disk loses everything since the last copy someone took away by hand |
| The printing service | Every kitchen ticket and the cash drawer | Jobs stay queued and are never lost; a job that waits 30 seconds is an alarm (R-64) | One process for all printers. A hang shows as an alarm, not as a restart: nothing restarts it but the scheduled task's own retry |
| The LAN switch or Wi-Fi | Terminals cannot reach the hub; printers cannot be reached | Terminals queue; printers' jobs wait | No second path; the runbook is paper |
| The shop's internet | Website orders, texts, address lookup | The counter, the kitchen and cash are unaffected; the website stops promising orders the shop has not taken | The website tells the customer to call |
| The outbox pump | Timed kitchen sends, screen updates | One pump at a time by lease, takeover within seconds, a dead-letter list, an alarm on the oldest waiting job | None known |

## 3. Boundaries that are not yet enforced or tested

1. **The restore test does not run in CI or in a plain `pnpm test`.** `scripts/backup/restore.e2e.test.mjs`
   needs `TEST_DATABASE_SUFFIX` and PostgreSQL client tools that match the server; without them
   it is skipped, quietly. It passes when run with them (verified 2026-11-19, three tests). The
   commit script refuses when database tests would be skipped, but nothing checks this one.
2. **The scripts folder is not linted.** `pnpm lint` runs per package; `scripts/**/*.mjs`
   (backup, restore, install, ship) has no lint step, and the shared config flags Node globals
   there as undefined.
3. **CI has no secret scan and no dependency audit.** The secret scan exists only as a local
   commit hook that a clone opts into; nothing audits dependencies.
4. **The Windows scripts have never run on Windows.** `scripts/hub/*.ps1` are tested here by
   reading them. The first real run is the shop install; the re-install path changed on
   2026-11-19 (backup first, schedules always resumed) and is the least proven.
5. **`services/worker` has a `start` entry that nothing should run.** It claims every outbox
   topic with no lease and fails each job it does not handle; ten tries later the job is
   dead-lettered, including timed kitchen sends. Nothing starts it today (the installer runs
   only `monitor`). It should claim only topics it handles, or be removed until it is needed.
6. **A terminal does not confirm which menu it shows.** Publishing is atomic on the hub and
   every terminal is told, but the hub never learns whether a terminal actually reloaded. A
   terminal that missed the message keeps the old tiles until its next poll; orders are still
   priced by the hub, so the money is right and only the tiles can lag.
7. **Card truth is outside the system.** Under ADR-0014 "Credit" is what the cashier pressed.
   The POS cannot know a card was declined after the press, or charged twice on the standalone
   terminal. The daily close ties the POS's Credit total to itself, not to the Echelon batch;
   the manager compares the two by hand (end-of-day runbook).
8. **Tests that depend on real time.** The two found on 2026-11-15 (`order-entry.test.tsx`
   "edits a sent order…" and `online-texts-pg.test.ts` "a started hub sends on its own…") and a
   third that turned GitHub's check red (`support-redaction-review.test.ts`) no longer hold a
   clock (2026-11-23, risk R-84). About thirty stopwatch checks remain in the AI-order tests
   (R-97), and one test fails on a busy machine for a real reason in card retry code (R-91).

## 4. Missing in the data model (no migration written yet)

| Gap | Why it matters | Waits on |
|---|---|---|
| A size has no sold-out flag; a topping can only be marked sold out by publishing the whole draft | "Large is out" or "no pepperoni tonight" cannot be done in one tap mid-rush without publishing unfinished price edits (PZ-20, CH-09) | A decision to build it (Q-80) |
| A future order takes its order number and business day when it is taken, not when it is made | Thursday's #57 and Saturday's #57 can both be on Saturday's make line; the sale is reported on the day it was taken | Q-79 |
| Cash a driver collected cannot be refunded or undone in the POS once recorded | A cancelled or complained-about delivery paid in cash is settled by hand, outside the books | Q-81 (refund logic: H-PAY) |
| A clamped time-clock punch is only in the audit log | A punch corrected because the hub clock moved is not flagged on the timesheet | Small; not scheduled |
| No index for "first send of this order at this station" | The kitchen queue now computes it per ticket; fine at a pizza shop's volume, worth an index if the 24-hour window grows | Not needed yet (measured: queue tests unchanged) |
| The counted register close | The day closes on recorded cash; the drawer count and over/short are not built | Q-40 |

Nothing found in this audit needed a destructive migration, and none was written.

## 5. Decisions the structure depends on that are still the owner's

Store hours (Q-27), delivery fees and area fees (Q-06), tax rounding (Q-01), printer models
(Q-08), the off-site backup destination (Q-19), where releases live (Q-58), online payment
(Q-57), the texting account (Q-65), and the questions this audit added (Q-78 to Q-85 in
`docs/OPEN_QUESTIONS.md`). Each has a configurable default in the code; none ships as the
shop's real policy without an answer.
