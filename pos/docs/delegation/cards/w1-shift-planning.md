# TASK CARD w1: M9-T09a advance staff shift planning

Worker id: `w1` · Worktree: `C:\Dev\cassidys-wt\w1` · Migration: `2026111010_planned_shifts.ts`

## Objective

Managers plan next week's staff shifts in the admin app: draft, check for conflicts,
publish, and change later. Staff can read their own published shifts. BLUEPRINT M9-T09a:
"Manager drafts/publishes planned shifts, availability/conflicts and edits audited; planned
time never becomes payroll time; Q-44 supplies rules."

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/OPEN_QUESTIONS.md` section "Q-44" (search for `## Q-44`), `docs/BLUEPRINT.md` line for
  M9-T09a and the M9 section around it
- `.claude/skills/pizza-pos-domain/SKILL.md` (staff, time clock)
- The time clock as the model to copy: `packages/contracts/src/time-clock.ts`,
  `packages/database/src/staff/time-clock.ts`, `apps/api/src/routes/time-clock.ts` and its
  tests, `apps/admin/src/components/TimeClockTab.tsx`, the labor report in
  `packages/database/src/reports/` and `packages/domain/src/labor/`

## You own

- `packages/database/migrations/2026111010_planned_shifts.ts` (new)
- `packages/contracts/src/shift-plan.ts` (new)
- `packages/database/src/staff/shift-plan.ts` (new) and its tests
- `packages/domain/src/labor/shift-plan*.ts` (new; pure conflict rules) and tests
- `apps/api/src/routes/shift-plan.ts` (new) and `apps/api/test/shift-plan*.test.ts`
- `apps/admin/src/components/ShiftPlanTab.tsx`, `apps/admin/src/api/shift-plan.ts` (new) and tests
- Shared, one line each: contracts `index.ts`, database `schema.ts` and `index.ts`, domain
  `index.ts`, `apps/api/src/app.ts`, admin `App.tsx` (a "Schedule" tab)

## Build

1. Planned shifts: employee, date, start and end (local shop time, may pass midnight), an
   optional role or note, state DRAFT or PUBLISHED. A week is published as a whole; a change
   after publishing is allowed and audited (who, when, before and after).
2. Availability: per employee, times they cannot work (weekday and time range, or a single
   date). Entered by a manager.
3. Conflicts, computed by a pure function and returned by the server with the week:
   overlapping shifts for one employee, a shift inside an unavailable time, a shift for a
   deactivated employee. Conflicts warn; they do not block saving. Publishing with
   conflicts needs an explicit `acknowledgeConflicts: true`.
4. Routes under `/v1/shift-plan`: read a week, create, change and delete a shift, set
   availability, publish a week, and `GET /v1/shift-plan/mine` (the signed-in employee's own
   published shifts from today on; nobody else's). Manager routes use the permission that
   guards time clock corrections today; do not add a new permission (say in your report if
   one is warranted).
5. Admin tab: a week grid (employees down, days across), add and edit a shift, the conflict
   list, publish. Works with keyboard and at 1024 px wide.
6. **Planned time never becomes payroll time**: its own tables, no change to the time clock
   or the labor report. Add a test that the labor report and the time clock export are
   byte-for-byte the same with and without planned shifts.

Out of scope: a POS screen for staff, shift swaps, AI suggestions (M9-T11), messages.

## Done when

- Tests cover: overnight shift, overlap, unavailable time, publish with and without the
  acknowledgement, change after publish on the audit log, `mine` shows only own published
  shifts, a cashier cannot use manager routes, pressing save twice creates one shift.
- `node scripts/dev/check-pkg.mjs contracts domain database app-api app-admin` passes.
- Report written.
