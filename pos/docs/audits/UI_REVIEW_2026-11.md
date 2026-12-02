# Interface review, 2026-11-23

What a cashier, a cook, a driver, a manager and a customer see on every screen, looked at in
a real browser at the sizes they are used at, most harmful first. Reviewed and decided by the
lead from the pictures; nothing here was judged by a helper.

## How it was done

- `pnpm --filter @cassidys/test-e2e capture` (new, `tests/e2e/src/ui-capture.mjs`,
  `docs/runbooks/cashier-browser-tests.md`) took 66 pictures against one hub built from
  `integration/2026-11` on a seeded practice database: the counter terminal at 1024×768
  (BLUEPRINT §13), the same terminal with the hub away, the kitchen screen at 1280×720, the
  driver's phone at 390×844, every back-office tab at 1280×800, the website at 390×844 and
  1280×800. Long content was put in on purpose: a pizza with seven changes, a 12-line
  ticket, a 40-letter customer name with a three-line address.
- It also measures, on every picture, the things to tap that are under 56 px, and checks that
  three buttons are wholly on screen. Those checks failed before the fixes and pass after.
- The full sets are in `logs/ui/2026-11-23/before/` and `…/after/` (not in the repository;
  each has an `index.md`). The pairs for what was fixed and the pictures for what waits on
  the owner are in `docs/audits/ui-review-2026-11/`.
- **Limits.** Chromium on Linux, not Edge on the shop's terminals; a mouse, not a finger; no
  real kitchen wall, no sunlight. Sizes, clipping, order, wording and contrast can be judged
  this way; glare, reach and the feel of a touch cannot.

## Fixed (no decision needed)

Each has a before and an after picture. The first three are checked by the capture run from
now on.

| # | Screen | What a person would get wrong or be slowed by | Fix | Pictures |
|---|---|---|---|---|
| U-01 | Sign in (terminal) | **The Sign in button ended 32 px below a 1024×768 screen**: only its top edge showed under the PIN pad. With the shop's thirty names the pad itself would be a screen further down | Names on the left, the PIN pad and its button on the right; the names scroll on their own when there are many. The time clock uses the same place | `before-pos-01-sign-in.png`, `after-pos-01-sign-in.png` |
| U-08 | Order entry | **With the quantity stepper showing (after tapping any item that is not a pizza), Finish & pay was off the right edge of the screen**; "Lunch specials" was cut in half. The row needed 682 px and has 632. The capture script itself could not press the button | While the stepper shows, its two buttons and "86" are the target size (56 px) instead of wider, the count's box is narrower, and the four order buttons use 17 px words. No button may be narrower than its longest word, so labels cannot run into each other. Nothing changes when the stepper is not showing | `before-pos-09-ticket-12-items.png`, `after-pos-09-ticket-12-items.png` |
| U-17 | Header, as a manager | With "Orders" and "My shifts" both showing, **"Sign out" was cut at the right edge** ("Sign o") | With U-03 | `before-pos-27-dispatch.png`, `after-pos-27-dispatch.png` |
| U-03 | Header, everyone | The screen's title was cut to four letters: "Main …", "New …", "Orde…" | Below 1200 px wide the title in the band is kept for screen readers only (every screen has its own heading just under the band); the shop's name gives way before a button does | same pair |
| U-07 | Order entry, pizza builder | The shortcut hints (Esc, Enter, Ctrl+S) sat on top of the first word of two-line labels: "Cancel item", "Finish & pay" | A button in those rows that carries a hint starts its words under it. No shortcut changed | `before-pos-07-pizza-every-modifier.png`, `after-pos-07-pizza-every-modifier.png` |
| U-20 | Order entry, hub away | "1 change waiting for the hub" in the ticket's heading was dark orange on maroon, close to unreadable | Gold on the maroon, as the signed-in name is | `before-offline-01-order-entry.png`, `after-offline-01-order-entry.png` |
| W-1 | Driver's phone | "Promised 11/23/2026, 4:08:07 AM" | "Promised 6:08 PM", with the day when it is not today (shipped with R-90) | walk-through |
| W-2 | Every terminal, day close | "1 print jobs", "1 unsettled drivers", "1 pending payments" | Singular for one | walk-through |

Tried and taken back, so nobody tries again without a reason:

- **Toasts under the band** (they cover the status lights and Sign out for a few seconds).
  Under the band the pairing notice covered the sign-in screen's Time clock button instead.
  A toast covers something wherever it is; it goes by itself.
- **The ticket's Remove button at 56 px wide** (it is 48×56). The extra 8 px wrapped "Large
  Cheese Pizza" onto two lines on every ticket at 1024. Left at 48 wide, 56 tall.

## For the owner: these change your wording, a layout from the order-screen rounds, or how something behaves

**All eleven were built on 2026-11-23**, each as recommended, after the owner's answer to Q-92
("do what is best"). The table is as it was put to him: the picture as it was and, where it
helped, a mock-up. What was built, and anything that came out differently from the
recommendation, is in "Built from the owner's answer" below.

| # | Screen | What is wrong | Recommendation | If you say no | Pictures |
|---|---|---|---|---|---|
| D-1 | Every terminal screen | While a printer is down the warning is three lines (about 95 px of 768) on every screen, all night. On the main menu it pushes "Start as" to the bottom edge | **One line, with a Details button** that opens the print manager: "24 print jobs waiting on disabled printers. The kitchen may not be getting tickets." It stays the same colour and stays on every screen | It stays three lines | `now-pos-03-home.png`, `mock-d1-printer-banner-one-line.png` |
| D-2 | Sold out (86) sheet | Every row's button says "Sold out" in red. It is the action, but it reads as the state: at a glance every item looks sold out | **"Mark sold out"** on the button (an item that is out already says "SOLD OUT" with "Back in stock") | Wording stays | `now-pos-13-sold-out-sheet.png`, `mock-d2-sold-out-button-wording.png` |
| D-3 | Pizza builder | The 22 ingredient tiles are **81×45 px**, under the 56 px rule; the third row is cut by the buttons under it; labels are cut ("reamy sauce", "Combinatior"); a chosen tile turns dark red and its name is hard to read. This is the layout from your order-screen rounds, with pictures | **Two full rows of 56 px tiles and "More", instead of two and a half rows of 45 px**, and the chosen tile keeps a light label strip. Fewer toppings show at once (14 instead of 21); "More" is already there | Tiles stay 45 px; I would still fix the cut labels and the chosen tile's label | `now-pos-06-pizza-builder.png` |
| D-4 | Driver shifts (F4), Dispatch (F3), driver's phone | Two different things are called "clocked in". The dispatch board and F4 say "Not clocked in" when the driver has **no driver shift**; your rule from Q-82 is about the **time clock**, and the driver's phone says "Clock in on the Time clock at the shop". A driver who punched the time clock still reads "Not clocked in" | **"No driver shift yet"** on F3 and F4, and the F4 button "Start driver shift: Driver B" instead of "Clock in Driver B". "Clocked in" then only ever means the time clock | Both stay "clocked in"; staff learn the difference | `now-pos-28-driver-shifts.png`, `mock-d4-driver-shift-wording.png` |
| D-5 | Ticket, with a customer | A long name and a three-line address take about 230 px of the ticket; with them a 12-line order shows **one item**. The 12-line ticket also gives no sign that more lines are below (the last one is cut in half) | **The address on one line** (the full address is in the customer sheet and on the delivery step), "Order history" beside the name, and a small "8 more below" line when the list scrolls | The ticket stays as it is | `now-pos-12-ticket-long-customer.png` |
| D-6 | Orders board, an unpaid order's sheet | The sheet offers Edit order, Receipt, Close. Taking payment at pickup is Edit order, then Pay: two screens for the most common thing done from the board. Finish & pay's own words send the cashier here ("Take the payment later from Orders (F9)") | **A Pay button on the sheet** for an order that still owes, for staff who may record payments | Paying stays behind Edit order | `now-pos-23-board-order-sheet.png` |
| D-7 | Finish & pay sheet | With a long order the summary on the right scrolls and **the total is not on screen** until it is scrolled; "Done" is grey with no word of why until a way to pay is chosen | **The totals fixed under the list**, and "Choose how it is paid" beside the grey Done. This is your wave 17 sheet, so I did not change it without asking | The sheet stays | `now-pos-17-finish-pay-sheet.png` |
| D-8 | Item tiles (appetizers and other groups) | Names are cut at the top and prices at the bottom when a name needs three lines: "uffalo Wings, 5 pc" with "$8.99" half hidden | **A smaller picture on these tiles (40 px instead of 50) so a name fits in two lines** | Tiles stay; long names stay cut | `now-pos-12-ticket-long-customer.png` |
| D-9 | Website, a pizza | The smallest size (Personal) is chosen already when a pizza opens. A customer who does not look adds a Personal | **No size chosen until the customer taps one** ("Add to order" says "Choose a size") | Personal stays chosen | `now-web-phone-02-pizza.png` |
| D-10 | Offline words | The same thing is "Hub" on the status light and in the toast ("Hub not answering") and "Store server" in the banner ("Store server unreachable") | **One word. "Hub" is on the light, so "The hub is not answering. Orders are saved on this terminal and sent when it is back."** | Both words stay | `before-offline-01-order-entry.png` |
| D-11 | Kitchen screen | Read from across a kitchen the order number and its age are the biggest things on a ticket; the food ("1 × Bread Sticks") is smaller than both. Every ticket also says "Scroll ticket for full instructions", including one with a single line | **The food as large as the order number; the scroll line only on a ticket that does scroll** | The kitchen screen stays | `now-kds-02-tickets.png` |

Also from the walk-through, a rule rather than a look: **when the kitchen bumps the last ticket
of an order on the kitchen screen, the order stays "In the kitchen" until someone presses
Ready on a terminal** (a cashier may not; "The kitchen or a manager marks this ready").
Recommendation: the order becomes Ready by itself when every kitchen-screen ticket for it is
bumped. It is an order-state rule, so it is a question in `docs/OWNER_TODO.md`, not a fix here.
**Built 2026-11-23 (Q-91, owner: yes):** the last bump marks the order Ready and a recall
turns it back; every kitchen ticket of the order must be bumped, so one left unbumped still
leaves the order to be marked by hand.

## Built from the owner's answer (2026-11-23)

Each was checked three ways: a screen test written with it, a deliberate bug planted in the
new code to see that test fail (19 planted, 17 caught at first: one got through a weak test,
since strengthened, the other was a redundant line, since removed; four more planted after
that were all caught), and the running screen photographed again at 1024 × 768
(the kitchen at 1280 × 720, the website at a phone's width). Pictures are in
`docs/audits/ui-review-2026-11/`.

| # | What is on the screen now | Different from the recommendation | Picture |
|---|---|---|---|
| D-1 | The printer warning is one line with **Details**. For a manager Details opens the print manager; for a cashier (who may not open it) it shows the rest of the message in place and hides it again. A screen reader still gets the whole message | The line is the hub's own first sentence, not new words, so it can never say less than the hub knows | `after-d1-printer-banner.png` |
| D-2 | The button on each row of the sold-out sheet reads **Mark sold out**, the same words as the question it opens | None | `after-d2-sold-out-sheet.png` |
| D-3 | Ingredients are **two rows of seven** (13 and More), each tile 81 × 76 px where it was 81 × 48. Names are 13 px where they were 11. A chosen tile keeps its name on a light strip. "Combination" and "Vegetarian Combo" are whole | Two things found on the way and fixed: a long word is set a little smaller rather than broken in the middle, and on a tile with a one-line name the photo no longer covers the first digits of the price | `after-d3-pizza-builder.png` |
| D-4 | F3 and F4 say **No driver shift yet**; the F4 button is **Start driver shift: (name)**; ending one is **End driver shift**, then **Confirm end of shift**. "Clocked in" now only ever means the time clock. The quick card, the owner's walk-through and the two browser scripts that press these buttons were updated | None | `after-d4-driver-shifts.png` |
| D-5 | The customer's name and **Order history** share one row; the phone, then the address on **one line** (cut with "…" when long), then the delivery note on one line. When the list is longer than its room a small line says **"11 more below"** | The line is not a button: a touch on it scrolls the list under it. A very long name is held to two lines; the whole name and address are in the customer sheet | `after-d5-d8-ticket-and-item-tiles.png` |
| D-6 | An order that still owes has a **Pay** button on its sheet, for staff who may record payments. It opens the order with the pay sheet already up. Nothing about what is due is worked out on the terminal: the hub still says | None | `after-d6-board-pay.png` |
| D-7 | The totals stay fixed under the list (only the lines scroll), and **"Choose how it is paid"** shows beside the grey Done until Cash, Credit or On hold is chosen | None | `after-d7-finish-pay.png` |
| D-8 | On a narrow screen an item's name is on two lines and its price on one, both whole | The photo was already 42 px at this width, not 50, so a smaller photo alone was not enough: it is 34 px, the name is 14 px (was 16), and one very long name ("All-You-Can-Drink Fountain Soda") is on three smaller lines. Wider screens are unchanged | `after-d5-d8-ticket-and-item-tiles.png` |
| D-9 | A pizza on the website opens with **no size chosen**; the button reads **Choose a size** until one is tapped. An item with one size is unchanged | None | `after-d9-website-pizza.png` |
| D-10 | The banner reads **"The hub is not answering. Orders are saved on this terminal and sent when it is back."** The hub-failure runbook, the cutover plan and the blueprint quote the new words | None | `after-d10-offline-banner.png` |
| D-11 | The food on a kitchen ticket is as large as the order number (30 px). "Scroll ticket for full instructions" shows only on a ticket that does scroll | The lines above the food were moved closer together, or the larger food would have made even a one-item ticket scroll on a 720-line screen; two items now show whole there | `after-d11-kitchen-tickets.png` |

Seen while doing this and **not** changed:

- **An item's extras** (a sandwich's toppings, not a pizza's) are still three rows of seven in
  the same band, so at 1024 wide those tiles are the 48 px ones D-3 was about. They were left
  because D-3 named the pizza builder and the three rows there were the owner's own direction
  ("nineteen toppings on one page"). The same two-row change is a one-line edit if wanted.
- **The kitchen screen at 1280 × 720:** the Start and Bump buttons of the first row sit partly
  under the "more tickets below" strip until the page is scrolled, as before. On a 1080-line
  screen they are clear. To settle when the kitchen screen is chosen.
- The capture script now taps a size on the website before "Add to order" (it could not add a
  pizza otherwise, which is D-9 working).

## Looked at and found sound

- **Empty, loading, disabled and error states say what happened and what to do.** "Nothing on
  the ticket yet." "Choose a size first." "Tap an item. Its choices show here." "No orders
  match." "No shifts published for you yet." The customer form names each missing part
  ("Enter the city"). A wrong PIN says "Wrong PIN. Try again." and changes nothing.
- **Hub away.** A toast, a red light with a cross, a banner, "—" where a price would be, and
  under the ticket: "Totals come from the hub, which is not answering. The order is saved on
  this terminal and priced when the hub is back." Nothing is carried by colour alone: every
  status light has a tick, a cross or a question mark and a word.
- **Selected states** are a filled maroon tile or a black chip against white ones: clear at
  arm's length. The one that is not is the chosen ingredient (D-3).
- **Sheets** (customer, sold out, pay, payment record, cancel, remove) open over a dimmed
  screen with one obvious safe button; the screen tests already hold that focus goes to the
  safe button and returns on close, and Escape closes.
- **The driver's phone.** Every button measured is 56 px or more; the stop reads "Stop 1 · #6",
  the customer, "Collect $5.95", the promised time, the address, then Navigate, Call, Mark
  delivered. Dark text on white throughout.
- **The website on a phone.** Landing to a placed order is: tap a pizza, Add to order, fill
  name and phone, Place order. The total reads "Total, paid at pickup". Sold-out sizes say
  "sold out today" and cannot be chosen. Its chips are 41 px high (the 56 px rule is the
  terminal's); 44 px would be kinder and is a one-line change if wanted.
- **The back office** at 1280: readable, consistent, nothing cut.
- **Motion.** Nothing animated stands between a tap and the next one on order entry. Reduced
  motion is honoured: the touch kit's token file switches transitions and animations off
  under that setting for every screen built on it, and the terminal, the pizza builder, the
  driver's phone and the back office's charts each carry the same rule for their own.

## The two token files

`apps/admin/src/tokens.css` (99 names, Public Sans, a desk density) sits beside
`packages/ui/src/tokens/tokens.css` (47 names, the touch kit). They share no names. That is on
purpose (the back-office look was its own piece of work, `DESIGN.md`), but the brand is one
thing, so:

- **Same idea, same value today, now held together by a test**
  (`apps/admin/test/tokens-shared.test.ts`): the maroon (`--brand-maroon` = `--ui-accent`,
  #7b1d27), the gold (#d8be72), the focus ring (#1f5fbf). Change one side and the test fails
  until the other follows.
- **Same idea, different value** (drift, listed, not changed, because either change repaints
  screens you have approved):

| Idea | Back office | Touch kit |
|---|---|---|
| Body text | #1c1819 | #24191a |
| Secondary text | #5c5455 | #6b5d5c |
| Lines | #e4e0dd | #ddd3cf |
| Error | #a3192b | #c62828 |
| Warning | #7a5200 | #9a5b00 |
| Good | #1d6b3a | #2e7d32 |
| Soft backgrounds (error, warning, good) | #fbeced, #fbf1dc, #e8f3ec | #fdecef, #fff1d6, #e7f3e8 |
| Text sizes | 11 to 17 px | 14 to 22 px |

  The back office's status colours are the darker ones and read better as small text. If you
  want one set, mine is the back office's for both; the terminals' red, amber and green would
  each get a shade darker. Say so and I will do it with the before and after pictures.
- **Different on purpose:** the type scale and spacing (a desk and a mouse against a counter
  and a finger), the typeface (Public Sans against Bahnschrift), the dark side menu.

## Not reviewed

- Edge and a real touch screen; the kitchen screen on its wall; the driver's phone outdoors.
- A modified and a cancelled ticket on the kitchen screen (none was on screen in the capture;
  the screen tests cover both).
- A full Friday board: the board was seen with 12 orders, not 60.
- Keyboard-only use end to end. The shortcuts are shown on the buttons and the screen tests
  press them; nobody sat with only a keyboard.

## Night of 2026-11-24 (N-10): the item options at the shop's screen size, and the safe benchmark items

Style only: every element stays where it was, in the same order, doing the same thing. Checked in
a real browser at 1024 x 768 (the shop's 15-inch counter screens, full screen, 100% scaling),
then 1280 x 800 and 1920 x 1080. Pictures and measurements: `docs/audits/ui-night-2026-11-24/`
(`before-*` and `after-*`, and `*-options-fit.md` with every step of every item kind).

### The item options fit 1024 x 768 (Task A)

| Salami Sandwich, last step, 1024 x 768 | Before | After |
|---|---|---|
| No banner: panel / how far it scrolls | 399 / 162 px | 399 / 0 |
| Printer banner up: panel / scroll | 343 / 218 px | 343 / 0 |
| Tiles out of sight, no banner | 4 (all of Comes with) | 0 |
| Smallest tile, name size | 55 x 82 px, 11 px | 46 x 83 px (64 with no banner), 14 px |

- The extras beside a "Comes with" band reserve only the rows they need (`restGridRows` in
  `useItemOptions.ts`: nine extras, two rows; alone on the page, three as before; past three
  rows the grid pages as before). The two bands share the height; "Comes with" up to its old
  150 px. Each grid keeps a floor (46 px a row; 50 for three rows; 150 px for one question's big
  tiles), so on a screen shorter than the shop's the R-107 scroll takes over, never overlap.
- Up to 900 px tall: step chips 44 px with 16 px words, 4 px gaps, slightly tighter band
  padding. Names on the dense tiles are 14 px (were 11 at 1024 wide), in Bahnschrift's
  semi-condensed cut where tiles are 80 px wide; the picture takes what the name leaves.
- Every kind, every step, 1024 x 768, banner up: no scroll, nothing cut or overlapping. Six
  sandwiches (cheese, side, extras and comes with), the Pizza Sandwich (19 toppings, three rows,
  one page; was 30 px of scroll and a picture over "Fresh Chopped Garlic"), wings (sauce), the
  salad (dressing), garlic twists (sizes: the only sized item on the practice menu), two sodas.
  Cheese, side and other one-question steps no longer scroll 33 px with the banner up.
- Left: a sandwich with the salad side asks for a dressing too, and four step chips take two
  rows. With the printer banner up that page scrolls 52 px (the "Comes with" heading stays in
  sight); with no banner it fits. Fitting it would need the chips under 14 px.

**Guard.** `pnpm --filter @cassidys/test-e2e options-fit -- --pos http://localhost:5181
--pair-from <folder with the practice .env> --label after` walks every item kind at the three
sizes and fails (exit 1) when, at 1024 x 768 on a sandwich's last step, the element at the
centre of any option tile (scrolled into view) is not that tile, or when with no banner any
extra, comes-with tile or the bar is out of sight. Before: failed (Comes with out of sight);
after: passes.

### The benchmark's safe items (Task B)

1. Item tiles clipping names and prices: already fixed by D-8. Measured: 20 item tiles at
   1024 x 768, 1280 x 800 and 1920 x 1080, none cut. Nothing changed.
2. Price chips (`.pb-band .ui-tile-detail`): 12 to 14 px on a white chip (dark ink on white
   17.1 to 1; maroon-edge ink on white on a chosen tile 16.7 to 1); semi-condensed at 1024 wide
   so "$26.69" clears the photo (checked: 20 chips, no overlap).
3. Kitchen "N more tickets below": while the strip shows, a ticket is shorter by the strip and a
   gap (`kds.css`), so Start and Bump end above it. 1024 x 768: buttons 699 to 755 px under a
   strip at 712, now 627 to 683; 1280 x 720, 1280 x 800, 1920 x 1080 all clear. No strip, no
   change.
4. Finish & pay: the chosen method gets the chosen-tile gold ring and bar on its maroon fill;
   the Total is 28 px. "Finish & pay" in the order bar is one line at 22 px (side padding 32 to
   8 px).
5. Sold-out sheet: "Sold out" is a red pill with white words (5.6 to 1), not an outlined word.
6. Tabular numerals: already on every amount in a column (ticket, totals, Finish & pay, pay
   sheet), checked by scanning the page; the new price chips have them too.
7. A chosen tile has a 2 px gold inner ring beside fill, bar and name strip. "Included" tiles
   are chosen tiles and have it; "NO" (white, red badge) and sold out or unavailable (grey,
   dashed) do not: the three stay apart.

Contrast: computed from the token values (WCAG relative luminance).

### For the owner (not done: taste or layout)

- Half-and-half shown on the topping tile itself (TASTE).
- Larger food photos on tiles (TASTE).
- One band colour instead of three (TASTE).
- Softer, one-line banners when several stack (TASTE).
- Flatter tiles, 8 px corners, lighter shadow (TASTE).
- Cancel item in red outline (left as it is, as asked).
- The salad-side sandwich page with the printer banner up still scrolls 52 px (step chips in two
  rows); fitting it means chips under 14 px or a layout change.
