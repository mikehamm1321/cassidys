# Wave 20: the owner's answers of 2026-11-14 (w65, w66, w67, w68, w69, lead)

Read `docs/delegation/WORKER_BRIEF.md` first, then the section with your id, and the shared
top of `docs/delegation/cards/wave17-order-screen-fixes.md` (the rules that hold for every
screen). Work only in your worktree `C:\Dev\cassidys-wt\<id>`. Leave everything uncommitted.
Tests first; never weaken a failing test. Integer cents; the hub is the only pricer. Report in
under 350 words with every default you chose listed, and every file outside your "Owns" list
that you had to touch.

The owner's words are in `docs/OPEN_QUESTIONS.md` Q-73. Do not edit `docs/OPEN_QUESTIONS.md`
or `docs/PROGRESS.md` (the lead does); put anything only the owner can answer in your report.

Never to be built: gift cards, paid-outs, misc charges, inventory, multi-location, training
videos, catering, table-side ordering, the kiosk.

---

## lead: the price of a whole-pizza topping on a split pizza (done)

"For halves, the price should read +$1.55 on the left and right." `ticketView.ts` shows each
part its share of the one amount the hub charged (`shareOf`), odd cent on the first part.

---

## w65: a Discounts button at the counter; coupons do not stack (Tier 4 Opus)

Owner: "coupons do not get stacked, so if they have a $3 off XL, it only applies once per
pizza. There should be a button for coupons/% discounts (we have 10% discount, 15% school and
business discount, and 20% employee only discount)". And: ">10% needs manager".

Owns: `packages/pricing/src/engine/coupons.ts` and its tests, the `coupons` block only of
`packages/testing/src/menu/cassidys-menu.ts`, `packages/contracts` (coupon and cart fields
only, if needed), the discount paths of `apps/api/src/orders/service.ts` and its routes and
tests, new files under `apps/pos/src/order/discount/`, a button in
`apps/pos/src/order/OrderActions.tsx`, the wiring in `OrderEntryScreen.tsx`, POS tests,
`docs/specifications/POS_LAYOUT.md` (the discount section), `tests/pricing/fixtures/*` (new).

Build:
1. A "Discounts" button on the order screen's action row. It opens a sheet of large tiles,
   one per coupon in the published menu that staff may apply: 10% discount, 15% school, 15%
   business, 20% employee, $3 off an XL, $2 off a Large, $1 off a Medium. A tile that does not
   fit the ticket (no XL pizza) is shown disabled with the reason. The discount now on the
   ticket is marked, with "Remove discount". The ticket shows the discount line and amount
   exactly as the hub priced it.
2. No stacking: one discount per order. Choosing another replaces the one applied (say so in
   the sheet). A staff manual discount and a coupon may not combine either: the engine refuses
   (today a manual discount is applied on top of a coupon).
3. A $ off coupon takes its amount off ONE qualifying pizza, once (the dearest qualifying
   line, one unit of it), not spread over several lines. Two XL pizzas with XL3OFF: $3 off.
4. Manager: a percent discount over 10% (the 15% and 20% coupons, and a manual percent over
   10%) needs `DISCOUNT_OVER_LIMIT`; the POS asks for a manager PIN through the existing
   `OverrideSheet`. 10% and the $ off coupons do not. Leave the $5 limit on a manual amount
   as it is.
5. Online ordering and the phone agent are unchanged in what they accept: staff-only coupons
   (the four percent ones) must not be usable by a customer online. Check, and close it if
   they are (a `staffOnly` flag or the existing mechanism).

Not in this card: lunch specials (the owner has not said what they are; the lead asks).
Report whether a running hub needs a menu change (the lead runs `menu-update`).

---

## w66: a manager for no-sale and for editing a sent order (the lead: permissions, §6d)

Owner: ">10% needs manager, voids after send, opening tickets after send to edit, no sales
need manager."

Owns: `packages/contracts/src/staff.ts`, `packages/domain/src/staff/roles.ts` and tests, the
edit-after-send paths of `apps/api/src/orders/service.ts` (not the discount paths: w65),
`apps/api/src/routes/register.ts`, their tests, `apps/pos/src/order/OverrideSheet.tsx` labels,
the POS code that opens a sent order for editing and the no-sale button, POS tests,
`docs/specifications/` pages that list permissions.

Build:
1. No sale: cashiers no longer hold `NO_SALE`; the POS asks for a manager PIN, the hub
   refuses without one, and the drawer log records both people.
2. Editing a sent order: a new permission (for example `ORDER_EDIT_SENT`) held by managers
   and owners, not cashiers. Opening a sent (fired) order to change it asks for a manager PIN
   once per opening, not once per change; the hub enforces it on every line add, change or
   removal of a sent order (void after send already needs `ORDER_VOID_SENT`: keep it). Taking
   payment, printing, marking done and adding an order note do not need a manager. An order
   on hold that was never sent to the kitchen is not "sent".
3. Existing staff rows in a running database: an additive migration only if roles are stored
   per row; no `db:reset`.

---

## w67: three kitchen printers and the driver's receipt (Tier 4 Opus: customer addresses)

Owner: "6 terminals, the latest star thermal printers probably USB ... 3 kitchen printers: 1
pizza make line, 1 delivery drivers, and 1 for appetizers. 2 receipt printers for carryout
and dine in up front. the delivery drivers receipts should have all the items ordered, the
customer info/address, total amount, cash/credit, and notes. for now no KDS screens."

Load the `escpos-printer` skill. Owns: `packages/printing/*`,
`packages/database/src/production/*` and tests, `packages/database/seed/dev.ts` (stations
only), the print-job code in `apps/api` that queues kitchen tickets and receipts, new
`docs/specifications/` or existing printing pages, an example hardware file under
`docs/specifications/` or `packages/database/seed/`.

Build:
1. Stations `make_line`, `drivers`, `appetizers`, all PAPER (no KDS). Routing: pizzas to the
   make line; every other food item to appetizers (default; list it for the owner); drinks
   only on the receipt and the driver's receipt. Use the menu's category `kitchenStation`
   field if that is the cleanest source, or routing rules; a line with no rule must still
   never stop an order.
2. A driver's receipt, printed on the `drivers` printer for every delivery order when it is
   sent to the kitchen: order number and times, every item with its modifiers and notes
   (drinks too), the customer's name, phone and full address with delivery notes, the total,
   whether it is paid and how (Cash or Credit) or the amount to collect, and the order note.
   Large type for the address and the amount to collect. It goes through the same durable,
   idempotent print queue; a reprint is possible. No card data exists to print.
   Customer details are personal data: never in logs, and only on this ticket.
3. An example hardware file for the shop: 3 kitchen printers, 2 receipt printers up front,
   6 terminals, Star printers. Say in your report what the code supports today for USB Star
   printers and what is missing; do not invent a driver. Dev seed: the three stations with
   the existing fake/file printer so a dev hub can send orders.

---

## w68: last-order times (Tier 3 Sonnet)

Owner: "on weekdays we stop taking orders for delivery at 9pm, and all orders at 9:50 pm.
Weekends at 10 pm and 10:50 pm."

Owns: `packages/contracts/src/menu.ts` (a new `lastOrder` setting next to `hours`; nothing
else), the closed/hours check of `packages/pricing/src/engine/price.ts` and tests,
`packages/ordering/src/app.ts` scheduling check and tests, the `hours` line of
`packages/testing/src/menu/cassidys-menu.ts`, a banner in `apps/pos/src/order/` (new file and
one line of wiring), `apps/ordering` wording, tests.

Build:
1. Per day of the week: the last time any order is taken and the last time a delivery order
   is taken, shop local time (America/Los_Angeles). Seed: Sunday to Thursday 21:50 and 21:00;
   Friday and Saturday 22:50 and 22:00 (default: "weekends" means Friday and Saturday nights;
   listed for the owner). Opening times are still unknown (Q-27): do not invent them; an
   order before the business-day cut-off of 04:00 counts as the night before.
2. Online ordering and the phone agent: refused after the time with a plain message
   ("We stop taking delivery orders at 9:00 pm"); a scheduled order for a later day is fine.
3. The counter is never blocked (a manager may take a late order): the POS shows a plain
   banner on the order screen after the time ("Past last delivery order time, 9:00 pm").
4. Money is untouched. Report whether a running hub needs a menu change.

---

## w69: side items and the $7 delivery fee (Tier 3 Sonnet)

Owner: "we don't do slices remove that from the menu if it is still there, same for fried
mushrooms, fries, bottled water, coffee, milk. ranch is $0.75, chips $1, jalapeno $0.75, same
for bbq and anchovies." And: "only for delivery $7 fee."

Owns: `packages/testing/src/menu/cassidys-menu.ts` (not the `coupons` block: w65; not the
`hours` line: w68), `packages/testing/test/menu/*`, `packages/database/src/menu/menu-update.ts`,
`packages/database/seed/menu-update.ts` and tests, `apps/admin/src/model/deliveryArea.ts`
(the default fee only), `apps/pos/src/pictures/*` and `docs/design/PICTURE_CREDITS.md` if a
side needs a picture, `docs/discovery/CASSIDYS_MENU_AND_PRICING.md`,
`docs/specifications/MENU_PRICING_SPEC.md`, `docs/specifications/DELIVERY_ZONES.md`.

Build:
1. Confirm none of slices, fried mushrooms, fries, bottled water, coffee, milk is in the
   Cassidy's menu, the storefront or the POS (a test that pins it); remove any that is.
2. A "Sides" category of five one-size items: Ranch 75, Chips 100, Jalapeños 75, BBQ Sauce
   75, Anchovies 75 (cents). They print on the appetizers ticket (`kitchenStation` as the
   other cold items). Keep the existing free-ranch rule working if it applies to them; say
   what it does. Sandwich side chips and pizza toppings are unchanged.
3. Delivery fee 700 cents: the default for a new delivery shape, and `menu-update` sets the
   fee of every existing zone on a running hub to 700 (minimum order and "not taxed" stay as
   they are; list both for the owner). Dry run first; the lead applies and publishes.
4. `menu-update` carries the sides to a running hub.
