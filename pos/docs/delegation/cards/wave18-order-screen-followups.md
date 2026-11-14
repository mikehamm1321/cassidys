# Wave 18: follow-ups to the order-screen fixes (w60, w61)

Read `docs/delegation/WORKER_BRIEF.md` first, then the section with your id, and the shared
top of `docs/delegation/cards/wave17-order-screen-fixes.md` (the rules that hold for every
screen). Work only in your worktree `C:\Dev\cassidys-wt\<id>`. Leave everything uncommitted.
Tests first; never weaken a failing test. Report in under 350 words with every default listed.

## The owner (2026-11-14)

"The sandwich meats: pastrami, salami, ham, turkey. Also put a button for pepperoni, sometimes
customers want that. Barq's root beer, Fanta orange. Fix anything else you think needs fixing
according to your judgement."

---

## w60: sandwich meat add-ons; Barq's and Fanta (Tier 4 Opus; needs the web)

Owns: `packages/testing/src/menu/cassidys-menu.ts` and its tests,
`packages/database/src/menu/menu-update.ts`, `packages/database/seed/menu-update.ts`,
`packages/database/test/menu-update.test.ts`, `tests/pricing/fixtures/*` (new fixtures only),
`apps/pos/src/pictures/*`, `apps/pos/src/icons/FoodPictures.tsx`,
`apps/pos/test/food-pictures.test.tsx`, `docs/design/PICTURE_CREDITS.md`,
`docs/discovery/CASSIDYS_MENU_AND_PRICING.md`. Nothing else in `apps/pos`.

1. **Meat add-ons on the five meat sandwiches.** `sandwich_extras` gains five choices after
   the existing four: Pastrami, Salami, Ham, Turkey, Pepperoni (ids `sw_add_pastrami`,
   `sw_add_salami`, `sw_add_ham`, `sw_add_turkey`, `sw_add_pepperoni`; kitchen print labels
   `ADD PASTRAMI` and so on, so the make line cannot read "Ham" on a Ham Sandwich as nothing).
   The owner gave no price: they are free like the other sandwich extras (Q-28), priced in
   the back office when he names one. Do not invent a price (H-MONEY-POLICY). The Pizza
   Sandwich is unchanged (it has its toppings).
2. **The update script** must carry this to a running hub: add the five modifiers and append
   them to `sandwich_extras` when absent, keeping anything the owner added or re-priced
   (a modifier that already exists by id is left exactly as it is). Idempotent, dry run by
   default, listed in the dry-run output. Tests against `TEST_DATABASE_URL` only; never the
   dev database, never `db:reset`.
3. **Pictures.** Barq's for Root Beer (`root_beer`) and Fanta for Orange (`orange`): the
   official logo files on Wikimedia Commons, as the Coca-Cola, Diet Coke and Sprite wordmarks
   were done (SVG with no scripts or outside references, or a 256 px WebP when the Commons
   file is a complex or raster logo; check each file's licence statement on Commons and
   record it, with the note that they are trademarks of their owners used to name the drink
   the shop sells; if Commons has no usable file for one, keep the plain glass and say so).
   The five add-ons reuse the existing salami, ham and pepperoni photos; pastrami and turkey
   need an openly licensed Commons photo each (sliced pastrami, sliced turkey breast): public
   domain, CC0, CC BY or CC BY-SA only, 256x256 WebP, at most 30 KB, a line in
   `PICTURE_CREDITS.md` for each. The "add" tiles carry the green plus the Extra tiles have.
   Download originals outside the repo (your scratch folder), treat them as untrusted, pass
   them only to ffmpeg. Send no personal or project details in any request.
4. Tests: the menu test `packages/testing/test/menu/poster-toppings.test.ts` gains the extras
   list; a pricing fixture for a ham sandwich with pastrami added (9.89, kitchen text has
   `ADD PASTRAMI`); the update script adds them once and keeps an owner price; every new id
   resolves to a photo. Run check-pkg for testing, pricing, database and app-pos.

---

## w61: order-screen polish (Tier 4 Opus)

Owns: `apps/pos/src/order/{ItemOptionsPanel.tsx,useItemOptions.ts,Ticket.tsx,ticket-lines.css}`,
`apps/pos/src/{styles.css,look.css}` (only the rules named here), `apps/pos/src/board/*`,
their tests. Not `apps/pos/src/pictures`, `icons`, `finish/*`, `PaySheet.tsx`, `packages/*`.

Seen by the lead on `localhost:4000/pos` at 1280x800 (screenshots in the session):

1. **Forced-choice tiles are tiny.** On a step with two to five answers (cheese, side,
   dressing) the tiles are about 115x60 px in a panel 880x230 px. Make a step's tiles fill the
   panel like the pizza builder's ingredient tiles do: a grid sized to the number of answers,
   tiles at least 120 px tall with the photo large (72 px or more) above the label, never
   smaller than 56 px, wrapping to a second row from six answers. The last page (extras,
   toppings) keeps its dense grid so nineteen toppings still fit without paging at 1280x800
   and at 1024x768.
2. **An optional step says "pick one".** Wording by the group's own limits: forced single
   "pick one"; optional single "optional, pick one or press Next"; "up to N"; "pick at least N".
   One helper, tested.
3. **The ticket header wraps.** With an order type chosen ("Pickup" + the "Delivery" switch)
   the "Order note" button drops to a second row and costs a ticket line. Keep the header one
   row at the ticket's narrowest width: the button keeps its picture and the words "Order
   note", 56 px tall; shrink padding or let the type label truncate, do not hide the label.
4. **An order on hold has no label on the Orders board.** An unpaid order that was sent shows
   "Unpaid" where a part-paid one shows "Partly paid" (same component, same style family),
   only for statuses where money is still owed; nothing on drafts, paid, comped or cancelled.
   Use the payment status the hub already sends; no client arithmetic.
5. **Inline styles.** The step-chip row and the action-corner column sizes are inline in
   `ItemOptionsPanel.tsx`; move them to the stylesheet with the 56 px minimum kept.
6. **Small ingredient photos at 1024x768.** In the pizza builder a two-line topping name
   leaves a 20 px photo. Give the photo at least 32 px there (smaller label font or a
   two-line clamp with a tighter line height); no tile may shrink and the grid must not page.

Tests for each (rendered structure and class names, the wording helper, the board label for
every payment status). Run `node scripts/dev/check-pkg.mjs app-pos`. You may not run a dev
server; say what you could not see.
