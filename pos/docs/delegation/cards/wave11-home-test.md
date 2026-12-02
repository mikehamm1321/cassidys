# Wave 11: the owner's first home test (w44 to w47)

Read `docs/delegation/WORKER_BRIEF.md` first, then "For everyone" here, then your own section.
The owner ran the POS at home and asked for changes: his words are in
`docs/OPEN_QUESTIONS.md`, section Q-67 (read it; it is short). He was a SelbySoft SP-1 user
for years and wants the same order of steps, done better.

## For everyone

- Seams are placed by the lead. Do not edit any package `index.ts`. Only the worker named
  below may edit `apps/api/src/app.ts` (w47) or `packages/database/src/schema.ts` (w46).
- Stay inside "You own". Another worker owns the files next to yours and is editing them
  now. If you need a change in a file you do not own, do not make it: say exactly what you
  need in your report (file, function, what and why) and build your side so it works once
  the lead makes that change.
- Tests first. Never weaken an existing test. If a behaviour change the owner asked for makes
  an existing test wrong, update that test and list it in your report with the reason.
- Screen text: short, plain English for shop staff. Touch targets at least 56 px. The POS
  look is in `apps/pos/src/look.css` (classes under `.pos-app`); reuse it, add no new colours.
- Removed for good, never to appear: gift cards, paid-outs, misc charges, inventory, food
  cost, catering, table-side ordering, kiosk.
- Report back in at most 300 words: what you built, files changed, tests added, what you
  could not do, every assumption, and anything the lead must change in a shared file.

## w44 (order state): main menu first, order type last

**Goal.** (1) The POS opens on a main menu. (2) Taking an order starts on the items straight
away; pickup, delivery or dine-in is asked when the order is finished. (3) The hub refuses
to send an order that lacks what its type needs.

**You own:** `apps/pos/src/orderType/**`, `apps/pos/src/shell/Shell.tsx`,
`apps/pos/src/shell/screens.ts`, `apps/pos/src/order/OrderEntryScreen.tsx`,
`apps/pos/src/order/OrderActions.tsx`, `apps/pos/src/order/DeliverySheet.tsx`, new files
under `apps/pos/src/home/` and `apps/pos/src/order/finish/`, `apps/api/src/orders/service.ts`,
`packages/domain/src/orders/**`, `packages/contracts/src/order.ts`, and their tests
(`apps/pos/test`, `apps/api/test`, `packages/domain/test`). CSS: a new
`apps/pos/src/home/home.css` imported by your component.
**Not yours:** `apps/pos/src/order/Ticket.tsx`, `ticketView.ts` (w45);
`apps/pos/src/customers/**` (w47). Use the customer sheet as it is, through its props.

**The main menu** (replaces "Start a new order" as the first screen after sign-in):
large tiles in a logical order, each with a picture from `apps/pos/src/icons/FoodPictures.tsx`
or a plain glyph: **Take an order**, **Open orders**, then what the POS already has
(Dispatch, Driver shifts, Print manager, My shifts, AI orders when waiting), and for staff
with the right permission the back office: **Master files** (the menu editor), **Reports**,
**Settings**. The back office is another app: link to `/admin/` in a build and to
`VITE_ADMIN_URL` (default `http://localhost:5174`) in dev; open it in the same tab. Show a
back office tile only when the signed-in principal has the permission its tab needs (read
how `apps/admin/src/components/App.tsx` decides; do not edit that file). Keep every existing
function key and the incoming-calls and AI-order banners working.

**Order type last.** "Take an order" opens order entry on the Pizza category with no type
asked. The draft still needs a type in its data: start it as PICKUP exactly as today, but
treat the type as *not yet chosen* on the screen until the cashier picks one. When the
cashier presses Send to kitchen, Send & pay or Pay (and the type is not yet chosen), show
one "Finish order" step: Pickup, Delivery, Dine-in, Future (the same four, same keys), then
what that type needs:
- Delivery: a customer with an address (the existing delivery sheet and its fee quote).
- Pickup and dine-in: a customer with a phone number (the existing customer sheet). Dine-in
  keeps its optional table number.
- Future: the existing schedule step.
Then the send or pay the cashier pressed goes ahead without a second press. An order that
came with its type fixed (website, phone assistant, an incoming call picked up as delivery)
skips the question. Changing the type afterwards stays possible.

**The hub enforces it.** In the send path (`submit` in `apps/api/src/orders/service.ts`):
a staff-entered PICKUP or DINE_IN order needs a customer on the order who has at least one
phone number; refuse with 422 `ORDER_CUSTOMER_REQUIRED` (no customer) or
`ORDER_CUSTOMER_PHONE_REQUIRED`. Delivery already needs a customer and address: keep it.
Website and phone-assistant orders carry their own contact details: read how those channels
store the name and phone and do not break them (their existing tests must still pass). Make
the rule a location setting `orderRules.requireCustomer` defaulting to **on**, if a settings
store already exists for such flags (find how `customerMessages.enabled` is stored and do the
same); if adding the setting is more than a small change, hard-code it and say so.
Many existing tests send pickup orders with no customer: give the shared test helpers a
default customer rather than loosening the rule, and list what you changed.

Checks: `app-pos`, `app-api`, `domain`, `contracts`.

## w45 (screen only): the ticket shows the recipe and every change

**Goal.** On the left ticket, a specialty pizza lists its ingredients, and each change shows
as a minus or a plus with its price.

**You own:** `apps/pos/src/order/Ticket.tsx`, `apps/pos/src/order/ticketView.ts`, a new
`apps/pos/src/order/ticket-lines.css` if needed, and their tests in `apps/pos/test`.
**Not yours:** everything else. No contract, pricing or server change: all you need is
already on the priced line (`PricedLineSchema` in `packages/contracts/src/quote.ts`:
`components[]` with kind INCLUDED / MODIFIER / SUBSTITUTION / HALF_AND_HALF, label, cents,
portion, action; `kitchen.modifiers[]`). Read `packages/pricing/src/engine/lines.ts` to see
what each kind means. If something truly is missing, say so in your report.

**What the cashier sees** under a pizza line:
- The specialty's own ingredients, one compact wrapped line in quiet text:
  `Pepperoni, Salami, Sausage, Linguica, Mushroom, ...`.
- A removed ingredient: `- Mushroom` (and it leaves the list above, or is struck through:
  pick one and keep it).
- An added ingredient with the hub's price: `+ Bacon $3.10`. An included or free one shows no
  price. Extra and light: `+ Extra cheese $3.10`, `Light sauce`.
- Half and half: a `Left half: Combination` block and a `Right half: Italian Delight` block,
  each with its own ingredients and its own minus and plus lines. A change on the whole pizza
  goes under `Whole pizza`.
- A build-your-own pizza lists its toppings as plus lines with prices.
- Non-pizza items keep what they show now (the sandwich's forced choice and so on).
Every amount shown is one the hub sent (`components[].cents`); never add, split or compute a
price on the screen. An unpriced draft line (before the first quote returns) shows names
without prices. The line total stays as it is. Keep the yellow draft-line style and the
existing accessible names; long lists must not push the totals off a 1024 by 768 screen (the
ticket body scrolls).

Checks: `app-pos`.

## w46 (kitchen paper): recipe quantities on the kitchen ticket

**Goal.** The kitchen ticket prints how many ounces of each ingredient go on each pizza, from
the owner's recipe file `docs/discovery/recipe-database-2026-11-11.csv`.

**You own:** migration `packages/database/migrations/2026111101_recipe_portions.ts`,
`packages/database/src/schema.ts`, `packages/database/src/production/recipe-portions.ts`,
`packages/database/src/production/routing.ts`, the `recipes` subcommand in
`packages/database/src/cli.ts` (beside `printers`; touch nothing else there),
`packages/contracts/src/recipe-portions.ts`, `packages/printing/src/kitchen.ts`, a mapping
file `packages/database/src/production/recipe-names.ts`, and tests in those packages. Also
`docs/specifications/RECIPE_PORTIONS.md` (new, one page) and one paragraph in
`docs/runbooks/hub-install.md` on loading the file.
**Not yours:** pricing, the menu document, the POS, the API routes.

**The file.** Columns: Pizza, Ingredient, ounces for XL, L, M, S, P (personal), then cost
columns. **Import only the ounces. Never read, store or print the cost columns**: food cost
is not part of this system. Rows with a blank size mean that size does not exist for that
item. "BYO" rows are the per-topping amount on a build-your-own pizza; Dough, Pizza Sauce
and Cheese under BYO are the base.

**Store.** One table, location-scoped: recipe key (a menu item id or `byo`), ingredient key
(a menu modifier id where one exists, else a plain name such as Dough), size key, and
thousandths of an ounce as an integer (no floats). `pnpm hub:setup recipes --file <csv>`
replaces the location's rows in one transaction and prints a summary: rows loaded, and every
row it could **not** match to the published menu, by name. It never guesses: unmatched rows
are skipped and listed. Match names through `recipe-names.ts` (an explicit table: e.g.
"Italian" to the item named Italian Delight, "Pork Roll" to Ham, "All Meat" to All Meat
Combo), read against the menu in `packages/testing/src/menu/cassidys-menu.ts`; where you are
not sure two names are the same thing, leave it unmatched and list it in your report. Pan
sizes use the same ounces as their regular size unless the file says otherwise (say so in
the spec). Sandwiches, salad, twists, breadsticks and garlic bread: load them if they match
a menu item; they print no quantities in this wave unless trivial.

**Print.** `kitchenTicket` gets the quantities as optional data on its input (the pure
printing package does no database work; `routing.ts` looks them up when it builds the
kitchen order). For a pizza line, each ingredient line carries its amount at the right,
e.g. `Pepperoni            1.5 oz`. Rules:
- A specialty prints its recipe ingredients with amounts (today the ticket prints only the
  changes: the recipe list is new; keep the existing removal and MODIFIED emphasis exactly).
- An added topping prints the BYO amount for that size.
- A half: half of the whole-pizza amount, under its LEFT or RIGHT heading.
- Extra: 1.5 times; light: half. These two factors are constants in one place with a
  comment that the owner has yet to confirm them (Q-67).
- A removed ingredient prints as it does today, with no amount.
- Round to the nearest 0.05 oz for printing; print `1.5 oz`, `0.75 oz`, `12 oz`.
- No recipe loaded, or an ingredient with no amount: the ticket prints exactly as it does
  today. A missing amount must never drop or reorder a line.
- Lines must fit the printer's columns (the printer row's `columns`, 42 or 48): name left,
  amount right, wrap the name if it is long.
Keep every existing kitchen ticket test passing unchanged where no recipe data is given.

Checks: `database`, `printing`, `contracts`.

## w47 (privacy, order state): customer file fix, address suggestions, delivery radius

**Goal.** (1) A cashier can always save a customer and is told plainly what is missing.
(2) Typing an address offers suggestions from a lookup service. (3) The owner can set a
delivery radius, and the hub already refuses delivery outside the zone.

Read first: `docs/specifications/GEOCODING.md`, `docs/specifications/DELIVERY_ZONES.md`,
Q-34 in `docs/OPEN_QUESTIONS.md`. A great deal exists: the geocoder port and cache, zone
matching with radius shapes, and the delivery quote that blocks `OUT_OF_ZONE`. Build on
them; do not build a second system.

**You own:** `apps/pos/src/customers/**`, `apps/pos/src/api/customers.ts`,
`packages/contracts/src/customer.ts`, `packages/contracts/src/address-suggest.ts`,
`packages/domain/src/customers/address-suggest.ts`, `apps/api/src/routes/customers.ts`,
`apps/api/src/routes/geocoding.ts`, a new `apps/api/src/routes/address-suggest.ts`,
`apps/api/src/customers/**`, `apps/api/src/app.ts` (only to register your route and pass its
provider), anything new under `packages/integrations/src/address/`, the admin files for the
radius setting (find where delivery zones are edited in `apps/admin`; if nowhere, a new
`apps/admin/src/components/sections/DeliveryAreaSection.tsx` mounted where the menu editor
lists its sections), and tests. Docs: update the two specs.
**Not yours:** `apps/api/src/orders/**`, `apps/pos/src/order/**` (w44), pricing.

**1. The customer file.** The owner got stuck: he typed the street into "Label" and left
"Street" empty; the sheet showed one terse `Check <path>` message. Fix the form, not the
rule:
- Field order and names as a person writes an address: **Street address**, Apt / unit, City,
  State, ZIP. "Label" becomes an optional "Name for this address (Home, Work)" at the end.
  Country is not shown: it is the shop's country.
- City and state are pre-filled from the shop's own address when the location has one
  (find where the location's address lives; if it has none, leave them empty).
- Every problem is shown at once, next to its field and in a summary, in plain words
  ("Enter the street address"), and focus moves to the first one.
- A customer can be saved with just a name and a phone number. An address row left
  completely empty is dropped, not an error.
- Phone: accept what a cashier types (`559-555-0101`, `(559) 555 0101`) and say plainly when
  it is not a phone number.

**2. Suggestions.** A port `AddressSuggester` in the domain file, a strict contract, and
`POST /v1/address-suggestions` (paired terminal, staff with `CUSTOMER_VIEW`, rate-limited
per device, input: the typed text of at least 4 characters and nothing else; the hub adds
the shop's own coordinates as a bias when it has them). It returns up to 5 suggestions as
structured fields (street, city, state, ZIP) plus coordinates when the provider gives them.
The same privacy rules as the geocoding spec: only the typed address text leaves the hub,
never a name, phone or id; nothing is logged; the key stays on the hub; provider errors
never reach the screen as raw text. **No provider is configured**: with none, the route
answers `NOT_CONFIGURED` and the form simply has no suggestions (typing by hand still
works). Write the adapter port and a fake for tests. Do **not** sign up for, call or add a
key for any real service: the owner has to choose and pay for one. If, and only if, the
geocoding spec already names a provider whose terms allow stored results (it shortlists
Mapbox Permanent and Geocodio), you may write that adapter against its public documentation,
tested only against recorded fixtures you write by hand, switched on only by an env key that
is absent; say clearly in your report that it has never talked to the real service.
On the form: suggestions drop under the street field as the cashier types (debounced,
cancellable, keyboard and touch, 56 px rows); picking one fills street, city, state and ZIP.

**3. The radius.** The zone model already supports a radius with a centre. Give the owner a
plain way to set it in the back office: the shop's address (or its latitude and longitude
until a lookup service is chosen), a radius in miles, saved as the single active delivery
zone through the menu draft and publish path that zones already use. Owner or manager
permission as the menu editor requires. With no radius set, nothing changes from today.
State in the spec what happens when an address cannot be located (the existing blocked
reasons); do not change that behaviour in this wave.

No migration is expected. If you need one, name it
`2026111102_<what>.ts` and tell the lead which columns to add to `schema.ts`.

Checks: `app-pos`, `app-api`, `app-admin`, `contracts`, `domain`, and `integrations` if touched.
