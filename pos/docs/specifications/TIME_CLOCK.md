# Time clock (M9-T08)

Staff clock in and out on a terminal with their PIN, and take meal and rest breaks. A
manager or the owner sees everyone's hours with flags, fixes a wrong punch with a reason,
and exports payroll. The rules below follow California defaults; the owner accepted them
on 2026-11-09 (Q-25: "Yes that is fine"). Payroll still checks the flags; they are not a
pay calculation.

| Slice | What | Status |
|---|---|---|
| M9-T08a | Rules: worked time, overtime, seventh day, meal checks (`packages/domain/src/labor/rules.ts`) | done |
| M9-T08b | Shifts and breaks on the hub; punch with a PIN | done |
| M9-T08c | Manager timesheet, fixes with a reason (audited), payroll CSV (API) | done |
| M9-T08e | Admin Time clock tab (timesheet, fix and add shifts, download payroll) | done |
| M9-T08d | POS: clock in/out and breaks from the sign-in screen | done |

## Rules (defaults)

- **Workday:** the shop's business day, 4 AM to 4 AM, so a closing shift stays on one
  day. A shift that crosses 4 AM is split there.
- **Workweek:** seven workdays from Sunday 4 AM.
- **Daily:** over 8 hours worked in a workday is overtime; over 12 is double time.
- **Weekly:** regular hours past 40 in the workweek become overtime. Daily overtime is
  not counted again.
- **Seventh day:** working all seven workdays of a workweek makes the seventh day's
  first 8 hours overtime and the rest double time.
- **Meal periods:** unpaid. The first must start by the end of the fifth hour of work
  and last at least 30 minutes; a work period of 6 hours or less may waive it with a
  signed waiver. Over 10 hours needs a second meal by the end of the tenth hour (also
  30 minutes), waivable up to 12 hours if the first was taken. Meals are checked over
  the **whole workday**: clocking out for lunch counts as the meal, and a meal punched in
  two pieces is one meal. Times are exact: a 29½-minute meal is short.
- **Rest breaks:** paid, so they count as work. They are **not checked** (10 minutes per 4
  hours is rarely punched); "no flags" does not mean rest breaks were given.

Flags tell the manager and the payroll provider what to look at; they are not a pay
calculation. A missed, late or short meal usually means a premium of one hour's pay
(Labor Code §226.7), and the flag says so. Minutes are rounded once per workday.

A summary over a range that cuts a workweek is flagged **PARTIAL_WEEK**, because its
weekly overtime and seventh day may be missing. Reports ask for whole workweeks.

## Punching (M9-T08b)

`POST /v1/time-clock/status` and `POST /v1/time-clock/punch` on a paired terminal take the
employee's PIN (and the name tapped, if any) and never start a POS session. A punch names
what it does (`CLOCK_IN`, `CLOCK_OUT`, `MEAL_START`, `REST_START`, `BREAK_END`), so a
retried request can only be refused with a clear message (409 with what to do), never
punch twice. Clocking out on a break ends the break at the same moment. One open shift per
employee and one open break per shift are enforced by the database as well as the
transaction that locks the open shift.

The PIN goes through sign-in's own checks (`AuthService.identify`): the same terminal
and employee lockouts. Unlike sign-in, a correct PIN at the time clock never resets the
terminal's wrong-PIN count (security review: otherwise four guesses, a free status check
of your own, and four more, without a trace).

Follow-ups from that review: a lockout or a deactivated account can stop someone clocking
out (the manager fix in M9-T08c covers it); sign-in itself still resets the count on a
correct PIN and has no rate limit, and a burst of parallel guesses can pass the lockout.
Both predate the time clock and belong to M10-T02.

## On the terminal (M9-T08d)

**Time clock** sits beside the Sign in heading. Type the PIN (keyboard or pad; tap your
name first if you like) and see where you stand: "Not clocked in", or "Clocked in since
10:02 AM · 3 h 12 min worked", or the break you are on. Only the punches that make sense
show: Clock in; or Start meal break, Start rest break, Clock out; or End break, Clock out.
One tap punches, a toast confirms ("Clocked in, Ana · at 10:02 AM"), and the screen goes
back to sign-in. No POS session is opened, and the screen returns to sign-in by itself
after 30 seconds untouched (the PIN is held only meanwhile). While working, no choice is
highlighted: a meal and clocking out are equally likely, and a highlighted wrong default
invites a mis-tap.

## The manager's side (M9-T08c, TIME_MANAGE: managers and the owner)

- `GET /v1/time-clock/timesheet?from&to` (business dates, at most 62 days): every active
  employee (so a missing punch shows) and anyone who worked, with shifts, hours per
  workday and the flags. Whole workweeks avoid PARTIAL_WEEK.
- `PUT /v1/time-clock/shifts/:id`: the shift as it should be (times and breaks), the
  revision seen, and a reason. The before, the after, who and why are written in the same
  transaction (`time_entry_edits`). Every punch moves the revision too, so a fix made from
  a view older than the employee's last break is refused, never drops the break.
- `POST /v1/time-clock/shifts`: a shift someone forgot to punch, with a reason. Shifts of
  one person never overlap.
- `GET /v1/time-clock/payroll.csv?from&to`: one row per person and workday, then their
  total; hours in decimals (8.50), the day's flag codes.

The admin app's **Time clock** tab (TIME_MANAGE) shows one workweek at a time (Sunday to
Saturday, so weekly overtime is complete), each person's worked, regular, overtime and
double-time hours with the flags in words, their shifts with a Fix button, Add a shift,
and Download payroll CSV. Times in the fix form are in the back-office computer's time
zone (the shop's).

Owner choice (Q-25, answered 2026-11-09: "Yes that is fine"): a manager can fix their own
shift; the edit log names them.

## Pay rates and labor % (M9-T09)

- **Pay rates** are the owner's (`PAY_RATES_MANAGE`; managers do not have it). The admin
  app's **Pay rates** tab shows each person's rate today and its history. A new rate
  starts on a chosen date, with a reason, and is never edited: earlier days keep their
  rate. A mistake is fixed by entering the right rate for the same date (the newest entry
  wins, and it changes the cost of the days it covers). 0 is allowed for someone not paid
  by the hour; at most $1,000.00. `GET /v1/staff/pay-rates`, `POST /v1/staff/:id/pay-rates`.
- **Labor %** is a section of the Reports tab, for the owner only (`PAY_RATES_MANAGE`; Q-45, owner's answer 2026-11-09: "Owner only"):
  managers see hours on the timesheet, and with daily labor dollars they could work out
  anyone's rate. Each business day's hours,
  labor cost, net sales (the same as the sales report) and labor as a share of sales.
  `GET /v1/reports/labor?from&to`, at most 62 days.
  - Labor cost is each person's hours at the rate in effect that day: regular at the
    rate, overtime at 1.5×, double time at 2×, rounded to the cent per person per day.
    Weekly overtime is worked out over whole workweeks, even when the dates asked for
    cover part of one.
  - Hours by someone with no rate are named and counted apart, never costed at $0.
  - Not included: meal and rest break premiums, tips, payroll taxes and benefits.
  - Shifts still clocked in are counted up to now and named in a notice, so a forgotten
    clock-out shows instead of quietly growing. A day with hours that have no rate is
    marked *.
  - Not covered: a shift that began before the first workweek read (an overnight shift
    across the week boundary loses its minutes past the boundary, as on the timesheet).
- **Schedule view:** the Blueprint also asks for a basic schedule view. Planning shifts
  ahead is a new feature, so it is a scope question for the owner (Q-44). The weekly
  timesheet already shows who worked when.

## Review

An independent review of the rules (2026-11-09) found six defects, all fixed with tests:
1. A meal never ended on a closed shift made the summary fail.
2. Meals were checked per shift, so clocking out for lunch hid a missed or late meal.
3. Rounding hid short and late meals.
4. Per-shift rounding drifted totals.
5. A meal punched in two pieces counted as the second meal, and the second meal's
   length was not checked.
6. Partial workweeks were silently undercounted.

Twelve planted bugs are all caught by `packages/domain/test/labor.test.ts`.

Not modelled: on-duty paid meals, split-shift premiums, reporting-time pay, and
rest-break checks.
