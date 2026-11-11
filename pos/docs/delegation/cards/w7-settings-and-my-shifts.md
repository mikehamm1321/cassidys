# TASK CARD w7: shop settings tab, and "My shifts" on the POS

Worker id: `w7` · Worktree: `C:\Dev\cassidys-wt\w7` · Migration: none

## Objective

Two small follow-ups from wave 1, both needed before the features they belong to are usable:

A. Several features keep their settings in `locations.settings` with no screen to change
   them. Give managers one **Settings** tab in the admin, starting with route suggestions.
B. Staff can read their own published shifts only through the API. Give them a **My shifts**
   view on the POS.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- Part A: `packages/contracts/src/route-suggestion.ts` (`RouteSuggestionSettingsSchema`),
  `apps/api/src/routes/route-suggestions.ts`; how another settings change is validated and
  audited: `apps/api/src/routes/online-ordering.ts`, `apps/api/src/routes/ai-transcripts.ts`
  (settings part) and `packages/database/src/integrations/ai-transcripts.ts` (`saveSettings`)
- Part B: `apps/api/src/routes/shift-plan.ts` (`GET /v1/shift-plan/mine`),
  `packages/contracts/src/shift-plan.ts`; the POS shell and how a screen is opened from it:
  `apps/pos/src/shell/`, `apps/pos/src/App.tsx`; `.claude/skills/cassidys-ui-review/SKILL.md`

## You own (the lead already placed empty seams; fill them, do not re-register them)

- `packages/contracts/src/store-settings.ts`, `packages/database/src/store-settings.ts`,
  `apps/api/src/routes/store-settings.ts`, `apps/api/test/store-settings*.test.ts`
- `apps/admin/src/components/StoreSettingsTab.tsx`, `apps/admin/src/api/store-settings.ts`
  (new), tests
- `apps/pos/src/shifts/**` (new), `apps/pos/src/api/shift-plan.ts` (new), tests; in the POS
  shell only the lines that add the entry point and mount your screen; POS styles for your
  screen at the end of `apps/pos/src/styles.css`

## Build

A. **Settings**
1. `GET /v1/store-settings` and `PUT /v1/store-settings/route-suggestions` (a manager right
   already in use for delivery management; no new permission). The PUT validates with the
   existing `RouteSuggestionSettingsSchema`, writes only the `routeSuggestions` key inside
   `locations.settings` (in one statement or under a row lock, so two saves of different
   keys never lose each other), keeps every other key untouched, and is audited with before
   and after.
2. The shop's position: latitude and longitude typed as decimals, validated as a real place
   (ranges), shown back rounded to 5 places; plus on/off, most stops (1 to 3), farthest
   apart (shown in km, stored in meters), longest wait (minutes).
3. `StoreSettingsTab`: one section "Delivery route suggestions" with those fields, a Save
   that sends one idempotent request per press, plain validation messages, and what the
   strip on the dispatch board will do in one sentence. Built so further sections (staffing,
   loyalty) can be added as components later; do not build those.

B. **My shifts on the POS**
4. An entry in the POS shell (where the signed-in person's own things live: next to clock
   in/out if that exists) opening a full-screen view: the person's published shifts from
   today on, grouped by week, day and times in 12-hour form, "(ends next day)" for a shift
   passing midnight, role and note, and "No shifts published for you yet." when empty.
5. Works at 1024×768 with touch targets of at least 56 px and with the keyboard; closes
   with Escape and a Back button; shows a plain message and a Retry when the hub is away;
   never shows anyone else's shifts (the route already guarantees it: do not add another).
6. Read-only: no request to change a shift.

## Done when

- Tests A: permission; an invalid value is refused with the field named; saving keeps other
  settings keys byte-for-byte; two saves at once keep both; audited; pressing Save twice
  sends one key; km to meters conversion exact for 0.5, 2 and 20 km.
- Tests B: empty state, an overnight shift, grouping by week, hub away then Retry, Escape
  closes, only `GET /v1/shift-plan/mine` is ever called.
- `node scripts/dev/check-pkg.mjs contracts database app-api app-admin app-pos` passes; do
  not run `pnpm test:cashier` (the lead runs it).
- Report written, with where exactly you put the POS entry point and why.
