# The Friday rush with the screens' support reporting (S0-T09), 2026-11-16

Support step S0 has every shop screen report crashes, errors and freezes to the hub and check in
every 30 seconds (docs/specifications/SUPPORT_AGENTS.md, "S0 as built"). Rule 1 is "Never in the
way of an order". This note covers the Friday-rush release gate (pos-testing skill; BLUEPRINT
§15.3, §15.4) run with that reporting traffic beside the orders, and with one terminal flooding
the reporting routes. The harness is `tests/e2e/src/load/support-traffic.ts`, switched on with
`--support` (README "The rush with the screens' support reporting").

**Measured in a Linux container, not on the hub hardware.** The container is Ubuntu 24.04 with
an Intel Xeon at 2.10 GHz (4 threads) and 15 GB RAM. PostgreSQL 16.15 runs on the same machine,
and the load runner, the hub process and the print spooler share the 4 threads. **Other agents'
test runs were sharing the machine during some of these runs** (see "Noise" below). The shop
hub is a Windows mini-PC with different hardware, OS and disk. These runs compare the modes
with each other on one machine. The Blueprint targets apply as well, but they do not stand in
for the run on the hub PC, which the release gate still needs.

## What was run

Every run is the full rush as wave 25 defined it, with nothing reduced: seed 20261115, 250
orders, 90 shop minutes in 6 wall minutes (15×), the full fault plan (printer off, a dropped
print, a sold-out item, a 10-minute internet cut, a hub crash), then the drivers' drain and the
day close. Each run took about 15 wall minutes (rush 886 to 918 s). Each run used the
throwaway database `cassidys_e2e_load_l1` on the test server (never the dev database) and its
own hub process on a free port. From `tests/e2e`, with `TEST_DATABASE_URL` set to the test
server and `TEST_DATABASE_SUFFIX=l1`:

```sh
node --import tsx src/load/run.ts --seed 20261115 --support off
node --import tsx src/load/run.ts --seed 20261115 --support normal
node --import tsx src/load/run.ts --seed 20261115 --support flood
node --import tsx src/load/run.ts --seed 20261115 --support stop-midway
```

(`pnpm --filter @cassidys/test-e2e load -- --seed 20261115 --support <mode>` runs the same
thing.) The normal, flood and stop-midway runs compare themselves with the `off` report in
`logs/` at the time they run.

| Series | When (UTC) | Runs | Notes |
|---|---|---|---|
| 1 | 06:19–07:20 | off, normal, flood, stop-midway | flood: the rush ran to the end, then the runner crashed while summarising (a bug in the generator, fixed, see below), so it has no report. No CPU sampler. |
| 2 | 07:21–08:07 | off, normal, flood | A sampler recorded vmstat, `top` (5 s) and the load database's active sessions every second. |
| 3 | 08:08–08:15 | off, stop-midway | Stopped partway at the lead's request. No report. |

The reports are in `logs/load-report-support-<mode>-20261115.json`: off, normal and flood are
from series 2, and stop-midway is from series 1.

## Results

"Rush checks" means the rush's own 40 checks, unchanged: every order on the hub, no number
used twice, every order ended where its script leads, no order paid twice, the daily close and
the books to the cent (sales total 1,114,349 cents; books: tenders + refunds + open balances =
order totals), the journal (273 entries, 0 unbalanced), every kitchen ticket printed once, every
fault and refusal, every duplicate with one effect, no unexpected answer to an order request.
Latency figures are p50 / p95 / p99 in ms, client-side over loopback.

| | off (2) | normal (2) | flood (2) | stop-midway (1) | off (1) | normal (1) |
|---|---|---|---|---|---|---|
| Orders planned / on the hub | 250 / 250 | 250 / 250 | 250 / 250 | 250 / 250 | 250 / 250 | 250 / 250 |
| Rush checks (events, tickets, books to the cent) | 40 / 40 pass | 40 / 40 pass | 40 / 40 pass | 40 / 40 pass | 40 / 40 pass | 40 / 40 pass |
| Order create | 30 / 65 / 335 | 21 / 42 / 208 | 28 / 58 / 93 | 39 / 90 / 1039 | 26 / 61 / 374 | 45 / 271 / 741 |
| Order submit | 42 / 110 / 175 | 31 / 85 / 153 | 36 / 94 / 178 | 58 / 134 / 333 | 40 / 93 / 209 | 58 / 200 / 370 |
| Send to kitchen | 43 / 100 / 165 | 30 / 68 / 100 | 37 / 92 / 127 | 62 / 113 / 189 | 37 / 89 / 117 | 57 / 209 / 349 |
| Cross-terminal update | 49 / 105 / 146 | 34 / 72 / 105 | 45 / 97 / 145 | 71 / 119 / 146 | 44 / 96 / 122 | 66 / 191 / 373 |
| Print dispatch | 51 / 86 / 112 | 43 / 70 / 101 | 51 / 77 / 159 | 64 / 109 / 555 | 48 / 82 / 153 | 66 / 185 / 278 |
| Payment record | 36 / 76 / 268 | 22 / 39 / 62 | 31 / 59 / 72 | 41 / 87 / 1236 | 27 / 61 / 497 | 43 / 164 / 440 |
| Menu; quote (p95) | 12; 15 | 9; 10 | 11; 12 | 14; 19 | 12; 14 | 17; 22 |
| §15.3 p95 targets | all met | all met | all met | all met | all met | all met |
| Margin against the off run of its series | (baseline) | 8 / 8 within | 8 / 8 within | **5 of 8 outside** | (baseline) | **6 of 8 outside** |
| Hub event loop, highest p99 / max | 24 / 24 ms | 54 / 54 ms | 48 / 61 ms | 28 / 68 ms | 28 / 61 ms | 61 / 104 ms |
| Check-ins sent / accepted | – | 4,014 / 4,014 | 4,077 / 4,077 | 810 / 810 | – | 3,996 / 3,996 |
| Other screens' report batches sent / accepted / refused | – | 42 / 42 / 0 | 38 / 38 / 0 | 17 / 17 / 0 | – | 42 / 42 / 0 |
| Flood batches sent / accepted / refused (429) | – | – | 354,155 / 226 / 353,929 | 54,026 / 45 / 53,981 | – | – |
| Flood: incidents opened (most in any shop hour); entries on the overflow incident | – | – | 80 (20); 4,440 | 20 (20); 880 | – | – |
| Incidents at the end | 0 | 13 | 94 (incl. 1 overflow) | 30 (incl. 1 overflow) | 0 | 13 |
| support_incidents / _events / _devices / screen_check_ins rows | 0 / 0 / 0 / 0 | 13 / 41 / 29 / 9 | 94 / 138 / 106 / 9 | 30 / 39 / 34 / 9 | 0 / 0 / 0 / 0 | 13 / 41 / 29 / 9 |
| Same tables, size on disk | 32 / 40 / 8 / 24 kB | 112 / 80 / 24 / 128 kB | 192 / 136 / 64 / 128 kB | 136 / 80 / 24 / 128 kB | 32 / 40 / 8 / 24 kB | 112 / 80 / 24 / 136 kB |
| Commands resent (crash), peak outbox | 69, 11 | 68, 11 | 70, 12 | 73, 11 | 72, 11 | 70, 12 |
| Other processes' CPU (sampler) | mean 41 %; ≥ 50 % in 32 % of 5-s frames | 0 % | 0 % | not sampled | not sampled | not sampled |

Support request times (p50 / p95 / p99 / max, ms), series 2 flood: check-ins 3 / 9 / 19 / 313;
other screens' reports 10 / 30 / 32 / 32; flood requests 2 / 4 / 8 / 177 (almost all of them
429s); health 2 / 7 / 12 / 23. Normal: check-ins 3 / 7 / 11 / 261; reports 8 / 32 / 342 / 342.

### The margin, and why

The order-path measures (menu, quote, create, submit, send, update, print, payment) are each
compared with the `off` run. p50 and p95 may be at most 1.5 times the baseline or 20 ms over
it, whichever is more. p99 may be at most 2 times or 50 ms over: with about 230 samples, p99 is
the second or third worst sample. The margin is relative because this container is not the hub
and its run-to-run noise is large. The two `off` runs differ from each other by up to 20 % at
p95 and almost 2× at p99 (payment 497 against 268 ms). The 20 and 50 ms floors keep scheduler
jitter of a few ms from failing a 4 ms measure.

## Verdict per criterion

- **The rush result does not change (orders, events, tickets, books to the cent): PASS in every
  mode.** All 40 rush checks passed in all six runs with a report, flood included. The flood run
  in series 1 also played the full rush; it has no report.
- **The §15.3 p95 targets: PASS in every mode.** The highest order-path p95 in any run was
  271 ms (create, normal run 1) against a 500 ms target.
- **Order latency within the margin of the off run: PASS for normal and flood in series 2;
  FAIL for normal in series 1 and for stop-midway in series 1.** This is a finding, reported
  here as measured and not tuned away. The evidence is in "The failing runs" below.
- **The hub's event loop stays healthy; flood max under one second: PASS.** The highest max in
  any run was 104 ms (normal run 1). Under flood it was 61 ms, while the flood terminal sent
  about 390 requests a second for 15 minutes (60 GB of request bodies). The hub refuses a batch
  that does not fit before it cleans anything, and the flood's refused requests took 2 ms at
  p50.
- **The flood terminal is refused: PASS.** 353,929 of 354,155 batches got 429. 226 were
  accepted, one per shop minute: a full batch is 170,000 bytes of text, inside the
  200,000-byte budget, and a second batch in the same minute does not fit. The flood opened at
  most 20 incidents in any shop hour (80 over the 3.8 shop hours the run lasted). Every other
  accepted entry was counted on the one overflow incident (4,440 entries), and the hub's counts
  match what was accepted exactly (4,520 = 80 + 4,440). The incident tables stayed small: 94
  incidents, 138 history rows, about 0.5 MB in all.
- **Other terminals' reports are still accepted during the flood: PASS.** All 38 of their
  batches and all 4,077 check-ins were accepted (none refused), and every accepted report was
  counted exactly once on its incident. Each freeze pair was counted once, for example the POS
  freeze incident counted 4 for the 4 POS screens in normal mode.
- **No support request makes an order request fail: PASS.** There were no unexpected answers
  to order requests in any run, and the commands resent around the hub crash (68 to 73) were
  the same in every mode.
- **Reporter killed mid-rush (stop-midway): PASS on the rush checks.** The flood worker was
  terminated at shop minute 45.01, mid-request, and the normal reporters stopped at the same
  moment. The latest check-in the hub holds is from minute 44.99. The hub's counts still match
  what was accepted. Its latency margin failed; see below.

### The failing runs: what slowed, and my reading

**Normal run 1:** create p95 271 ms against 61 ms off. Submit, send, update, print and payment
p95 were all about twice the baseline. Menu and quote, the reads, stayed within the margin. The
event loop stayed healthy throughout (max 104 ms). **Stop-midway run 1:** the p95s were within
the margin, but create p99 was 1,039 ms, payment p99 1,236 ms and submit max 2,542 ms. The p50s
of send and update were just over the margin.

My reading is that machine contention caused these, not the support traffic. The evidence:

1. **The same mode passed when run again.** Normal run 2 sent the same traffic (4,014
   check-ins, 42 report batches) and was *faster* than both `off` runs on every order measure.
   Its create p95 was 42 ms against 61 and 65 ms. Flood run 2 sent about 390 support requests a
   second and was also within the margin. Measured against the series 1 `off` run instead, both
   are also within the margin, 8 of 8 each.
2. **Other agents were running on this machine.** During `off` run 2 the sampler saw another
   worker's `tsc` and vitest using a mean of 41 % CPU, and up to 189 % (of 400 %), in a third of
   all 5-second frames. During normal run 2 and flood run 2 the machine was otherwise idle (0 %
   from other processes). Series 1 had no sampler. Other agents' API test runs and type checks
   were active on the machine while it ran: their files appear around 06:45 to 07:00, and at
   07:06, during stop-midway run 1, `ps` showed two other agents' node processes at 70 to 85 %
   CPU and another test database in use.
3. **The pattern is that of a CPU-starved database, not of the hub's loop.** The writes
   (create, submit, send, payment) slowed and the cheap reads did not, and the hub's event loop
   never went above 104 ms. In series 2 the load database showed only a few lock waits (2 to 6
   samples a run) and IO waits (12 to 17), with no difference between the modes. The longest
   active statement seen was 110 to 188 ms.
4. **A check-in costs almost nothing.** It is one upsert of one row. Normal mode adds about 4.5
   of them a wall second. Each takes 3 ms at p50 and is never refused.

This is a judgement, not a proof. Series 1 has no sampler, so the contention at those exact
moments is inferred, not measured. Stop-midway was not repeated on a quiet machine (series 3
was stopped).

## What support traffic cost (series 2, quiet machine)

- Normal: no measurable cost to orders; that run was the fastest of all. Hub event-loop p99 was
  54 ms at its highest against 24 ms off. Thirteen incidents, about 350 kB across the four
  tables.
- Flood: CPU was the cost. The load run's processes used a mean of 122 % CPU against 25 % in
  normal; that figure includes the flood worker itself. Order latency did not change: every
  measure was within the margin and below the `off` run's p95s. Event-loop max was 61 ms. The
  incident tables reached about 0.5 MB.

## Clocks: the hub's limits run on the shop clock here

The card says the hub's per-minute limits "use the hub's real clock". In this harness they do
not. The load hub is given the rush's shop clock (`app.clock`, 15× the wall clock), and both
the per-device minute budget (`ReportBudget` in `apps/api/src/routes/support.ts`) and the
20-new-incidents hour (`packages/database/src/support/store.ts`) read that clock. So a "minute"
is 4 wall seconds. The traffic is scheduled in shop time to match: a check-in every 30 shop
seconds is 15 times a real screen's wall rate, like the orders. As a result the flood got 15
times as many batches accepted per wall second as a shop hub would allow, which makes this
test harsher than the shop on accepted work. The cost of refused requests does not depend on
the clock.

## Fixed on the way

The first flood run's rush completed, but the runner then crashed in the generator's summary:
`Math.max(...samples)` over more than 100,000 flood timings overflowed the call stack. The fix
replaces it with a loop (`highest`, unit-tested with 300,000 values). The hub, the rush and its
checks were not involved.

## Not covered

- **The shop hub.** These runs were in a Linux container with 4 threads. The hub is a Windows
  mini-PC, and its disk, CPU and PostgreSQL settings set the absolute numbers. The gate still
  needs this run there.
- **Real browsers and the reporter's own code.** The traffic is generated to the contract: it
  goes to the same routes with the same bodies, but it is not `packages/ui/src/support` running
  in a page. The reporter's limits on the screen side (30 a minute, back-off) are not
  exercised. The flood deliberately ignores them, as a broken or hostile screen would.
- **The freeze worker itself.** The freeze pairs are sent as the worker would send them, but no
  page actually froze.
- **The `screens` monitor check.** The worker's monitor does not run in the load hub. In
  stop-midway, all nine `screen_check_ins` rows stopped at minute 44.99, which is what that
  check would read, but no alert was raised or checked.
- **A crash flood.** The flood never sends CRASH, because a crash always opens its own incident
  by design (spec, Limits: "A crash is never set aside"). A flood of distinct crashes is not
  capped by the 20-an-hour rule.
- **Concurrency from one device.** The flood is one terminal sending one request at a time,
  with no pause between them. Parallel streams from one device were not tried. The store notes
  that "under a race the caps can be passed by the few reports in flight".
- **Stop-midway on a quiet machine,** and a third `off` run as a quiet baseline: series 3 was
  stopped before either finished.

## Quiet-machine re-run (lead, 2026-11-16 08:20–08:50 UTC)

The two latency failures above were in runs made while other work loaded the machine. With
nothing else running, the baseline (`--support off`) and the run that failed worst
(`--support stop-midway`: flood and normal traffic, all reporters killed at shop minute 45)
were run again, back to back, same seed.

| | off | stop-midway |
|---|---|---|
| Rush checks, books to the cent | 40/40 | 40/40 |
| Order create p50/p95/p99 | 23/43/2294 ms | 26/53/64 ms |
| Order submit p50/p95/p99 | 32/78/212 ms | 38/82/135 ms |
| Send to kitchen p50/p95/p99 | 31/73/135 ms | 40/80/95 ms |
| Latency within the margin of off | baseline | **8 of 8** |
| Event loop, highest p99 / max | 33/71 ms | 19/57 ms |
| Flood batches sent / accepted / 429 | none | 66,517 / 45 / 66,472 |
| Check-ins sent = accepted | none | 810 |

- **Verdict:** the latency criterion passes for stop-midway on a quiet machine, so the earlier
  failures were the shared machine, as suspected. Every support check passed.
- **Honest limit:** the baseline itself had one slow tail on order create (p99 2,294 ms with
  no support traffic at all; p95 was 43 ms), which makes the p99 margin for create loose in
  this pair. The stop-midway run's own create p99 was 64 ms, so it does not lean on that.
  This container's tail latency is noisy; the shop's hub PC is where these numbers count.

