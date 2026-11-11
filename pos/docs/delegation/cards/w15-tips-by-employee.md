# TASK CARD w15: M6-T12d tips by employee on the daily close (read-only report)

Worker id: `w15` · Worktree: `C:\Dev\cassidys-wt\w15` · Migration: none

## Objective

The daily close shows the day's money, but not who the tips belong to. Show, per business
day, the tips the POS has recorded for each employee, so the owner can pay them out and
keep the record California expects. **Read-only**: this task changes no tip, payment,
ledger row or close; it only reads what is already recorded and shows it.

On-reader tipping does not exist (ADR-0014: cards are charged on the shop's own terminals).
What the POS records today are driver tips (the driver settlement, card tips paid out to
drivers). Find every tip the POS records and report exactly those; do not invent a tip the
POS does not record, and say in your report what is not recorded at all (for example a card
tip added on the Echelon terminal for a counter order).

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/decisions/ADR-0014*.md`, `docs/OPEN_QUESTIONS.md` (`Q-10`, `Q-40`), BLUEPRINT M6
  (search `M6-T12`, `tips`)
- `.claude/skills/pizza-pos-domain/SKILL.md`
- Where tips live: `grep -n "tip" packages/database/src/schema.ts`, the driver settlement
  (`packages/database/src/delivery/`, `packages/ui/src/cash/`), the daily close
  (`packages/contracts/src/daily-close.ts`, `packages/database/src/reports/daily-close.ts`,
  `apps/admin/src/components/DailyCloseTab.tsx`), and the settlement reconciliation as the
  model of a read-only money report built by a worker
  (`packages/database/src/reports/settlements.ts`)

## You own

- `packages/contracts/src/tips-report.ts` (new), `packages/domain/src/reports/tips*.ts` (new),
  `packages/database/src/reports/tips.ts` (new), `apps/api/src/routes/tips-report.ts` (new),
  `apps/admin/src/components/TipsPanel.tsx`, `apps/admin/src/api/tips.ts` (new), tests
- One export line each at the end of the contracts, domain and database `index.ts`... **no**:
  another worker edits those files this wave. Instead import your own modules by path
  inside your packages' tests, and list in your report the three export lines and the one
  `app.register` line the lead must add. For your API tests, register your route plugin on
  the test app yourself (build the app as other tests do, then `app.register` before
  `ready()`); if that is not possible, test the store and a thin handler function directly.
- In `DailyCloseTab.tsx`: only the import and the one line mounting your panel.

## Build

1. A pure function and a read-only query: for a business day (the existing business-day
   rule, not recomputed), per employee: tips recorded (cents), by kind (cash tips declared,
   card tips), tips already paid out, and what is still owed. Integer cents throughout.
2. The totals must agree with what the daily close already shows for the same day wherever
   the two overlap; if they cannot be made to agree, throw rather than show a second
   answer, and explain in the report.
3. `GET /v1/reports/tips?date=` with the right that reads the daily close; nothing written.
4. A panel in the Daily close tab: a table per employee with a total row, and a CSV download
   built in the browser from the same numbers (no new route), named with the date.
5. No names beyond the employee's display name; no customer data.

Out of scope: recording tips, tip pooling rules, payroll, changing the close.

## Done when

- Hand-computed fixtures for the pure function (at least 8 days: no tips, one driver, two
  drivers, a payout smaller than the tips, a payout on a later day, a refund touching a
  tipped order if tips are tied to orders, a day closed after midnight).
- Tests: permission; nothing is written by reading (row counts and the close unchanged);
  agreement with the daily close; the CSV's exact text for one fixture.
- `node scripts/dev/check-pkg.mjs contracts domain database app-api app-admin` passes.
- Report written, with the list of tips the POS does not record.
