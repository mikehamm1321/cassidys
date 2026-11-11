# TASK CARD w13: Staff tab follow-ups

Worker id: `w13` · Worktree: `C:\Dev\cassidys-wt\w13` · Migration: none

## Objective

Three things left from the Staff tab: a person's name cannot be changed, the last-owner
check can be beaten by two requests at the same instant, and the row buttons are small.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `apps/api/src/auth/service.ts` (`createEmployee`, `setPin`, `deactivate`, `setRole`,
  `reactivate`, `assertOwnerFor`, `assertNotLastOwner`), `apps/api/src/routes/staff.ts`,
  `packages/database/src/staff/store.ts`, `apps/api/test/staff-manage-pg.test.ts`,
  `apps/admin/src/components/StaffTab.tsx`, `apps/admin/test/staff.test.tsx`

## You own

- `apps/api/src/routes/staff.ts`; in `apps/api/src/auth/service.ts` only the staff
  management methods named above and new ones beside them; in
  `packages/database/src/staff/store.ts` only new methods; `apps/api/test/staff-*.test.ts`
- `apps/admin/src/components/StaffTab.tsx`, `apps/admin/src/api/staff.ts`,
  `apps/admin/test/staff.test.tsx`; a `Staff` block at the end of `apps/admin/src/styles.css`

Do not change how PINs are hashed, checked, rate-limited or logged, and do not weaken
`OWNER_ONLY` (only an owner makes an owner or changes an owner's PIN, role or status).

## Build

1. **Rename:** `POST /v1/staff/:id/name` (STAFF_MANAGE, `OWNER_ONLY` applies when the person
   is an owner; you may rename yourself), trimmed, 1 to 60 characters, audited
   `STAFF_RENAMED` with the old and new name in the details. In the tab: a **Rename** action.
2. **The last-owner rule without a gap:** deactivate and role change must check and write
   in one transaction that locks the location's active owner rows (or the location row)
   first, so two owners demoting or deactivating each other at the same moment cannot leave
   the shop with none. Write the failing test first: two requests started together against
   PostgreSQL on separate connections, repeated enough times to be meaningful; exactly one
   succeeds, one gets `LAST_OWNER`, and one active owner remains.
3. **Touch size:** the Staff tab's row actions at least 44 px high with 8 px between them,
   without changing other tabs.

Out of scope: permissions per role, pay rates, the POS.

## Done when

- Tests for 1 (permission, owner-only, length limits, audit row, a PIN never involved),
  2 (the race, as above) and that every existing staff test still passes unchanged.
- `node scripts/dev/check-pkg.mjs database app-api app-admin` passes.
- Report written.
