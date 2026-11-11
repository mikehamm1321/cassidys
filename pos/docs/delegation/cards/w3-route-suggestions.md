# TASK CARD w3: M5-T13 delivery route suggestions

Worker id: `w3` · Worktree: `C:\Dev\cassidys-wt\w3` · Migration: none

## Objective

On the dispatch board, suggest which waiting delivery orders to send out together and in
what order to drop them, so the dispatcher can accept the suggestion with one press or
ignore it. BLUEPRINT M5-T13: "Compare candidate grouping/routes with deterministic
fixtures; dispatcher explicitly accepts; preserve existing run/assignment safety and
offline fallback; map provider Q-34."

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/BLUEPRINT.md` M5 section (search `M5-T13`), `docs/OPEN_QUESTIONS.md` `## Q-34`
- `.claude/skills/pizza-pos-domain/SKILL.md`, `.claude/skills/local-first-pos/SKILL.md`
- Dispatch today: `packages/contracts/src/dispatch.ts`, `packages/database/src/delivery/`,
  `packages/domain/src/delivery/`, `apps/api/src/routes/dispatch.ts` and tests,
  `apps/pos/src/dispatch/DispatchBoard.tsx`, the geocoding cache
  (`apps/api/src/routes/geocoding.ts`)

## You own

- `packages/domain/src/delivery/route-suggest*.ts` (new, pure) and tests with fixtures under
  `packages/domain/test/` (follow where delivery tests live)
- `packages/contracts/src/route-suggestion.ts` (new)
- `apps/api/src/routes/route-suggestions.ts` (new), `apps/api/test/route-suggestion*.test.ts`
- `apps/pos/src/dispatch/RouteSuggestions.tsx`, `apps/pos/src/api/route-suggestions.ts` (new),
  tests; in `DispatchBoard.tsx` only the lines that mount the new component
- Shared, one line each: contracts `index.ts`, domain `index.ts`, `apps/api/src/app.ts`

## Build

1. A pure, deterministic function: given the shop's position, the waiting delivery orders
   (position from the geocoding cache, time promised or time placed, ready or not) and
   settings (most orders per run, default 3; farthest two stops in one run may be apart,
   default 2 km; longest a ready order may wait for a partner, default 6 minutes), return
   suggested runs with the drop order and a one-line reason each ("same direction, 0.8 km
   apart"). Straight-line distance (haversine) only: it works with no internet and no map
   provider. An order with no known position is never grouped; it is suggested alone.
   Same input gives the same output (stable tie-breaks by order number).
2. Hand-worked fixtures: at least 12 scenarios with positions you lay out on paper and the
   expected runs worked out by hand, not by running the code: opposite directions, a
   cluster of four with a cap of three, one late order that must go alone now, unknown
   position, ties.
3. `GET /v1/dispatch/route-suggestions` (same permission as reading the dispatch board):
   computed on request from current data, nothing stored.
4. On the dispatch board: a quiet strip "Suggested: #12 → #15 → #9 (same direction)" with
   **Use** per suggestion. Use only fills the board's existing selection for a run; the
   dispatcher still picks the driver and confirms through the existing assignment call. No
   new way to assign, no change to run or assignment rules. If the suggestion call fails or
   the hub is away, the strip is simply absent and the board works as today.
5. A setting to turn suggestions off.

Out of scope: road distances, a map provider (Q-34), automatic assignment, driver app changes.

## Done when

- Fixture tests pass with hand-computed expectations; a property test: every waiting order
  appears in exactly one suggestion, no run exceeds the cap, output is independent of input
  order.
- API and board tests cover: permission, off setting, failure hides the strip, Use selects
  exactly the suggested orders and assigns nothing.
- `node scripts/dev/check-pkg.mjs contracts domain app-api app-pos` passes, and
  `pnpm test:cashier` is NOT run (the lead runs it).
- Report written.
