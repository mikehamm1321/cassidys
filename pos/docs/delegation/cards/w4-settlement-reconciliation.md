# TASK CARD w4: M6-T13 card settlement reconciliation (synthetic format)

Worker id: `w4` · Worktree: `C:\Dev\cassidys-wt\w4` · Migration: `2026111012_card_settlements.ts`

## Objective

The shop's cards are charged on standalone Echelon terminals; the POS only records "Credit"
(ADR-0014). Each night the terminals print a batch report, and days later the bank shows a
deposit. This task lets a manager enter or import what the processor says and see, per
business day, whether it agrees with what the POS recorded, with every difference listed.
BLUEPRINT M6-T13: "recorded Credit/Online, refunds, fees and deposits versus approved
Echelon/bookkeeper evidence. Hand-computed fixtures reconcile; unmatched items explicit;
actual format/sample Q-57/Q-21, no invented fee policy."

This is read-only against the POS's money records. It never changes a tender, a refund,
the ledger or a closed day.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/decisions/ADR-0014*.md`, `docs/BLUEPRINT.md` M6 section (search `M6-T13`),
  `docs/OPEN_QUESTIONS.md` `Q-57`, `Q-21`, `Q-40`
- `.claude/skills/pizza-pos-domain/SKILL.md`, `.claude/skills/pci-terminal-isolation/SKILL.md`
- The daily close: `packages/contracts/src/daily-close.ts`,
  `packages/database/src/reports/daily-close.ts` and `business-day.ts`,
  `apps/api/src/routes/business-days.ts`, `apps/api/src/routes/reports.ts`,
  `apps/admin/src/components/DailyCloseTab.tsx`; recorded refunds
  (`packages/contracts/src/tender-refund.ts`)

## You own

- `packages/database/migrations/2026111012_card_settlements.ts` (new)
- `packages/domain/src/reports/settlement*.ts` (new, pure) and tests with fixtures
- `packages/contracts/src/settlement.ts` (new)
- `packages/database/src/reports/settlements.ts` (new) and tests
- `apps/api/src/routes/settlements.ts` (new), `apps/api/test/settlement*.test.ts`
- `apps/admin/src/components/SettlementTab.tsx`, `apps/admin/src/api/settlements.ts` (new), tests
- Shared, one line each: contracts `index.ts`, database `schema.ts` and `index.ts`, domain
  `index.ts`, `apps/api/src/app.ts`, admin `App.tsx` (a "Card settlement" tab)
- You may READ the tender, refund, ledger and daily-close code; you may not change it.

## Build

1. **What the processor says**, entered by a manager for a business day: per terminal batch
   the sales count and total, refunds count and total, and optionally fees and the deposit
   (date and amount). Stored as entered, with who and when; a correction replaces the entry
   and keeps the old one (audit). No card numbers, no cardholder names: refuse any import
   row that carries a field looking like one.
2. **Import boundary**: a `SettlementSource` interface with one implementation, a plainly
   named synthetic CSV (`synthetic-batch-v1`: document the columns in the file). The real
   Echelon format is unknown (Q-57); do not guess it. Parsing is strict: a bad row refuses
   the whole file with the row number.
3. **Reconciliation** (pure function): for a business day, POS recorded Credit sales and
   Credit refunds (count and cents) against the batch totals. Result: MATCHED, or the
   differences, each explicit (count differs by n, total differs by x cents, a batch with
   no POS day, a POS day with Credit and no batch). Online card payments get their own
   line and stay empty until M8-T05 exists. Fees and deposits are shown as entered and
   compared only as "batch net of entered fees equals deposit"; when fees were not entered,
   say "not entered", never assume a rate.
4. Routes (the permission that guards the daily close today; do not add one): enter or
   import a day's batches, read a day's reconciliation, list a date range with status.
5. Admin tab: date range list with status per day, a day's detail with both sides and the
   differences, the entry form, the CSV import. Amounts in dollars and cents, typed as
   digits from the right like the POS's cash pad if a shared field exists; otherwise a
   plain decimal field parsed to cents without floats.
6. Hand-computed fixtures: at least 10 days worked out on paper (the worked numbers in a
   comment or a fixtures README): exact match, one missing sale, a refund on a later day
   than its sale, two terminals, a day closed after midnight, fees entered and not entered,
   a deposit covering two days.

Out of scope: any change to tenders, refunds, the ledger, the close, or the bookkeeper's
journal export; matching single card transactions (the POS has no card data to match on).

## Done when

- Fixture tests pass against hand-computed results; a property test: reconciliation never
  reports MATCHED when counts or cents differ.
- Tests cover: permission, card-number-like field refused, strict CSV, correction keeps
  history, business-day boundaries taken from the existing business-day code (not
  recomputed), integer cents throughout (no floats: add a lint-style test or a grep in your
  report).
- A test proves the daily close report and the ledger are unchanged by entering settlements.
- `node scripts/dev/check-pkg.mjs contracts domain database app-api app-admin` passes.
- Report written.
