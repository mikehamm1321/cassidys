# Wave 17: the owner's order-screen fixes (w55 to w59)

Read `docs/delegation/WORKER_BRIEF.md` first, then the section with your id. Work only in your
worktree `C:\Dev\cassidys-wt\<id>`, never in `C:\Dev\cassidys-pos`. Leave everything
uncommitted. Tests first; never weaken a failing test. Report in under 400 words: what you
built, files touched, test counts, anything you could not do, and every default you chose.

## The owner's request (2026-11-13, after using the POS at `localhost:4000/pos`)

1. "When a specialty is selected it needs to list the ingredients line by line on the left,
   not a box of text."
2. "When a pizza that was already added is selected, it needs to go back to listing its
   ingredients' buttons in the table on the right like when they first place the order, not
   the white screen you see currently on the right."
3. "The pictures NEED to be changed, especially the garlic twists, it looks like a worm. For
   the specialties, pull up the photos from cassidyspizza.com menu. For the ingredients, find
   images online. For the sodas, use the actual company logo."
4. "There needs to be a comment button or something for people to leave notes."
5. "When I got to Send & pay or Send to kitchen, when I clicked the x it cancelled the whole
   order when I just wanted to go back to the order screen."
6. "There shouldn't be a split 'Send & pay' or 'Send to kitchen'. They should just have one
   button 'Finish and pay' which will list the price and summary of the order. Then once it
   hits 'Done' it will print the tickets. For pickup it should have 'On hold', then on the
   middle left 'Cash' 'Credit' buttons and entered amount to send through when they pay."
7. "The salad option for the sandwich should have a forced modifier choice for dressing. The
   sequence should be sandwich type selected -> choice of cheese -> chips or salad ->
   dressing -> list ingredients/add ons like meat or jalapeno/red onion."
8. "The pizza sandwich has a lot of random ingredients we don't even serve because you likely
   got it from the old SelbySoft menu. Use this menu pdf for the actual ingredient list we
   offer. Adjust the pizza ingredient selection too if it is necessary."

The poster ("Create your own", and the same list on cassidyspizza.com/full-menu) names these
fresh toppings: Salami, Pepperoni, Sausage, Linguica, Ham, Anchovies, Bacon, Garlic, Chorizo,
Zucchini, Artichokes, Bell Pepper, Jalapeno, Mushroom, Olives, Pineapple, Tomatoes, White
Onion, Red Onion, Pesto Sauce.

Rules that hold for every section: integer cents and the hub is the only pricer (no client
money math, amounts shown come from the hub's quote or order); no card data anywhere (the POS
only records Cash or Credit, ADR-0014); touch targets at least 56 px; every control reachable
by keyboard; read `.agents/skills/cassidys-ui-review/SKILL.md` and
`.agents/skills/pizza-pos-domain/SKILL.md` before changing a screen. The SP-1 layout
(`docs/specifications/POS_LAYOUT.md`) stays: ticket on the left, tiles in the centre.

---

## w55: ticket lines, tapping a pizza on the ticket, notes (Tier 4 Opus)

Owns: `apps/pos/src/order/{Ticket.tsx,ticketView.ts,ticket-lines.css,LineSheet.tsx,NoteSheet.tsx}`,
the line-tap and note parts of `apps/pos/src/order/OrderEntryScreen.tsx`,
`apps/pos/src/builder/*`, `buildPizza` in `apps/pos/src/shell/Shell.tsx`, and their tests in
`apps/pos/test`. Do not touch `OrderActions.tsx`, `finish/*`, `PaySheet.tsx`,
`ItemOptionsPanel.tsx`, `useItemOptions.ts`, `icons/*` (other workers own them).

What exists: `ticketDetail()` (`ticketView.ts:134-229`) already returns `ingredients: string[]`
per block; `Ticket.tsx:403-405` joins them with ", " into one paragraph. Removed toppings
already show one per line. A tap on a line opens `LineSheet` on the right
(`OrderEntryScreen.tsx:984-986`, `1325-1379`) and the centre shows the dashed hint box; "Edit
pizza" there calls `buildPizza(item, cartLine)` and sends `LineChanged`. `Shell.tsx:254`
overwrites `builderRef` without settling the previous builder's promise. A per-line note
already exists end to end except on the POS ticket: `CartLine.note` (max 200) prints as
`NOTE:` on the kitchen ticket and shows on the KDS, and the pizza builder has "Note for this
pizza"; the order note is `NoteSheet` behind the small "Note" word in the ticket header.

Build:

1. **One ingredient per line** on the ticket for every pizza block (whole and each part of a
   split): each included ingredient its own row under the heading, in recipe order, then the
   changes rows as now. Keep it compact (the ticket must still fit a family order: tight line
   height, no bullets wider than the text needs). Non-pizza lines already list one per line.
2. **Tapping a pizza line opens its ingredient tiles in the centre**, exactly the builder the
   cashier saw when the pizza was first rung up, seeded with that line (size, crust, split,
   every topping state, note, quantity). No right-hand sheet for pizza lines. Saving sends
   `LineChanged` with the same `lineId`; Cancel leaves the line as it was. The builder, when
   editing a line, shows a "Remove" button that does what LineSheet's Remove does today
   (same permission, reason and confirm behaviour, same hub errors). The tapped line is
   visibly selected on the ticket while it is open. If another builder is already open (the
   Pizza tab's own, or another line), settle its promise as cancelled before opening the new
   one, so no `tapItem` promise is left pending and nothing is added twice. This must also
   work for an order that was already sent and reopened from the board (hub rules unchanged).
   Non-pizza lines keep the LineSheet for now (w59 replaces it).
3. **Notes the cashier can find.**
   - The order note: a real button labelled "Order note" (with the note picture, 56 px) in
     place of the bare word "Note"; when a note is saved it shows on the ticket under the
     header, tappable to edit.
   - A note per item: the POS ticket shows a line's note under its modifiers as `Note: …`
     (add it to `TicketLineView`). `LineSheet` gets a "Note for this item" field (max 200,
     same rules as the builder's) that saves through `LineChanged`. In the pizza builder make
     the existing "Note for this pizza" control clearly visible as a labelled button.
   - A note is free text typed by staff: render it as text only, trimmed, never as markup.

Tests (apps/pos/test): ingredients render as separate rows for a whole pizza and both halves
of a split; tapping a pizza line opens the builder seeded from the line and saving emits one
`LineChanged` with the same id and no `LineAdded`; Remove from the builder; opening an edit
while the Pizza tab's builder is open adds nothing; the note shows on the ticket and
round-trips through LineSheet; keyboard path for each. Run
`node scripts/dev/check-pkg.mjs app-pos` before you report.

---

## w57: the real topping list and the sandwich sequence, hub side (Tier 4 Opus)

Owns: `packages/contracts/src/menu*.ts`, `packages/pricing`, `packages/testing/src/menu/*`,
`tests/pricing/fixtures/*`, `packages/database` seed/menu loading, the admin menu editor
(`apps/admin`) only as far as the new field needs, any other consumer of modifier groups you
find by search (online ordering, the AI phone agent, e2e scenarios), and
`docs/specifications/MENU_PRICING_SPEC.md`, `docs/discovery/CASSIDYS_MENU_AND_PRICING.md`.
Do not touch `apps/pos` (w59 builds the screen on your contract).

Build:

1. **Conditional groups in the menu contract.** `ModifierGroupSchema` gains an optional
   `requiresModifierIds: string[]` (non-empty when present): the group is asked only when the
   line has at least one of those modifiers selected. Menu validation: every id exists, none
   is a member of the group itself, and each belongs to some other group. Pricing engine
   (`packages/pricing/src/engine/validate.ts`): a group whose condition is not met is not
   required (`REQUIRED_GROUP_MISSING` must not fire) and a selection from it is refused with
   a new structured error (name it in the style of its neighbours, for example
   `GROUP_NOT_APPLICABLE`); when the condition is met `minSelect`/`maxSelect` apply as usual.
   Export one pure helper from contracts or pricing (`groupApplies(group, selectedModifierIds)`)
   so every client uses the same rule. Golden fixtures and property tests for both sides.
   Existing menus without the field behave exactly as before (prove with the fixture suite).
   The admin editor must keep the field through load, edit and save, show it on the
   modifier-group form as "Ask only when one of these is chosen" with a picker, and the
   Changes tab must describe a change to it. Online ordering and the phone agent: find where
   they read required groups and make them honour the condition (or state exactly why none
   needs a change).
2. **Sandwich sequence** in `cassidys-menu.ts` (sort order is the order asked):
   - the five meat sandwiches: `sandwich_cheese` (forced, sort 1), `sandwich_side` (forced,
     sort 2), new `sandwich_salad_dressing` (min 1, max 1, `requiresModifierIds:
     ['side_salad']`, sort 3: Ranch, Thousand Island, Italian, Blue Cheese, No dressing),
     `sandwich_extras` (optional, sort 4, unchanged members and prices).
   - Pizza Sandwich: `pizza_sandwich_cheese` (optional, sort 1), `sandwich_side` (2),
     `sandwich_salad_dressing` (3), `pizza_sandwich_toppings` (max 3, sort 4).
   - The old optional `dressing` group leaves the sandwiches; delete it if nothing else uses
     it. The Salad item's own `salad_dressing` group is unchanged.
   - Do not invent prices or new extras ("add ons like meat" is logged for the owner by the
     lead; H-MONEY-POLICY).
3. **Toppings the shop serves.** Remove `beef`, `green_onion`, `spinach` and `black_beans`
   from the menu (no recipe uses them; check). The Pizza Sandwich's toppings are exactly the
   poster's nineteen: salami, pepperoni, sausage, linguica, ham, anchovies, bacon, garlic,
   chorizo, zucchini, artichoke hearts, bell pepper, jalapeño, mushroom, black olives,
   pineapple, tomatoes, white onion, red onion (pesto is a sauce, not a sandwich topping).
   The pizza `toppings` group keeps `chicken`, `seasoning`, `strawberries` and `cream_cheese`
   because specialties include them and a cashier must be able to take them off; everything
   else in it is the poster list. Order the pizza toppings as the poster does, meats first.
   Pesto sauce stays in the `sauce` group, priced as a topping, as now.
   Fixtures, recipe-portion data, e2e scenarios and voice synonyms that name a removed topping
   move to a remaining topping of the same price and kind; list each one you changed. Poster
   prices to confirm against the menu (Cheese 7.19/11.59/16.79/21.89/26.69; each additional
   topping or pan .95/1.80/2.50/3.10/3.70; one topping 8.14/13.39/19.29/24.99/30.39): report
   any difference, change no price.
4. **Getting it into a running hub.** Find how a changed `cassidys-menu.ts` reaches an
   existing database without `db:reset` and without losing what the owner edited in the back
   office (delivery zones and area shapes, coupons, hours): report the exact command, or
   write a small additive script (`scripts/` or `pnpm hub:setup …`) that merges only these
   changes into the current draft, with a dry-run mode that prints the diff. The lead runs it
   on the dev database; you run it only against `TEST_DATABASE_URL`.

Run `node scripts/dev/check-pkg.mjs` for every package you touched before you report.

---

## w58: real pictures (Tier 4 Opus; needs the web)

Owns: `apps/pos/src/icons/*`, a new `apps/pos/src/pictures/` folder (images and their map),
picture CSS in `apps/pos/src/look.css` and `builder.css` (picture rules only),
`apps/pos/test/food-pictures.test.tsx`, `docs/design/PICTURE_CREDITS.md`. In other POS files
you may change only the `pictureFor(...)` call sites (to pass the id). Tell the lead about
any other file.

What exists: `pictureFor(name, hint)` in `icons/FoodPictures.tsx` returns a drawn 48 px SVG
chosen by name keywords; call sites are listed by `grep -rn "pictureFor(" apps/pos/src`. The
menu contract has no image field. The hub serves the built POS with `img-src 'self' data:`,
so pictures must be files in the POS bundle: never a remote URL at run time (the shop works
with the internet down).

Build:

1. **Photos from the owner's own site** (he asked for these; the site is his):
   `https://cassidyspizza.com/menu` has a photo for Create Your Own, Combination, All Meat
   Combo, Vegetarian Combo, Italian Delight, Chicken Delight, Veggie Delight, Pesto Lovers
   Delight, Bacon Supreme, Mexican Combo, BBQ Chicken, Buffalo Wings, Garlic Twists, Garlic
   Bread, Garlic Bread with Cheese, Bread Sticks, Oven-Baked Sandwich, To Go Salad (read the
   `img` elements and their `alt`). It has none for Hawaiian, Strawberry or Pesto Chicken.
2. **Ingredient pictures from the web, openly licensed only.** One clear photo per topping,
   sauce, cheese option, dressing and sandwich extra in `packages/testing/src/menu/cassidys-menu.ts`
   (skip beef, green onion, spinach, black beans: they are being removed). Use Wikimedia
   Commons (or Openverse) files whose licence is public domain, CC0, CC BY or CC BY-SA; no
   stock-site, recipe-blog, supermarket or search-engine thumbnails, nothing "all rights
   reserved", nothing with a watermark. Hawaiian may use a Commons photo of a ham and
   pineapple pizza; Strawberry and Pesto Chicken keep a drawn picture unless Commons has an
   honest match. Record every file in `docs/design/PICTURE_CREDITS.md`: file name, what it
   shows, source page URL, author, licence. A picture without a line there does not ship.
3. **Soda logos.** Coke, Diet Coke and Sprite flavour tiles show the real brand logo (the
   official wordmark files on Wikimedia Commons; credit them, note they are trademarks used
   to name the product the shop sells). Root Beer and Orange have no brand named by the
   owner: give them a plain honest picture (a glass of root beer, an orange soda) and tell
   the lead. The bottle, 2 litre and fountain item tiles get a suitable photo or the Coca-Cola
   logo only if that is accurate for the item.
4. **Processing.** `ffmpeg` is on the PATH. Crop square on the subject, 256x256 WebP, each
   file at most 30 KB, all pictures together under 2 MB; SVG logos stay SVG (strip scripts and
   external references). Download originals to a folder outside the repo (your scratch
   space), never into the worktree; only the processed files are added. Do not run or open
   anything you download other than as an image through ffmpeg.
5. **Wiring.** A map from menu item id and modifier id to picture (ids as in
   `cassidys-menu.ts`), with the existing name-keyword lookup as the fallback for renamed or
   new entries, and the drawn SVG as the last fallback, so `pictureFor` never returns nothing.
   Images are imported so Vite fingerprints them; `<img>` with fixed width and height,
   `loading="eager"` for the visible grid, `alt=""` (the tile already has its text label),
   `draggable={false}`. Check whether the POS has a service worker or precache list and that
   the pictures are in it; if there is none, say so.
6. **How it looks.** The photo is the hero of the tile: a rounded square or circle large
   enough to recognise at arm's length (not a 20 px dot), the label under it, the price where
   it is now. Selected and "Included" tiles (maroon) must keep the photo clearly visible.
   Sold-out (86) tiles dim it. Category tabs may keep the drawn icons. Nothing may make a tile
   smaller than it is or push a grid to another page. Start the POS dev server from your
   worktree on a free port (not 4000, 5173, 5174 or 5199), sign in with PIN 1234 against the
   hub on `http://localhost:4000`, and look at Pizza (specialties and the ingredient grid),
   Appetizers, Sandwiches and Beverages at 1280x800 and 1024x768; fix what you see. Leave no
   test orders behind (discard them) and stop your dev server when done.

Tests: every item and modifier id in the Cassidy's menu resolves to a picture; ids with a
photo resolve to the photo, not the drawing; an unknown name still gets a fallback; the credits
file has a line for every image file in the folder (a test that reads both). Run
`node scripts/dev/check-pkg.mjs app-pos` before you report.

---

## w56: one "Finish & pay" button (Tier 4 Opus; payment recording, reviewed after)

Starts after w55 is on main. Owns: `apps/pos/src/order/{OrderActions.tsx,PaySheet.tsx,PaymentRecordSheet.tsx}`,
`apps/pos/src/order/finish/*`, the send and pay parts of `OrderEntryScreen.tsx`, the POS
tests for them, `tests/e2e/src/cashier/*`, `docs/specifications/POS_LAYOUT.md`. Read
`.agents/skills/pci-terminal-isolation/SKILL.md` (money-math and refund rules) first.

What exists: "Send to kitchen" and "Send & pay" both run the finish steps
(`finish/finishStep.ts`: type, table or time, customer or delivery) and then `send()`
(`OrderEntryScreen.tsx:512-597`: submit, then FIRE, which is when the hub queues the kitchen
tickets; scheduled orders skip FIRE; both calls queue when the hub is away). Send & pay then
opens `PaySheet` with `leaveOnClose: true`; closing it with X calls `onSent` and the Shell
clears the screen (`OrderEntryScreen.tsx:1488-1496`), which the owner read as "it cancelled
the whole order": the order was already in the kitchen, unpaid, and gone from the screen.
`PaySheet` records tenders with `POST /v1/tenders` (Cash or Credit, amount, change).

Build:

1. One primary button, **"Finish & pay"** (keeps Ctrl+S and Enter), replaces both buttons on a
   new order. It runs the same finish steps, then opens the **Finish sheet**. Nothing has
   been sent at this point.
2. The Finish sheet shows the order summary (order type, customer or table, every line with
   quantity, modifiers and notes, discounts, fees, subtotal, tax, total; all from the hub's
   order, no client arithmetic). Middle left: **Cash** and **Credit** buttons and the amount
   entered on a numpad (Cash: amount handed over, default the total, with the change the hub
   rules give; Credit: the amount charged on the shop's terminal, default the total), and
   **On hold** (pay later; the owner named it for pickup; show it for every order type and
   say so in your report). Exactly one of the three is chosen before **Done** is enabled.
3. **Done** sends the order (submit and FIRE as today, so the kitchen tickets print now),
   records the tender when Cash or Credit was chosen (reuse PaySheet's tender call,
   idempotency key and rules through a shared hook; do not duplicate or change money rules),
   opens the drawer and prints the receipt exactly as PaySheet does today, and then leaves
   the order screen. On hold sends the order unpaid; it is then paid from the Orders board as
   unpaid orders are today (check that path works and that the board shows it as unpaid).
4. **X, Escape and the backdrop return to the order screen with the order exactly as it
   was**, at every step before Done: nothing sent, nothing cancelled, nothing cleared.
   While Done is in flight the sheet cannot be closed. If the send succeeds and recording the
   payment fails, the order stays on screen in its sent state with a plain message and a
   "Record payment" retry that never sends the order twice; if the send fails nothing is
   recorded. With the hub away the send queues as today; follow what PaySheet does today for
   tenders with the hub away and report it.
5. Everything else keeps working: an order reopened from the board keeps "Cancel order" and
   "Done"; scheduled orders; the card-terminal sheet (`CardPaymentSheet`, switched off by
   ADR-0014) stays reachable behind its existing switch; split tenders stay available from
   the board's pay sheet. Remove `leaveOnClose` if nothing needs it any more.
6. Update the cashier e2e scenarios to the new flow with the same assertions (orders sent,
   tickets queued once, tenders recorded once).

Tests: X at each step leaves the order and makes no hub call; Done with Cash, Credit and On
hold makes exactly the expected calls in order, once, including under a double tap; the
payment-fails-after-send path; scheduled order; keyboard path. Run
`node scripts/dev/check-pkg.mjs app-pos e2e` (use the real package names) before you report.

---

## w59: sandwich steps on the screen, editing a non-pizza line (Tier 4 Opus)

Starts after w55 and w57 are on main. Owns: `apps/pos/src/order/{ItemOptionsPanel.tsx,useItemOptions.ts,menuView.ts,OptionsSheet.tsx,LineSheet.tsx}`
and the centre-panel wiring for them in `OrderEntryScreen.tsx`, with tests.

Build:

1. **One question at a time, in the menu's order.** For an item with modifier groups the
   centre panel walks the groups by `sortOrder`: each forced group (min 1) is its own step
   with its name as the heading ("Cheese", "Chips or salad", "Dressing") and advances by
   itself when answered; a group with `requiresModifierIds` is asked only when
   `groupApplies` says so (use w57's helper), and when the cashier goes back and changes the
   side to chips the dressing answer is dropped; the optional groups (extras, toppings up to
   three with the limit shown) come last on one page with "Next" to add. A row of step chips
   shows what was answered and lets the cashier tap back to change it. So a sandwich asks:
   cheese, chips or salad, dressing (salad only), then extras.
2. **Tapping a non-pizza line on the ticket** reopens these same tiles in the centre seeded
   from the line (size, every choice, note, quantity), saves with `LineChanged` on the same
   `lineId`, and offers Remove (same behaviour as LineSheet's today). The right-hand
   LineSheet goes away for lines with choices; a line with no choices at all (fountain soda)
   keeps a small sheet for quantity, note and Remove.
3. A "Note for this item" button on the panel (max 200, as in the pizza builder).

Tests: the step order for a meat sandwich and the Pizza Sandwich; salad forces dressing,
chips skips it, switching back drops it; the three-topping limit; editing a line emits one
`LineChanged` and no `LineAdded`; keyboard path. Run `node scripts/dev/check-pkg.mjs app-pos`.
