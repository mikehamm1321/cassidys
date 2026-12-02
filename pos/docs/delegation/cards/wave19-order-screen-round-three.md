# Wave 19: the owner's third round on the order screen (w62, w63, w64, lead)

Read `docs/delegation/WORKER_BRIEF.md` first, then the section with your id, and the shared
top of `docs/delegation/cards/wave17-order-screen-fixes.md` (the rules that hold for every
screen). Work only in your worktree `C:\Dev\cassidys-wt\<id>`. Leave everything uncommitted.
Tests first; never weaken a failing test. Report in under 350 words with every default listed.

## The owner (2026-11-14, on `localhost:4000/pos`, a 1920x1080 screen)

1. "When it is a split pizza like this it should have 'Right half: +Pepperoni $3.10 +Mushroom
   $3.10' and the same for the [left] half, not a separate line for the whole pizza. It did
   that because I clicked a couple ingredients then wanted to split it, but when you split it
   it should be right/left halves, not a separate line for it."
2. "The mushroom and bell pepper should all be on the first page of ingredients and the
   anchovies, zucchini on the second."
3. "The American cheese needs to be a yellow American cheese and needs to list lettuce,
   tomato, mayo, mustard as automatically included in the sandwich."
4. "I didn't see a clear way to cancel an item, for example I made a pizza, clicked discard
   and it ended the whole ticket instead of that one item."
5. "When I selected an address outside the delivery radius, it has a bland simple line saying
   outside of the delivery area, it needs to have a red x or something as soon as the address
   is selected so that the employee knows to alert the customer we don't deliver there."

Seen by the lead in his screenshots (1920 wide): pictures stay 36 px in tiles 235x180 px
(ingredients, extras), and a three-answer step has tiles 560x550 px with a 96 px photo.

---

## w62: a split pizza lists whole-pizza toppings under each half (Tier 3 Sonnet)

Owns: `apps/pos/src/order/ticketView.ts` and its tests (`apps/pos/test/ticket-detail*.test.*`,
`apps/pos/test/sync/ticketView.test.ts`). Do not touch `Ticket.tsx` (w64 is editing it): the
blocks `ticketDetail()` returns already render one row per ingredient and per change.

Today `ticketDetail()` returns a block per part ("Left half: Cheese Pizza") and, when the line
has whole-pizza changes, a last block headed "Whole pizza" with rows like
`+ Pepperoni $3.10`. Change: for a split pizza (halves, thirds, quarters) there is no "Whole
pizza" block. Each whole-pizza change row is listed under every part, after that part's own
rows, in the order the cashier added them. A removal or substitution on the whole pizza is
listed under every part too. A pizza that is not split is unchanged.

Money: the hub prices a whole-pizza topping once (here $3.10). No client arithmetic: do not
divide it. The hub's price is shown on the first part's row only; the same row under the
other parts has no price, so the rows never add up to more than the line. (The lead logs
this choice for the owner.) Keep every existing field of the view; tests for halves, thirds,
a removal on the whole pizza, a specialty on one half with a whole-pizza add, and a draft
line (`draftLineView`). Run `node scripts/dev/check-pkg.mjs app-pos`.

---

## w63: topping order; what a sandwich comes with; the American cheese photo (Tier 4 Opus; web)

Owns: `packages/testing/src/menu/*` and tests, `packages/pricing` (only if the engine needs
it), `packages/contracts/src/menu*.ts` (only if needed), `packages/database/src/menu/menu-update.ts`,
`packages/database/seed/menu-update.ts` and tests, `tests/pricing/fixtures/*` (new ones),
`apps/pos/src/order/{ItemOptionsPanel.tsx,useItemOptions.ts,menuView.ts}` and
`apps/pos/test/item-options.test.tsx`, `apps/pos/src/pictures/*`,
`apps/pos/src/icons/FoodPictures.tsx`, `apps/pos/test/food-pictures.test.tsx`,
`docs/design/PICTURE_CREDITS.md`, `docs/discovery/CASSIDYS_MENU_AND_PRICING.md`,
`docs/specifications/MENU_PRICING_SPEC.md`. Not `Ticket.tsx`, `ticketView.ts`, stylesheets,
`builder/*`, `OrderActions.tsx`.

1. **Pizza topping order** (the first eleven are the first page on his screen): Salami,
   Pepperoni, Sausage, Linguica, Ham, Bacon, Chorizo, Chicken, Mushroom, Bell Pepper, Fresh
   Chopped Garlic, then Anchovies, Zucchini, Artichoke Hearts, Jalapeño, Black Olives,
   Pineapple, Tomatoes, White Onion, Red Onion, Seasoning, Strawberries, Cream Cheese. The
   Pizza Sandwich's toppings follow the same order (its nineteen). The update script already
   overwrites the pizza topping order: it now writes this one. Update
   `packages/testing/test/menu/poster-toppings.test.ts` (same sets, new order pinned).
2. **A meat sandwich comes with lettuce, tomato, mayo and mustard.** The five meat sandwiches
   (not the Pizza Sandwich) show these four as included, and a cashier can take one off
   ("no mayo"), which the kitchen ticket prints as `NO MAYO` and so on. Find the mechanism
   the menu already has for this before adding one: pizzas use `item.recipe.includedModifierIds`
   with a `REMOVE` action on the cart line, printed "NO …" on the kitchen ticket and shown as
   "- Mushroom" on the POS ticket. If the engine accepts a recipe on a STANDARD item, use it
   (a group `sandwich_comes_with`, sort order after the extras, ids `sw_lettuce`,
   `sw_tomato`, `sw_mayo`, `sw_mustard`, free, no "add" or "extra" of them); if it does not,
   make the smallest engine change that does, with fixtures, and say so. Nothing prints for
   an untouched sandwich beyond what prints today; only removals print. No price changes.
   The update script adds this to a running hub (idempotent, dry-run output lists it, owner
   edits kept).
3. **The POS panel** (`ItemOptionsPanel`): on a meat sandwich's last page a band "Comes with"
   shows the four as included tiles (the "Included" look the pizza builder gives a recipe
   topping), each tappable to take off and put back; the step chips show "Comes with" and,
   when something was taken off, what ("No mayo"). An edited line opens with its removals.
   The band is not a forced step and never blocks Next. Also rename the panel's "Cancel"
   button to "Cancel item" (same Esc shortcut).
4. **Pictures.** American cheese: a clearly yellow/orange American cheese (slices), replacing
   the pale one; lettuce, mayonnaise and mustard need a photo each (tomato exists). Wikimedia
   Commons only (public domain, CC0, CC BY, CC BY-SA), 256x256 WebP, at most 30 KB, a line
   each in `PICTURE_CREDITS.md`; remove the replaced file and its line. Originals outside the
   repo, passed only to ffmpeg. Send no personal or project details in any request.

Tests: the menu test pins the order and the comes-with group; a pricing fixture or engine
test for a ham sandwich with mayo removed (9.89, kitchen text `NO MAYO`, nothing else new);
the update script; the panel (band shown, tap removes, Next adds a line with the REMOVE,
editing reopens it, the Pizza Sandwich has no band); every new id resolves to a photo. Run
check-pkg for every package you touched.

---

## w64: removing one item is obvious; pictures fit the tile on a big screen (Tier 4 Opus)

Owns: `apps/pos/src/order/{Ticket.tsx,ticket-lines.css,OrderActions.tsx,OrderEntryScreen.tsx}`
(only what this needs), `apps/pos/src/builder/PizzaBuilder.tsx` (button labels only),
`apps/pos/src/{look.css,styles.css}`, `apps/pos/src/builder/builder.css`, their tests,
`tests/e2e/src/cashier/*` (labels), `docs/specifications/POS_LAYOUT.md`. Not `ticketView.ts`,
`ItemOptionsPanel.tsx`, `useItemOptions.ts`, `pictures/*`, `icons/*`, `DeliverySheet.tsx`.

1. **Remove one item.** Every line on the ticket gets its own remove control at the right
   end of the row: a button with a bin picture and the accessible name "Remove <line name>",
   at least 44 px wide and 56 px tall, that does exactly what Remove in the builder or panel
   does today (`removeLine`: on a draft the line goes at once and an "Undo" toast puts it
   back if the kitchen has not got it; on a sent order the hub's rules and manager PIN apply
   as now). It must not open the line for editing (stop the tap reaching the row) and the row
   itself keeps opening the line. While a pizza is being built, its draft row on the ticket
   has the same control and it cancels that pizza only.
2. **Words that say what they throw away.** "Discard" becomes "Discard order" (its confirm
   sheet stays and its title names the order: "Discard the whole order?"; with lines on the
   ticket the sheet's safe button "Keep order" is the focused one). The builder's "Cancel"
   becomes "Cancel item" (Esc as now). Keep every keyboard shortcut.
3. **Pictures fit their tile.** At 1920x1080 an ingredient or extra tile is about 235x180 px
   and its photo stays 36 px; a three-answer step's tiles are 560x550 px with a 96 px photo.
   Make the photo scale with the tile: in the dense grids the photo takes the height the
   label and price leave (up to about 110 px), in the items row it stays as tall as the
   tile, and a step's tiles stop growing at about 280 px tall (the grid sits at the top of
   its band; photo up to 160 px) instead of stretching to fill a 550 px band. Nothing may
   get smaller than it is now at 1280x800 and 1024x768 (the 32 px floor and the one-page
   grids stay). Use container-relative sizing, not viewport breakpoints, so it holds at any
   size. You cannot run a browser: reason from the CSS, say what you could not see, and the
   lead will look at 1920x1080, 1280x800 and 1024x768.

Tests: the remove control per line (name, size class, does not open the line, calls the
remove path once, draft row cancels the builder), the renamed buttons and shortcuts, the
confirm sheet's title and focus, stylesheet rules present. Run
`node scripts/dev/check-pkg.mjs app-pos` and typecheck/lint of the e2e package if touched.

---

## Lead: a red alert when the address is outside the delivery area

`apps/pos/src/order/DeliverySheet.tsx` and its styles: as soon as the hub's check says the
selected address is outside the area, a red alert band with an X, in large type, at the top
of the sheet ("We do not deliver to this address" / tell the customer; pickup instead?),
announced to screen readers, with "Change to pickup" as the main action; the map marker for
that address is red. Addresses are personal data (playbook §6d), so the lead does it.
