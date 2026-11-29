# Labor reports (R3, labor depth)

The daily labor % report (`GET /v1/reports/labor`, [TIME_CLOCK.md](TIME_CLOCK.md) "Pay rates and
labor %") shows labor by business day only. Wave R3 of the
[reporting audit](../audits/REPORTING_AUDIT_2026-11-29.md) adds four reports, hub side only
(endpoints, store, contracts, tests). The screens come in a later wave.

| Gap | Report | Who | Money |
|---|---|---|---|
| G1 | `GET /v1/reports/labor/hourly?from&to&step=60\|15` | owner (`PAY_RATES_MANAGE`) | yes |
| G2 | `GET /v1/reports/labor/schedule?from&to` | managers (`TIME_MANAGE`) | no, minutes only |
| G4 | `GET /v1/reports/labor/overtime?week=YYYY-MM-DD` | managers (`TIME_MANAGE`) | no, minutes only |
| G5 | `GET /v1/reports/time-edits?from&to` | managers (`TIME_MANAGE`) | no |

G3 (labor by role) waits for a role on the employee or the shift.

Code: contracts `packages/contracts/src/report-labor.ts`; pure rules
`packages/domain/src/time/labor-hourly.ts`; store `packages/database/src/reports/labor-detail.ts`;
routes `apps/api/src/routes/report-labor.ts`.

## Shared rules

- Dates are **business dates** (the shop's 4 AM cutoff, shop time zone), at most **62 days**, as
  the daily labor report and the timesheet. A backwards or longer range is a 400
  (`REPORT_RANGE_INVALID`).
- Each report is read in **one repeatable-read, read-only snapshot**, so its parts agree, and
  writes nothing (no audit row, no idempotency key).
- Counting is the time clock's own (`laborSummary`): worked time is clock-in to clock-out less
  meal breaks (rest breaks are paid work), a shift crossing the 4 AM cutoff is split there, an
  open shift is counted up to now, minutes are rounded once per person per workday.
- The policy is the one `/reports/labor` builds: California defaults, the shop's time zone and
  its business-day cutoff.
- Money is integer cents, shares basis points, times whole minutes. **A ratio whose denominator
  is 0 is null, never 0.**
- Every table is also CSV at `<report>/<table>.csv` with the same query and permission: money in
  dollars, hours in decimals (8.50, negative for fewer worked than planned), shares in percent,
  times in shop time, a null ratio as an empty cell, text guarded against spreadsheet formulas.

## Labor against sales by hour (G1, owner only)

`GET /v1/reports/labor/hourly?from&to&step=60|15` (default 60). CSV: `labor/hourly/slots.csv`.

Owner only, as the daily report (Q-45, "Owner only"): with labor dollars per hour and the hours on
the timesheet, a manager could work out anyone's rate.

One row per hour (24) or quarter-hour (96) of the shop's day, from the cutoff (04:00) round to
03:00 or 03:45, each **added up over every date in the range**, zeros included:

- `workedMinutes`, `laborCents`, `unpricedMinutes` (worked by someone with no pay rate that day,
  not costed);
- `netSalesCents` and `orders`: the daily report's net sales (sent orders of those business
  dates, not drafts, not cancelled; after discounts, before tax and fees), placed by **when each
  order was sent** (its first `OrderSubmitted` event, shop wall clock), as the sales report's
  hourly table;
- `laborBps` (labor ÷ net sales; null when net sales are not positive), `salesPerLaborHourCents`
  (net × 60 ÷ worked minutes), `ordersPerLaborHourHundredths` (orders × 6000 ÷ worked minutes;
  267 = 2.67), `laborCentsPerOrder` (labor ÷ orders); each rounded half up.

Also: `untimed` (counted orders with no send record: no row to go in, but in the totals),
`totals` (same fields), `missingRates`, `openShifts`, `laborTargetBps` and the `rule` and
`excludes` sentences.

**Labor target.** `laborTargetBps` is read from `locations.settings.reportTargets.laborTargetBps`
(a whole number 0 to 10000); anything else gives the default **2600, 26 %** (Q-129).

### Where a day's pay goes (the overtime rule)

1. Each person's minutes and pay for a workday are exactly the daily report's: `laborSummary`
   over **whole workweeks** (weekly overtime and the seventh day need them), then
   `dayPayCents` at the **rate in effect that day**: regular at the rate, overtime at 1.5×,
   double time at 2×, rounded to the cent per person per day.
2. That day's rounded minutes, and that day's whole pay, are each **spread over the slots the
   person worked that day in proportion to the exact time worked in each**, by largest
   remainder (ties to the earlier slot), so they add back to the day exactly.

So overtime is **spread pro rata** across the day's worked minutes, not pinned to the last hours
of the shift: weekly overtime has no clock time of its own (Friday is overtime because of
Monday to Thursday), and the daily figure must still add up to the cent. Example: a 10-hour day at
$20.00 (8 regular, 2 overtime) costs $220.00, so each of its ten hours carries $22.00.

**Totals equal `/reports/labor` for the same dates, to the cent** (worked minutes, labor cents,
unpriced minutes, net sales, labor %), at either step. The API test holds them together.

### Daylight saving

Slots are the shop's wall clock. On the fall-back night both passes of 1 AM go in the 1 AM slot
(it can hold more than 60 minutes per person); on the spring-forward night the 2 AM slot is
empty. Spans are cut at each UTC quarter-hour, which is a local quarter-hour in every time zone in
use.

## Planned against clocked (G2, managers)

`GET /v1/reports/labor/schedule?from&to`. CSV: `labor/schedule/people.csv`, `days.csv`.

One row per business day and person with planned or clocked time:

- `plannedMinutes`: **published** planned shifts only (drafts are not a plan staff have seen;
  deleted shifts are gone). A planned shift is turned into instants in the shop's time zone (so a
  shift across a daylight-saving change lasts the time it really would), overlapping plans of one
  person count once, and it is split at the cutoff like worked time: a shift planned 10 PM to
  5 AM is 6 hours on its first business day and 1 hour on the next.
- `workedMinutes`: the time clock's worked minutes that business day.
- `differenceMinutes` = worked − planned.
- `status`: `PLANNED_AND_WORKED`; `UNPLANNED` (worked, nothing published); `NOT_CLOCKED_IN`
  (planned, the planned start has passed, nothing clocked that day); `UPCOMING` (planned and
  still ahead).

A plan has no meal breaks, so a planned 8-hour shift worked with a 30-minute meal shows −30.
Shifts are read from the workday before `from` (so one that crossed the cutoff into it counts),
planned shifts from the date before `from` to the date after `to` (one planned to start at 2 AM
belongs to the business day before). `days` lists every date; `totals` adds the counts of
unplanned and not-clocked-in rows. Minutes only: managers already see hours on the timesheet.

## This week's overtime (G4, managers)

`GET /v1/reports/labor/overtime?week=YYYY-MM-DD` (any date in the workweek). CSV:
`labor/overtime/people.csv`.

For the workweek holding the date (Sunday 4 AM to Sunday 4 AM), everyone active plus anyone who
worked or is planned that week:

- `soFar`: worked, regular, overtime and double time minutes up to now (an open shift to now),
  split as payroll would split them over the whole week;
- `plannedRemainingMinutes` and `projected`: `soFar` plus the **published plan's time still
  ahead**, split again over the whole week (daily, weekly and seventh-day rules). A planned shift
  not started yet counts whole; one under way counts from now to its planned end **only while
  the person is clocked in** (someone who left early is not projected back); overlapping plans
  count once; a plan's part past the week's end belongs to the next week.

Planned time has no meal breaks, so a projection errs high, which is the safe side for an
overtime warning. Shifts are read as the daily report reads a week (clock-ins inside it), so a
shift that began before the week's first cutoff is not counted (as in `TIME_CLOCK.md`). Hours
only, no money.

## Time-punch edits (G5, managers)

`GET /v1/reports/time-edits?from&to`. CSV: `time-edits/edits.csv`.

Every manager edit in `time_entry_edits` saved in the business days `from` to `to` (by when it was
saved), newest first: whose shift, `kind` (`ADDED` for a forgotten shift, `CHANGED` for a fix),
who asked (`requestedBy`), who approved (`approvedBy`), when, the punch before (null when added)
and after (clock-in, clock-out, breaks), and the reason.

Today a manager's fix is saved at once, so the person who asked is the person who approved, and
every row is `APPROVED`. A fix that was refused (a stale revision, an overlap, a time in the
future) was never stored, so it cannot be listed; `REFUSED` is reserved in the contract for a
request-and-approve flow. Recording refusals needs a migration (open question for the owner).

## Not covered

Labor by role (G3); meal and rest break premiums, tips, payroll taxes and benefits (as the daily
report); the screens.
