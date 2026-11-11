# TASK CARD w10: Settings tab: staffing and call-transcript sections

Worker id: `w10` · Worktree: `C:\Dev\cassidys-wt\w10` · Migration: none

## Objective

The Settings tab has one section (delivery route suggestions). Two more features keep
settings with no screen, or with a screen in the wrong place. Add their sections so a
manager finds every shop setting in one tab.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- The pattern to copy exactly: `packages/contracts/src/store-settings.ts`,
  `packages/database/src/store-settings.ts`, `apps/api/src/routes/store-settings.ts`,
  `apps/api/test/store-settings-pg.test.ts`, `apps/admin/src/components/StoreSettingsTab.tsx`,
  `apps/admin/test/store-settings.test.tsx`
- Staffing: `packages/contracts/src/staffing-suggestion.ts` (`StaffingSettingsSchema`,
  `STAFFING_SETTINGS_KEY`, defaults), `packages/database/src/reports/staffing-history.ts`
  (`staffingSettingsFrom`)

## You own

- `packages/contracts/src/store-settings.ts`, `packages/database/src/store-settings.ts`,
  `apps/api/src/routes/store-settings.ts`, `apps/api/test/store-settings*.test.ts`
- `apps/admin/src/components/StoreSettingsTab.tsx`, `apps/admin/src/api/store-settings.ts`,
  new section components under `apps/admin/src/components/settings/`, tests

## Build

1. `PUT /v1/store-settings/staffing` (TIME_MANAGE: the right that plans the schedule),
   built like the route suggestions one: idempotent per press, validated with the existing
   `StaffingSettingsSchema`, writes only its own key inside `locations.settings` under the
   row lock, audited with before and after, a no-op save writes nothing. `GET
   /v1/store-settings` returns both sections, each only to someone who has its right (a
   person with one right sees one section, not a 403 for the whole tab).
2. Section "Staffing suggestions": orders one person handles in an hour, fewest people while
   open, weeks of history; one sentence on what the Schedule tab's panel does with them.
3. Split `StoreSettingsTab` into one component per section, each saving on its own, so more
   can be added. The route suggestions section must behave exactly as it does now (its
   tests stay unchanged and pass).
4. Section "Elsewhere": plain links-by-name to where other settings live today, checked
   against the code: Loyalty (Loyalty tab), call transcripts (AI calls tab, owner only),
   website orders and website delivery (the POS order board, Web orders). Text only; do not
   move those settings.

Out of scope: any change to how staffing suggestions are computed; loyalty, transcript or
online ordering routes.

## Done when

- Tests: permission per section (TIME_MANAGE only, DELIVERY_RUN_MANAGE only, both, neither);
  each bad field refused with its name; other settings keys byte-for-byte; two saves of
  different keys at once keep both; audited once; same press twice is one change; the
  Schedule staffing route reads what was saved.
- `node scripts/dev/check-pkg.mjs contracts database app-api app-admin` passes.
- Report written.
