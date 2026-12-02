# Wave 15: edit recipes and ingredient amounts in the back office (w51)

Read `docs/delegation/WORKER_BRIEF.md` first, then this card. Work only in your worktree
`C:\Dev\cassidys-wt\w51`, never in `C:\Dev\cassidys-pos`.

Tier: 4 Opus (a new write route with permissions and an audit entry, concurrent saves, and
what it stores prints on every kitchen ticket).

## The owner's request (2026-11-13)

Looking at the back office menu editor (Items & sizes, the "Specialty recipe: toppings
included in the price" chips): "there needs to be a way to edit the recipes and ingredient
amounts".

## What exists (read these, search before reading whole files)

- `docs/specifications/RECIPE_PORTIONS.md`: the ounces of each ingredient per pizza and size
  live in the hub table `recipe_portions` (location, recipe key, ingredient key, size key,
  position, thousandths of an ounce). Today the only way in is
  `pnpm hub:setup recipes --file <csv>`, which replaces every row of the location.
- `packages/contracts/src/recipe-portions.ts` (`RecipePortionRowSchema`, `BYO_RECIPE_KEY`,
  `BYO_BASE_INGREDIENTS`), `packages/database/src/production/recipe-portions.ts`
  (`loadRecipeTable`, the loader), migration `2026111101_recipe_portions.ts`.
- Which toppings a specialty includes (the chips in the screenshot) is part of the menu draft
  and is already editable in `apps/admin/src/components/sections/ItemsSection.tsx`. It goes
  live when the menu is published. The ounces are a separate table and are not in the draft.
- `apps/api/src/routes/admin-menu.ts`: the menu routes and their permissions (`MENU_VIEW`,
  `MENU_EDIT`), a neighbour to follow for auth, idempotency and audit.

## Build (tests first)

1. **Contract** (new file `packages/contracts/src/recipe-admin.ts`, exported from the index):
   - `GET /v1/admin/recipes` (MENU_VIEW): every recipe of the location as
     `{ recipes: [{ recipeKey, version, rows: RecipePortionRow[] }] }`.
   - `PUT /v1/admin/recipes/:recipeKey` (MENU_EDIT, Idempotency-Key): body
     `{ expectedVersion, ingredients: [{ ingredientKey, amounts: { <sizeKey>: milliOunces } }] }`
     in display order. It replaces that one recipe's rows in one transaction and answers the
     recipe as stored. An empty `ingredients` list removes the recipe's amounts.
   - Amounts are integer thousandths of an ounce, 1 to 999,000; no floats on the wire. A
     blank size is simply absent. Strict schemas: unknown fields refused.
2. **Concurrency.** Two managers saving the same recipe must not silently overwrite each
   other: `version` is a value the hub derives from the stored rows (for example a hash of
   them, or a counter column if you add an additive migration; choose the simpler one that is
   correct under two saves at once and say which). A stale `expectedVersion` is 409
   `RECIPE_VERSION_CONFLICT`. Take a per-recipe lock in the transaction.
3. **Validation on the hub** against the latest published menu: `recipeKey` is `byo` or the
   id of an item on the menu; each `sizeKey` is one of that item's sizes (`regular` for a
   single-size item; any pizza size for `byo`); `ingredientKey` is a modifier id on the menu
   or a plain base name (letters, digits, spaces, at most 60 characters: Dough, Pizza Sauce,
   Cheese exist today); no ingredient twice. Refusals name the row and the reason in plain
   words.
4. **Audit.** Each save writes one audit entry (who, which recipe, how many ingredients before
   and after) through the existing audit path; find how `admin-menu.ts` or a neighbour does it.
5. **Back office screen.** In the menu editor's left list add **Recipes** (after Items &
   sizes). For the chosen pizza (and "Build your own" for `byo`) show one table: a row per
   ingredient in recipe order, a column per size of that item, each cell an ounces box
   (typed as `3`, `.75`, `10.5`; shown with up to two decimals; converted to thousandths
   exactly, never through binary floating point). Add an ingredient (pick from the menu's
   toppings, or type a base name), remove one, move one up or down. Save and Discard buttons
   per recipe; unsaved changes are obvious and leaving with them asks first.
   - Say plainly on the screen: "Amounts are used on kitchen tickets as soon as you save.
     They are not part of the menu draft."
   - Show a gentle warning row when the item's specialty recipe (from the draft) includes a
     topping that has no amounts here, and when amounts exist for a topping the recipe does
     not include, with a one-tap "Add row" for the first case. Nothing is changed for them.
   - From Items & sizes, next to the specialty recipe chips, a link "Edit amounts" that opens
     this item's recipe.
   - A 409 shows "Someone else changed this recipe. Reload to see their changes." and keeps
     what was typed until the manager chooses.
   - Follow `.agents/skills/cassidys-ui-review/SKILL.md` and the admin app's existing styles
     (no new colours, no thick coloured side borders; keyboard usable; labels on every box).
6. **The file loader stays** and still replaces everything; the spec and the manager guide
   must say that loading the file again overwrites edits made on the screen.

## You own

`packages/contracts/src/recipe-admin.ts` (new) and the one export line in
`packages/contracts/src/index.ts`; `packages/database/src/production/recipe-portions.ts`
(additions only: keep `loadRecipePortions` and `loadRecipeTable` behaving as they do) and, only
if you choose a counter, one new additive migration; new `apps/api/src/routes/admin-recipes.ts`
and its one registration line in `apps/api/src/app.ts`; new files under
`apps/admin/src/components/sections/` and `apps/admin/src/api/`, plus the smallest edits to
the editor's section list and `ItemsSection.tsx` for the link; tests in
`packages/contracts/test`, `packages/database/test`, `apps/api/test`, `apps/admin/test`;
`docs/specifications/RECIPE_PORTIONS.md` and a short section in
`docs/runbooks/manager-guide.md`; a new `scripts/dev/mutations/wave15.json` with at least ten
planted bugs (run them: `node scripts/dev/mutate.mjs --batch scripts/dev/mutations/wave15.json`).

**Not yours:** everything else, especially `apps/pos/**`, the printing and routing code,
`docs/PROGRESS.md`, `docs/OPEN_QUESTIONS.md`, `package.json` files.

## Done when

- Contract tests (strictness, bounds, integer-only amounts).
- Store and route tests on PostgreSQL: view and edit permissions (a cashier is refused), a
  full replace of one recipe leaves every other recipe untouched, an emptied recipe, each
  validation refusal, the 409 on a stale version, two saves at once (exactly one wins), an
  idempotent replay, the audit entry, and that the kitchen order built after a save carries
  the new amounts (through `loadRecipeTable`).
- Screen tests: typing `.75` stores 750 and `10.5` stores 10500; a bad entry is named and
  blocks Save; add, remove, reorder; the two warnings; the conflict message; the unsaved
  guard; a size the item does not have shows no box.
- Planted bugs all caught. `node scripts/dev/check-pkg.mjs contracts database app-api app-admin`
  passes. Tests that need PostgreSQL: `export TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test`
  and your own database suffix as the worker brief says; never the dev database.
- Do not commit. On this PC write files with the Write and Edit tools (shell heredocs mangle
  backslashes and apostrophes).

Report in at most 300 words: what you built, files changed, tests and counts, the version
design you chose, anything you could not do, assumptions, and anything the lead must decide
or tell the owner. Longer notes in `.agent-drafts/w51/NOTES.md`.
