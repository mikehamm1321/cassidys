# Reporting audit and build plan, 2026-11-29

The owner asked for Cassidy's reporting to be compared with `Pizza_POS_Reporting_Analytics_Research.md`
(HungerRush, SpeedLine, Thrive, Toast, Restaurant365, MarginEdge, FoodTec, SelbySoft, Tenzo,
7shifts), plus a visual comparison against the 11 vendor screenshots he shared, and a plan.
**Plan approved 2026-11-29 ("orchestrate agents and go"); the owner's answers are Q-127 to Q-130 and ADR-0020.**

Sources read: `docs/specifications/REPORTS.md`, `packages/database/src/reports/*` (17 stores,
about 5,000 lines), `apps/api/src/routes/report-*.ts` and `time-clock.ts`,
`apps/admin/src/components/ReportsTab.tsx` and `reports/*`, migrations and indexes,
`docs/OPEN_QUESTIONS.md` (Q-13, Q-45, Q-59), `docs/PROGRESS.md` (M6, M9). The visual
comparison is in [REPORTING_VISUAL_BENCHMARK_2026-11-29.md](REPORTING_VISUAL_BENCHMARK_2026-11-29.md).

## 1. What already exists (checked in the code, not just the screen)

Cassidy's reporting is already deeper than the research expects. Everything below is
tested against hand arithmetic, uses integer cents, counts orders on their **business date** (4 AM
cutoff, shop time zone), and prices history from the **menu version the order was priced on**.

| Area | What is built |
|---|---|
| Sales | Gross, discounts, net, tax, fees, total, orders, average ticket, items per order; channel (counter, phone, AI phone, web) × order type; hourly; dayparts (setting, no screen); weekday × hour busy grid; day-by-day trend against the period before |
| Pizza product mix | Item × size; split pizzas as exact fractions (twelfths) with the net shared to the cent; specialty against build your own; every topping counted with extra, light and removed kept apart; menu groups; sizes |
| Discounts | By kind and label, uses, orders, discount given, average ticket with and without the coupon |
| Loss prevention | Per employee: orders, net, discounts, cancels, payments undone, refunds, No Sale presses; cancel and refund reasons; discount share of gross; the activity log |
| Kitchen | Sent → Ready median and 9-in-10, by order type and hour; pickup wait; orders missing a step counted as "not measured" |
| Delivery | Waiting for driver, on the road, door to door; promised against delivered, late list; by driver (trips, stops per trip, on time); by zone; by distance band; by hour |
| Customers | New and returning, repeat rate, top 20, lapsed regulars (names only) |
| Labor | Labor % by business day from the time clock and the **pay rate in force that day**, overtime over whole workweeks, unpriced hours flagged; staffing suggestions from history; shift planning |
| Money | Daily close (Z) with refunds, tenders, credits; tips by employee; driver settlement; bookkeeper journal (QuickBooks layout); ProfitPlus sales file |
| Every report | Date presets and any range up to 366 days; comparison with the period before; CSV with a formula guard; print layout; managers only, labor owner-only (Q-45) |

## 2. Gaps against the research

Status words: **Built**, **Partial**, **Missing**, **Needs data** (the hub doesn't record it),
**External** (needs another system), **Excluded** (an owner decision).

### P0, correctness and reliability

| # | Finding | Status | Evidence |
|---|---|---|---|
| C1 | **Sales reports don't subtract refunds.** A refunded order still counts in full in sales, summary, trend, operations net, delivery and customers; the daily close and journal do subtract them. On any day with a refund, the Reports page and the Z report disagree | Partial | `REPORTS.md` "What counts" says so; no `refund` in `sales.ts`, `summary.ts`, `trend.ts`, `delivery.ts` |
| C2 | The order filter ("not DRAFT, not CANCELLED, business date in range") is written separately in each store; one shared definition would stop drift | Partial | `sales.ts`, `summary.ts`, `trend.ts`, `delivery.ts`, `service.ts`… each build their own |
| C3 | No single test holds **every** report to the daily close and the journal for one hard day (refund, cancel after sale, customer credit, split tender, half-and-half, an order after midnight, a DST night) | Partial | Each report is held to the sales report; none to the Z report |
| C4 | Sales, operations and service reports don't run read-only like the others, and reports share the till's database pool. A 366-day report at 6 PM on a Friday uses a connection the counter needs | Partial | `setAccessMode('read only')` only in customers, delivery, summary, trend; a global `statement_timeout` exists in `db.ts` |

### P1, competitive pizza reporting

| # | Research item | Status | Notes |
|---|---|---|---|
| G1 | Labor by hour or 15 minutes against sales, sales per labor hour, orders per labor hour, labor cost per order | Missing | Labor is by day only; the time clock holds the minutes needed |
| G2 | Scheduled against actual labor | Missing | Shift plan and time clock both exist; no report puts them side by side |
| G3 | Labor by role (kitchen, counter, drivers) | Missing | Needs the role on the employee or the shift |
| G4 | Overtime projection for the current week | Missing | Overtime is worked out after the fact |
| G5 | Time-punch edit report (who changed which punch, before and after) | Partial | Edits are approved and stored; no report lists them |
| G6 | Exceptions: items changed after the kitchen got the ticket, discounts after payment, reopened orders, cancel after sale, price overrides; employee exception rates against the shop's median | Partial | Kitchen MODIFIED tickets and `OrderCancelledAfterSale` / `OrderPaymentReversed` events exist; not reported together |
| G7 | Drill down from any number to the orders behind it | Missing | No report row opens orders; order history exists in the POS |
| G8 | Same weekday last weeks, same day last year, rolling 7/30/90-day averages | Partial | Only "the period just before" |
| G9 | An overview first: the day's few KPIs and what needs attention | Missing | The page opens on a long business summary |
| G10 | Metric definitions on the screen and "last updated" time | Missing | Definitions live in `REPORTS.md` only |
| G11 | Settings screen for dayparts, late-delivery threshold, labor target | Missing | Dayparts are a settings key with no screen; 45 min is hard-coded |
| G12 | Delivery: driver idle time between runs, share of shift out on the road, kitchen-caused against driver-caused lateness | Partial | Trips and times exist; returns and the split of blame do not |

### P2, advanced (later)

| Research item | Status | Why later |
|---|---|---|
| Ingredient actual-vs-theoretical, food cost %, vendor prices | **Excluded** (Q-13: ProfitPlus keeps inventory) | See owner question R-Q1: the 104 topping weights loaded on 2026-11-28 would let the POS show **theoretical ounces used**, as a feed to ProfitPlus, without building inventory |
| Menu engineering (stars, plowhorses…) | Needs data | Needs item cost from ProfitPlus or R-Q1 |
| Sales forecasts with accuracy (MAPE, bias), weather and events | Partial | Staffing suggestions use history; add a forecast once a few months of data exist |
| Telephone: missed calls, answer time, calls to orders | External | `incoming_calls` only has a simulator source; needs the real caller-ID provider |
| Emailed and scheduled reports, threshold alerts by text | External (H-SPEND) | Needs an email or SMS service |
| Card settlement against the processor | External | Echelon terminals stand alone (ADR-0014); the Z report's Credit total is compared by hand |
| Gift cards, paid-ins and paid-outs | **Excluded** (Q-59) | |
| Multi-location, peer benchmarks | **Excluded** (M12) | One shop |
| Camera timestamp lookups for flagged orders | Missing | Worth it after G6 |
| AI-written daily notes | Missing | Only after the deterministic overview (G9) exists. AI never computes totals |

## 3. Visual comparison

See the worker's report: [REPORTING_VISUAL_BENCHMARK_2026-11-29.md](REPORTING_VISUAL_BENCHMARK_2026-11-29.md).
Its top items are folded into wave R2 below.

All 11 vendor images were seen; Cassidy's was judged from its code, not a live screen. In short,
our chart kit, change pills, money tables and CSV already match or beat the vendors. The gaps
are finish work:

- **Charts print blank.** This is a real bug, confirmed in `print.css`.
- No y-axis values, and chart tips need a hover, so they don't work on touch.
- No "updated at" time or Refresh on Reports, and no visible Print button.
- Few totals rows or sort cues.
- Labor is a table with no chart.
- No drill-down, and a long single page.

## 4. Build plan

**Status 2026-11-29:** R1 to R6 and the Food cost variance (ADR-0020) are built on branch `feat/reporting-2026-11-29`; see `docs/PROGRESS.md` (RPT). Not built: the rush load test with a long report running, and a back-office order screen for the drill-down.

Waves follow the research's order (money first) and the build loop: test first, review, document,
update PROGRESS. Money and reporting definitions (R1) stay with the lead on the strongest model
with a critical review; UI waves can use workers on their own files.

### R1, numbers that agree (P0, first)
1. **One counted-orders definition** (`reports/counted.ts`) used by every store: business date,
   not draft, not cancelled, plus **refunds and cancel-after-sale by the day they were recorded**,
   the rule the daily close already uses (C1, C2).
2. Every sales figure shows **Refunds** on its own line and **Net after refunds**. Existing
   gross, discount and net keep their meaning, so earlier numbers don't move silently.
3. **Reconciliation test** (C3): one hard business day pushed through the API, then summary = sales
   = trend = operations = daily close = journal, to the cent.
4. Report isolation (C4): every report store read-only in one snapshot; reports get their own small
   pool (two connections) and a per-query timeout, so the till's pool is never used up. Add a
   12-terminal load-test step that runs a 366-day report during the rush.

*Done when:* the reconciliation test passes, the rush test shows no added latency, and
`REPORTS.md` "What counts" no longer has the refund caveat.

### R2, one screen that reads well (P1)
1. Split the single long page into **report tabs** under one shared date and comparison bar:
   Overview · Sales · Menu · Labor (owner) · Delivery · Kitchen · Loss prevention · Customers ·
   Money & exports. The URL remembers the tab and dates.
2. **Overview** (G9): six KPI tiles (net sales, orders, average ticket, labor %, on-time
   deliveries, kitchen 9-in-10) with the change, and an "Needs a look" list from fixed rules.
3. Definitions on every metric (an ⓘ with the rule from `REPORTS.md`), "Updated 6:42 PM" and the
   existing "not measured" counts as a visible data-quality line (G10).
4. The benchmark's polish list, in its order:
   - **charts that print** (fix first; it's a bug)
   - "Updated" and Refresh
   - y-axis values and tips that open on tap
   - a Print button
   - totals rows
   - larger KPIs
   - Last week and Last month presets
   - sort cues
   - jump-bar highlight
   - bars for zones and distance
   - a live check at 1024×768 with seeded orders

   The labor chart goes in R3 and drill-down in R5.
5. Settings: dayparts, late-delivery minutes, labor target % (G11). Defaults stay as built.

*Done when:* screen tests per tab, a 1024×768 and desktop check against a throwaway hub, and a UI
review with `cassidys-ui-review`.

### R3, labor depth (P1)
1. Labor and sales by hour (15-minute option): labor $, labor %, sales per labor hour, orders per
   labor hour, labor cost per order (G1). Owner-only, as now (Q-45).
2. Scheduled against actual hours by day and person, from the shift plan and the time clock (G2).
3. Labor by role, if roles are added to shifts (G3).
4. This week's overtime so far and projected from the published plan (G4).
5. Time-punch edits report (G5).

### R4, loss prevention (P1)
1. One **Exceptions** report: changed after the kitchen got it, discount after payment, payment
   undone, cancel after sale, reopened, refunds, No Sale. Each row shows who, when, the order and a
   reason (G6).
2. Per-employee rate per 100 orders against the shop median, labelled "to review", never "theft".
3. Rules feed the Overview's "Needs a look" list.

### R5, drill-down (P1)
Every count or amount on a report opens the orders behind it (same dates and filter), and an order
opens its history. It uses the existing order history; managers only; no customer phone or address
on report screens (G7).

### R6, comparisons and the morning view (P1/P2)
1. Compare with: the period before (now), the same weekday over the last 4 weeks, the same dates
   last year when there is data; rolling 7/30-day averages on the trend (G8).
2. Delivery blame split: kitchen time against road time for each late delivery; driver time
   between runs once returns are recorded (G12, may need a "back at the shop" tap).

### Later (P2, each needs a yes or data first)
Theoretical ingredient usage (R-Q1) → menu engineering; forecast with accuracy; telephone
analytics after the real caller-ID provider; email/text summaries (H-SPEND); AI-written notes on
top of the Overview rules; camera timestamp links.

## 5. Owner questions (answered 2026-11-29: Q-127 to Q-130)

| ID | Question | Default |
|---|---|---|
| R-Q1 | Q-13 kept inventory in ProfitPlus. Should the POS still show **theoretical ounces of each topping used**, from the weights loaded on 2026-11-28, so ProfitPlus (or you) can compare against counts? It's a report only, no inventory | Not built until you say yes (H-SCOPE) | A-yes we want variance analysis in tandem with profitplus.
| R-Q2 | Refunds on the sales reports: count on the day the refund was given (as the Z report does), not the day of the order? | a-Day given |
| R-Q3 | Labor target for the Overview (the research uses 20%) | No target shown until you give one | a-26%
| R-Q4 | Late delivery: past the promised time (current Deliveries panel) or over 45 minutes door to door (current Service panel)? The Overview needs one | Past the promised time |a-over 45 minutes.
