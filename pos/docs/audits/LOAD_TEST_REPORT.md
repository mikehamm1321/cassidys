# Load test report: the Friday-rush release gate (M10-T06)

**Measured on a development PC, not the hub hardware.** AMD Ryzen 7 7700X 8-Core Processor
(16 threads), 31 GB RAM, Windows 11 Home, PostgreSQL on the same PC, other workers' test runs
sharing it. **The release gate still needs this run on the shop's hub PC** (pos-testing skill;
quality review 2026-11-15, backlog item 1).

Run 2026-11-15 at commit `e84ea54` plus the uncommitted load-test rewrite (worker w97). Numbers
are measured, from `logs/load-report-<seed>.json`. Previous report: 2026-11-09, 147 pickup-only
orders (`git show e84ea54:docs/audits/LOAD_TEST_REPORT.md`).

## Update, 2026-11-23: run again after the owner's answers, with the 5x peak

**Measured on a cloud development machine, smaller than any PC the shop would use** (Intel
Xeon 2.1 GHz, 4 threads, 16 GB, Linux; the hub, PostgreSQL, the print service and the load
generator sharing those 4 threads). Branch `integration/2026-11` at `94090ee` plus the fix
described below. The release gate still needs these runs on the shop's hub PC.

**Result: both PASS, after one product fault the rush found was fixed.**

| Run | Result | Orders | Wall time |
|---|---|---|---|
| Friday rush, seed 20261115, first run | **FAIL, 1 of 40 checks** (below) | 250 of 250 on the hub | 914 s |
| Friday rush, seed 20261115, after the fix | PASS, 40 of 40 | 250 of 250 | 879 s |
| 5x peak, 12 terminals, seed 20261109 | PASS | 173 of 173 | 600 s |

### What the first run found (risk R-99, fixed)

Order #71 was two sodas: nothing for the kitchen to make, so by the owner's rule of
2026-11-22 (Q-78) it was Ready when sent and had no kitchen ticket. A cashier then added
garlic bread. The kitchen never got a ticket for it; the order was paid, picked up and
completed. The routing rule "a change to an order with no ticket is not routed" dated from
when every sent order had a ticket. Fixed in `routeProduction` with a test that failed first
(`kitchen-front-only-pg.test.ts`); the second run has a ticket at both stations for all 227
orders with kitchen food.

The check itself was also out of date: it wanted a ticket for every sent order, and 20 orders
of drinks, salads or sides alone rightly have none. It now reads "every order sent with
something for the kitchen to make has a ticket at every station" and counts the others.

### Friday rush, second run (250 orders, 3 terminals, 90 shop minutes in 6)

All 40 checks pass. Money, to the cent: sales total 1,103,026 = sum of order totals; tenders
1,101,831 (cash 522,078, credit 579,753, the same as the 2026-11-15 run of this seed); refunds
given back 5,289; money taken ahead for tomorrow's two orders 4,094 (they now count on the day
they are made, Q-79, which is why the sales total is lower than on 2026-11-15); 273 journal
entries, none unbalanced; three driver shifts settled with no variance; the day closed once.
Printing: 253 paper tickets, none lost or doubled. Faults: printer off (11 sends refused), one
dropped print checked by the manager, the hub killed and restarted with two orders held and
sent again, the internet cut; 9 commands sent twice had one effect each.

| Measure | Samples | p50 | p95 | p99 | Max | Target (p95) | Result |
|---|---|---|---|---|---|---|---|
| Menu (GET /v1/menu) | 226 | 7 ms | 10 ms | 22 ms | 133 ms | < 150 ms | pass |
| Quote (POST /v1/orders/quote) | 228 | 7 ms | 12 ms | 26 ms | 79 ms | < 100 ms | pass |
| Order create | 230 | 28 ms | 62 ms | 1396 ms | 1632 ms | < 500 ms | pass |
| Order submit | 248 | 43 ms | 105 ms | 1160 ms | 1389 ms | < 500 ms | pass |
| Send to kitchen | 241 | 48 ms | 101 ms | 149 ms | 178 ms | < 500 ms | pass |
| Cross-terminal update (WebSocket) | 241 | 53 ms | 107 ms | 139 ms | 192 ms | < 300 ms | pass |
| Ticket print dispatch (job to printer) | 245 | 56 ms | 414 ms | 13271 ms | 14497 ms | < 2000 ms | pass |
| Payment record (POST /v1/tenders) | 214 | 31 ms | 87 ms | 1419 ms | 2155 ms | none set | recorded |
| Kitchen screen read | 413 | 22 ms | 31 ms | 42 ms | 52 ms | none set | recorded |
| Open-orders list (GET /v1/orders) | 638 | 24 ms | 41 ms | 56 ms | 1097 ms | none set | recorded |

Read with care. Every p95 is two to five times the 2026-11-15 figure, on a machine with a
quarter of the threads; every target is still met. The long tails are new and were not traced
to a cause: create, submit and payment each have a few answers over a second (p99 1.2 to 1.4
s), and a few tickets took 13 to 14 seconds to reach the printer in both runs of this day
(p95 414 ms). They may be the machine (four threads shared by everything) or the hub; only a
run on the hub PC can say. Peak pending outbox 13; hub memory 319 MB at the end.

### 5x peak (750 orders an hour asked, 12 terminals, every terminal at once every 2 minutes)

`pnpm --filter @cassidys/test-e2e load:peak` (`tests/e2e/src/load/peak.ts`): the first phase
of the 2026-11-09 test, kept as its own runner when `run.ts` became the full rush. Each order
is priced twice, created for a customer on file (Q-67), submitted and sent to the kitchen;
a thirteenth terminal times the update another terminal sees. 173 orders in 600 s (1,038 an
hour): all 173 on the hub, no number used twice, no failed request, 164 kitchen tickets
expected and 164 printed, none twice (the other 9 orders were drinks, salads or sides only).

| Measure | Samples | p50 | p95 | p99 | Max | 2026-11-09 p50 / p95 / max | Target (p95) | Result |
|---|---|---|---|---|---|---|---|---|
| Menu (GET /v1/menu) | 173 | 8 ms | 122 ms | 173 ms | 196 ms | 3 / 35 / 41 ms | < 150 ms | pass |
| Quote (POST /v1/orders/quote) | 346 | 8 ms | 63 ms | 140 ms | 213 ms | 3 / 15 / 22 ms | < 100 ms | pass |
| Order create | 173 | 25 ms | 321 ms | 358 ms | 364 ms | 14 / 63 / 69 ms | < 500 ms | pass |
| Order submit | 173 | 39 ms | 224 ms | 247 ms | 253 ms | 19 / 127 / 155 ms | < 500 ms | pass |
| Send to kitchen | 173 | 39 ms | 161 ms | 191 ms | 192 ms | 20 / 35 / 43 ms | < 500 ms | pass |
| Cross-terminal update (WebSocket) | 173 | 43 ms | 180 ms | 210 ms | 210 ms | 23 / 45 / 49 ms | < 300 ms | pass |
| Ticket print dispatch (job to printer) | 164 | 173 ms | 401 ms | 540 ms | 547 ms | 161 / 278 / 288 ms | < 2000 ms | pass |

The narrowest margin is the menu read in a burst: 122 ms against 150 ms, on 4 threads.

What this run does not say: anything about the hub PC, real printers, six real terminals on
the shop network, or browsers (the terminals are driven through the API). One run each; the
rush was not repeated with a second seed this time.

The sections below are the 2026-11-15 report, unchanged except for the 5x line under "Left out".

## Result: PASS in three runs, 40 checks each

| Run | Seed | Checks failed | Orders on the hub | Wall time of the rush |
|---|---|---|---|---|
| 1 | 20261115 | 0 of 40 | 250 of 250 | 922 s |
| 2 | 424242 | 0 of 40 | 250 of 250 | 864 s |
| 3 | 20261115 (replay of run 1) | 0 of 40 | 250 of 250 | 914 s |

Replay of seed 20261115 (runs 1 and 3): the same plan, the same count of every outcome (orders by type and state, payment rows by tender, undos, corrections, refunds, runs, deliveries, bumps, retried prints, manager PINs), and **daily-close totals identical to the cent**. Only the number of commands resent differed (67 and 68: how many polls fell inside the crash).

No product fault was found. The faults found during the work were in the load script and are
fixed (listed at the end).

## What runs

`tests/e2e/src/load`. Its own hub process (the real `apps/api` app) on a free port, on its own
database `cassidys_e2e_load_<TEST_DATABASE_SUFFIX>`, never port 4000 or the dev database. The
hub is given a shop clock (its injected `Clock`) that runs 15 times faster than the wall clock:
90 shop minutes of ordering in 6 wall minutes, on a Friday from 15:30 Pacific (the next Friday
ahead of the wall clock; the database stamps some rows, the outbox among them, with its own
`now()`, and a hub clock behind it would never see them as due). The real print spooler and
cash-drawer worker from `services/hardware` run in the runner process (a hub crash does not stop
them, as on the shop PC) and send to a fake printer. The hub's real ordering-service client talks
to a fake service on loopback; addresses go through a fake lookup. Every step goes over HTTP and
the WebSocket, as the apps do. The plan comes from one seed (`plan.ts`); afterwards the day is
closed and `books.ts` holds the hub's books against what the runner did and was told.

## The mix (seed 20261115; seed 424242 in brackets)

- **250 orders** from 3 counter terminals at once, interleaved; 10 website orders, 10 phone-agent
  orders (both through their real paths, sent by a cashier). Pickup 117 (115), delivery 90
  (81), dine-in 43 (54).
- Pizzas: 69 orders with a half-and-half pizza, 39 with two specialties on halves, specialties
  with a topping removed, extra cheese; 8 lunch specials (combo, before 16:00); 12 coupons.
- Scheduled: 6 for later that evening (the hub fired them itself), 2 for the next day (left open).
- Payments (Cash or Credit recorded, ADR-0014): cash with change 45, exact cash 20, credit 121,
  split credit and cash 5, two credits 3, cash undone (manager PIN) then credit 3, credit corrected
  to cash 3, part refund 2, full refund 1, paid later at pickup (most counter orders), driver cash 42.
- Cancels: a draft discarded 1, before payment 3 (manager PIN), after payment 2 (money returned),
  a failed delivery 1. Edits after Send 10 and voids after Send 3 (manager PIN each); two
  terminals editing one order 2. 3 no-sales (one by a cashier with a manager PIN).
- Delivery: 3 drivers with open shifts and banks, automatic assignment, 55 runs started and
  returned, 88 delivered, 1 failed (cancelled by the manager), 41 cash collections, every shift
  handed in, settled and closed.
- Kitchen: a cook bumps every ticket on the kitchen screen (243), reads each changed ticket first,
  1 recall, then marks the order ready; the make line prints on paper.
- Faults, in shop minutes: 20 to 23.5 the printer off (59 sends refused; 11 tickets went FAILED
  and the manager retried them); 30 a connection dropped after the bytes went out (the job went
  UNKNOWN, never resent; the manager checked it as printed); 40 wings sold out (86): one order
  rung before is refused at Send, two after are refused when rung up; 75 back. 45 to 55 the
  internet cut (address lookups and the website service unreachable; website orders waited,
  40 polls dropped). 60 the hub process killed outright and restarted (3 s): two orders rung up
  inside the gap were held and sent again with the same key, and 64 commands in all (mostly
  screen refreshes) got no answer and were sent again. Duplicates with one key: 2 creates, 2 Sends, 3 payments sent twice at once, 2 bumps.

## Checks (each one fails the run)

All passed in every run. Orders and events: every order placed is on the hub; no number used
twice; every order ended where its script leads; every order in a legal state in both machines
and a legal pair (completed means settled; cancelled holds no money; nothing left open except the
two for tomorrow); no order paid twice (one payment row per payment taken, never more than the
total, exactly the total when completed); cash handed over minus change equals the amount.
Daily close, in integer cents: orders sold; sales total = sum of order totals (1,114,349); tax =
sum of per-order tax (96,644); fees, discounts, gross; net = gross - discounts; total = net + tax
+ fees; voided orders (6). **Books balance: sum of order totals = tenders (1,101,831) + refunds
given back (5,289) + open balances (7,229).** Cash taken = what the counter and drivers recorded
(522,078); credit (579,753); counter cash (324,733) and driver cash (197,345) apart; money given
back per tender; no other tender and no tips (none can be recorded); **cash expected in the
drawers = opening + counter cash - banks + hand-ins (542,078)**; banks and hand-ins; no-sales
counted, no money moved. Driver settlements net to zero (hand-in = bank + collections, no
variance, shifts closed). **Ledger: 273 journal entries, 0 unbalanced, net 0.** Printing: every
kitchen ticket has exactly one job, printed once, or uncertain and checked; a scheduled order
prints its one paper ticket ahead and nothing more when it is made (SCHEDULED_ORDERS.md); every
order sent has a ticket at both stations. The faults happened; the refusals the rules require
happened; every duplicate had one effect; the second terminal was told the order changed and both
edits stand; every website order was answered once, accepted, with the hub's total; the day
closed once, a replay of the close answered the same, a second close was refused; no unexpected
answer from the hub; every scripted step did what the rules say.

## Performance against 2026-11-09 (run 1)

| Measure | Samples | p50 | p95 | p99 | Max | 2026-11-09 p50 / p95 / max | Target (p95) | Result |
|---|---|---|---|---|---|---|---|---|
| Menu (GET /v1/menu) | 226 | 3 ms | 4 ms | 4 ms | 5 ms | 3 / 4 / 9 ms | < 150 ms | pass |
| Quote (POST /v1/orders/quote) | 228 | 3 ms | 4 ms | 5 ms | 15 ms | 2 / 3 / 10 ms | < 100 ms | pass |
| Order create | 230 | 18 ms | 27 ms | 37 ms | 56 ms | 12 / 15 / 30 ms | < 500 ms | pass |
| Order submit | 249 | 20 ms | 28 ms | 46 ms | 55 ms | 18 / 20 / 31 ms | < 500 ms | pass |
| Send to kitchen | 241 | 23 ms | 26 ms | 34 ms | 42 ms | 19 / 21 / 39 ms | < 500 ms | pass |
| Cross-terminal update (WebSocket) | 241 | 27 ms | 30 ms | 37 ms | 46 ms | 22 / 24 / 48 ms | < 300 ms | pass |
| Ticket print dispatch (job to printer) | 255 | 43 ms | 67 ms | 94 ms | 103 ms | 151 / 273 / 287 ms | < 2000 ms | pass |
| Payment record (POST /v1/tenders) | 214 | 22 ms | 27 ms | 35 ms | 37 ms | not measured | none set | recorded |
| Kitchen screen read | 442 | 12 ms | 16 ms | 32 ms | 321 ms | not measured | none set | recorded |
| Open-orders list (GET /v1/orders) | 674 | 5 ms | 9 ms | 15 ms | 29 ms | not measured | none set | recorded |

Peak pending outbox 11 events; hub memory at the end 215 MB resident (78 MB heap); 22,069
requests; wall time of the rush 922 s (6 minutes of ordering; the rest is the deliveries
draining, see below). Run 2 p95s: menu 4, quote 4, create 29, submit 30, send 27, update 32, print 65 ms. Run 3 p95s: menu 4, quote 3, create 27, submit 28, send 26, update 32, print 66 ms.

Read with care: the BLUEPRINT §15.3 targets are kept; payment, kitchen-screen and open-orders
times have no target and are recorded only. Times are client-side over loopback, after the
command's first answer (a resend after the crash is not timed). This run is busier than
2026-11-09 (2,500 orders an hour of wall time against 1,470, with delivery, payments and faults).
Print dispatch is not like for like: the spooler here polls every 40 ms in the runner, and the
time is taken from shop-clock stamps divided by 15, first-try jobs only. Each run has one
kitchen-screen read near 320 ms (the cause was not traced; p99 is 32 ms).

## Observed, not a check

- Deliveries outran three drivers: about 88 deliveries in 90 minutes left ready food waiting,
  and the last ones went out well after the last order (the 922 s above). Promised times were
  not checked. How many drivers a Friday needs is the shop's call; the planner and settlement
  behaved correctly throughout.
- For test suites: a fake hub clock behind the database's clock stops the outbox (rows default
  `available_at` to the database's `now()`). The shop hub has one clock, so this is not a product
  fault; this run keeps its clock ahead for that reason.

## Left out, and why

- **The hub PC.** Not available to this run; the gate needs it there.
- **The 5x peak phase (12 terminals)** was not rerun on 2026-11-15. It was on 2026-11-23 (above).
- **The browser apps.** No browser in this run: the POS's on-terminal queue, the kitchen screen and
  the driver page are driven through their API; the runner resends with the same key as the POS
  queue does. A reboot of a terminal with the hub down is not covered (backlog item 3).
- **Order texts** (no message provider in this run), **card processing** (none, ADR-0014) and
  **tips** (Cash and Credit records have none).
- **A database crash or power loss** (traceability S2): only the hub process is killed.
- Real address lookups and the real ordering service: fakes on loopback.

## Script faults found and fixed during this work (not product faults)

Adding to a sent order needs a manager (`ORDER_EDIT_SENT`, Q-73), which the first script missed;
voiding one item of a lunch special is refused (`COMBO_INVALID`, on a draft as well); a scheduled
order's paper is its SCHEDULED_PAPER ticket; a sold-out item is refused when the order is rung
up; the lunch and coupon picks could choose one order twice; and the crash at first hit only
reads, so two orders are now rung up inside the gap and the check fails without a held write.

## Rerun

```
export TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test
export TEST_DATABASE_SUFFIX=<worktree id>
pnpm --filter @cassidys/test-e2e load -- --seed 20261115            # about 16 minutes
pnpm --filter @cassidys/test-e2e load -- --seed 424242
pnpm --filter @cassidys/test-e2e exec node --import tsx src/load/compare.ts ../../logs/<a>.json ../../logs/<b>.json
```

Options: `--real-minutes` (6), `--minutes` (90 shop minutes), `--orders` (250). The seed is
printed first; the same seed plays the same plan. Exit code 1 on any failed check.
