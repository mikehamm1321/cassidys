# @cassidys/test-e2e

Playwright end-to-end flows

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Cashier browser tests (self-contained)

`pnpm test:cashier` from the workspace root (with `TEST_DATABASE_URL` set) uses the POS the
way a cashier does, in installed Edge at 1024×768, against its own throwaway database, hub
(port 4100), POS (port 5190) and admin (port 5194): no dev data, no Stripe keys, no printers. Scripted flows
plus a seeded random-tap run. Details: `docs/runbooks/cashier-browser-tests.md`.

The daily-close-correction scenario completes a synthetic paid counter order, corrects Cash
to Credit with a deliberately lost successful reply, confirms by the same key, checks totals
and immutable history, then corrects back to Cash. It verifies 56px controls, 1024×768 layout
and cashier permission isolation. Run just this flow with `pnpm --filter @cassidys/test-e2e
cashier -- --only daily-close-correction`; the fixture remains confined to the throwaway database.

## Friday-rush release gate (load test, M10-T06)

`pnpm --filter @cassidys/test-e2e load -- --seed 20261115` (with `TEST_DATABASE_URL` and
`TEST_DATABASE_SUFFIX` set) plays a seeded Friday rush against its own hub process on a free
port and its own database (`cassidys_e2e_load_<suffix>`): 250 orders from three terminals,
the website (a fake ordering service on loopback) and the phone agent, a cook on the kitchen
screen, three drivers with automatic assignment, and the faults (printer off, a dropped print,
an item sold out mid-rush, a 10-minute internet cut, a hub crash). The hub runs on a shop clock
`--minutes` (90) of shop time in `--real-minutes` (6). It then closes the day and checks the
books to the cent (`src/load/books.ts`); any failed check exits 1. The seed is printed first and
replays the same plan. Results: `logs/load-report-<seed>.json`; the audit write-up is
`docs/audits/LOAD_TEST_REPORT.md`. `node --import tsx src/load/peek.ts` shows where a stuck
run's orders stand. Synthetic data only; no card processing (ADR-0014).

### The rush with the screens' support reporting (S0-T09)

`--support off|normal|flood|stop-midway` runs the screens' support traffic
(`src/load/support-traffic.ts`; docs/specifications/SUPPORT_AGENTS.md "S0 as built", rule 1
"Never in the way of an order") beside the same rush. Without the flag nothing changes.

- `off`: nothing is sent; the hub's `GET /v1/health` is read every second for its event-loop
  delay. This is the baseline: run it first, it writes `logs/load-report-support-off-<seed>.json`.
- `normal`: each of the nine paired devices checks in every 30 shop seconds, sends 2 to 4
  realistic error batches (1 to 3 entries) and one freeze pair (two FREEZE reports, one
  `occurredAt`).
- `flood`: normal, and T3 (a counter terminal that also rings orders) sends full 20-entry
  batches at every contract maximum (500-character messages, two 4,000-character stacks,
  count 1,000), adversarial text (digit groups, `a@a@`, `%2D`, `key=key=`), a new message every
  time, and sends again at once after a 429. It runs in a worker thread, like a separate screen.
- `stop-midway`: flood, and at shop minute 45 every reporter stops; the flood worker is
  terminated mid-request.

Support requests go through the rush's own HTTP helper with their own recorder: their answers
and timings never count as order requests. Beside the rush's checks (unchanged), the run
checks: the event-loop max under one second; every check-in and every other screen's report
accepted; each accepted report counted exactly once on its incident (a freeze pair once); the
flood refused, at most 20 new incidents from it in any shop hour and the rest on the one
overflow incident; and the order-path latencies (menu, quote, create, submit, send, update,
print, payment) within a margin of the `off` run read from
`logs/load-report-support-off-<seed>.json` (or `--support-baseline <file>`): p50 and p95 at
most 1.5 times or 20 ms over, p99 at most 2 times or 50 ms over. The load hub runs on the
shop clock, and so do the hub's support limits (a "minute" is 4 wall seconds at 15x), so the
schedule is in shop time. Results: `docs/audits/RUSH_WITH_SUPPORT_2026-11-16.md`.

```sh
pnpm --filter @cassidys/test-e2e load -- --seed 20261115 --support off
pnpm --filter @cassidys/test-e2e load -- --seed 20261115 --support normal
pnpm --filter @cassidys/test-e2e load -- --seed 20261115 --support flood
pnpm --filter @cassidys/test-e2e load -- --seed 20261115 --support stop-midway
```

## Customer and repeat-order live check (M5-T02/T04)

Uses pinned Playwright Core 1.65.0 and the already installed Microsoft Edge browser,
headless in a fresh browser context. No browser/driver download, personal profile,
Windows computer control or paid service is needed. This is the reusable alternative
to Fable's Claude desktop Chromium pane. See [Playwright's supported Edge channel](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge).

Before a realtime run, stop stale dev hubs with `node scripts/dev/hub-processes.mjs --stop`,
then start exactly one `pnpm --filter @cassidys/app-api dev` and
`pnpm --filter @cassidys/app-pos dev`. Apply pending additive migrations first.
From the workspace root run:

```powershell
pnpm --filter @cassidys/test-e2e smoke:customers
```

The command requires development mode, a loopback `cassidys_dev` database and hub
port4000; browser requests are restricted to the local hub/POS origins. It obtains
a fresh pairing code, pairs a DEV terminal and uses the development owner PIN.
Creates labeled synthetic customer profiles and one target draft. The history
extension creates an immediate pickup source with a synthetic100-cent manual
discount and submits it, but never fires it. Both source and target are cancelled
through the API on completion/failure, preserving customers and event history.
It never prints, pays, changes published menu policy, imports real customers or
deletes data. Submission alone creates no production ticket for these immediate
orders. Do not add FIRE, scheduled orders or real printer actions to this scenario.

Covers inline create/edit, two addresses and non-primary selection preservation,
immutable order details, lost real save reply plus identical-key retry after reload,
offline detach/replay, and returning-customer attachment in two taps. It saves
`logs/customer-browser-report.json` and `logs/customer-{editor,ticket,retry,queued,lookup}.png`;
inspect these screenshots as well as the assertions. Guard unit tests run in the
normal suite; the live scenario is explicit because it needs the running dev hub.

The history extension checks empty/history states, explicit before/current price
review, meal notes and a real lost repeat reply followed by reload and identical-key
replay. It asserts one revision, current hub quote, unchanged source/contact and
draft/unpaid target. Extra screenshots use `customer-history-*.png` in the same log
directory. Prices in this development run remain placeholders, not owner policy.

## Grouped dispatch live check (M5-T08)

This separate scenario needs READY orders. Its reusable fixture creates a NEW,
isolated DEV location with placeholder menu, test zone, synthetic staff and KDS-only
routing, with no printers. It never edits the normal development location's menu.
Create a fresh bench before each run, retaining its logs/dispatch-bench.json while
that run is active. Operational runs deliberately retain unpaid shift history;
reusing that location would conflict with its driver's still-open shift:

```powershell
pnpm --filter @cassidys/database exec tsx --env-file-if-exists=../../.env seed/dispatch-bench.ts --dev
```

Before each run, stop stale hubs, select the manifest's location in the current
shell only, and start one hub (POS Vite remains on5173):

```powershell
node scripts/dev/hub-processes.mjs --stop
$dispatchBench = Get-Content logs/dispatch-bench.json -Raw | ConvertFrom-Json
$env:LOCATION_ID = $dispatchBench.slug
pnpm --filter @cassidys/app-api dev
```

In a second shell set LOCATION_ID from that same manifest and run
`pnpm --filter @cassidys/test-e2e smoke:dispatch`. Setup requires development,
loopback cassidys_dev and port4000. The runner additionally checks the synthetic
manifest against /health before pairing or creating orders. It tests realtime READY,
stop ordering, committed/lost departure recovery, assignment conflicts, delivery
and return; it writes logs/dispatch-browser-report.json and five screenshots.

Finally cleanup returns completed runs and cancels unused orders through audited
commands. It closes eligible shifts and lists unpaid/unsettled shifts as RETAINED
in report.cleanupShifts. Those shifts remain OPEN with their truthful financial
history. No cash, refunds or settlement are invented to close an operational test.
Active runs, denied reads, unexpected close failures and false acknowledgements
still fail cleanup; only the explicitly reported financial retention is allowed.
Afterward stop the fixture hub and start the normal hub in a fresh shell with the
original LOCATION_ID. Do not save the fixture override into .env. This runner's FIRE
calls are confined to its synthetic KDS-only location; the customer scenario above
still must never fire orders.

## Driver mobile extension (M5-T09a)

Use the same synthetic dispatch manifest and single-hub setup above. Also start
`pnpm --filter @cassidys/app-driver dev` on5177. From a shell with the manifest's
LOCATION_ID, run `pnpm --filter @cassidys/test-e2e smoke:driver`.

This reuses the dispatch setup, departure checks and finally cleanup. A separate
390×844 Edge context pairs as DISPATCH and signs in as the assigned driver. It
checks ordered stops, navigation href/touch target without following the external
link, real committed/lost delivery reply, coworker isolation, reload/exact retry,
second delivery and return. The allowlist adds only local5177 for this context.
No external request is allowed. Output: logs/driver-mobile-browser-report.json and
driver-mobile-{stops,confirm,pending,returned}.png. Inspect the screenshots.

## Failed-delivery extension (M5-T08d)

With the same isolated fixture and single-hub setup, plus POS5173/driver5177, run
`pnpm --filter @cassidys/test-e2e smoke:delivery-failures`. It reuses both runners:
driver failure report with lost-reply/reload recovery; required manager reason and
readiness; manager retry with lost-reply/reload recovery; another driver departing
before the old run returns; second failure/cancellation/return; unchanged payments
and totals, frozen attempt history and resolved-stop contact removal. The final
cleanup resolves any synthetic failed stop, returns runs, closes eligible shifts
and explicitly retains unpaid/unsettled shifts. Output: logs/failed-delivery-browser-report.json plus the existing
dispatch/driver screenshot names and new failure/retry/cancel images. No cash moves.

## Delivery cash extension (M5-T09b/T10)

Use a fresh bench with the same single-hub setup and POS5173/driver5177, then run
`pnpm --filter @cassidys/test-e2e smoke:cash`. It verifies actual synthetic cash
collection, change, bank/hand-in, an internal synthetic card-capture fact (no
provider), manager tip payout, accepted variance and immutable settlement.
Capture and payout each lose a committed reply and recover after reload using the
same saved key/body. Output: logs/cash-browser-report.json and cash-*.png.

Cash mode requires all fixture shifts to close; unpaid/unsettled retention is a
failure in this mode. Report cleanupShifts verifies closure after the command.
No real money/provider/hardware or production location is involved. Tests for the
shared cleanup helper are in test/dispatch-cleanup.test.ts. M5-T10-verification.md
records the accounting expectations and limits.
