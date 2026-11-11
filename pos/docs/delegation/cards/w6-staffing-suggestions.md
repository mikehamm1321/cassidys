# TASK CARD w6: M9-T11 staffing suggestions for the schedule

Worker id: `w6` · Worktree: `C:\Dev\cassidys-wt\w6` · Migration: none

## Objective

In the admin Schedule tab, show for each day of the week being planned how busy the shop
has been on that weekday, hour by hour, and how many people that suggests, next to how
many are planned. The manager reads it and decides; nothing is ever scheduled by the
system. BLUEPRINT M9-T11: "configurable constraints and explainable suggestions tested;
manager approves every published schedule; wage/availability policy remains
owner-controlled."

"AI" here means a plain, explainable calculation from the shop's own past orders. No
outside service, no model, no customer data leaves the hub.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/BLUEPRINT.md` (search `M9-T11`), `docs/OPEN_QUESTIONS.md` `## Q-44`
- Shift planning as built: `packages/contracts/src/shift-plan.ts`,
  `packages/domain/src/labor/shift-plan.ts`, `apps/api/src/routes/shift-plan.ts`,
  `apps/admin/src/components/ShiftPlanTab.tsx`
- Sales by time today: `packages/database/src/reports/sales.ts`, `dates.ts`,
  `business-day.ts`, `packages/domain/src/reports/`

## You own (the lead already placed empty seams; fill them, do not re-register them)

- `packages/contracts/src/staffing-suggestion.ts`
- `packages/domain/src/labor/staffing-suggest.ts` and tests
- `packages/database/src/reports/staffing-history.ts` and tests (read-only queries)
- `apps/api/src/routes/staffing-suggestions.ts`, `apps/api/test/staffing-suggestion*.test.ts`
- `apps/admin/src/components/StaffingSuggestions.tsx`, `apps/admin/src/api/staffing.ts` (new),
  tests; in `ShiftPlanTab.tsx` only the import and the one line that mounts your component

## Build

1. **History** (read-only): for a weekday, the number of orders sent to the kitchen per local
   hour of the business day, over the last N same weekdays that have a closed or past
   business day (N default 6). Voided and cancelled orders do not count. Uses the existing
   business-day rule; no new table.
2. **Suggestion** (pure function, deterministic): per hour, the typical load is the median
   of those days (median, so one freak day does not move it); suggested people =
   `max(minimumStaff, ceil(typical / ordersPerPersonHour))` while the shop is open, 0
   outside its hours. Settings in `locations.settings.staffing`: `ordersPerPersonHour`
   (default 8), `minimumStaff` (default 2), `weeksOfHistory` (default 6). With fewer than 3
   past days the answer says "not enough history" and suggests nothing.
3. **Explanation**: every suggested number carries its reason in words and numbers
   ("Fri 6 PM: typical 22 orders over 6 Fridays (18, 20, 22, 23, 25, 31) ÷ 8 per person = 3").
4. **Route**: `GET /v1/shift-plan/weeks/:date/staffing` with the right that reads the
   schedule: per day and hour, typical load, suggested people, planned people (from
   published and draft planned shifts covering that hour) and the difference.
5. **In the Schedule tab**: a collapsible "How busy is it usually?" panel: a small table per
   day (hour, typical orders, suggested, planned, short or over), the explanation on demand.
   It never adds, changes or publishes a shift, and has no button that does.
6. No pay rates, no wage cost, no names in suggestions: only counts.

Out of scope: writing shifts, forecasts from weather or events, per-role staffing, a
settings screen (worker w7 builds the settings tab; expose your settings in the contract
so it can be added later, and say so in your report).

## Done when

- Hand-worked fixtures for the pure function: at least 10 (median with even and odd counts,
  a freak day, closed hours, minimum staff, not enough history, a shift passing midnight
  counted in the right hours, half-covered hours).
- Tests: the route needs the right; history ignores voided orders and respects the business
  day; nothing is written anywhere by reading suggestions; the panel shows the difference
  and has no write action.
- `node scripts/dev/check-pkg.mjs contracts domain database app-api app-admin` passes.
- Report written.
