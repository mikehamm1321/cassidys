# Sales reports (M9-T07)

What the owner and managers read to see how the shop is doing: what sold, what was given
away, when it was busy and where orders came from. For managers and the owner
(`REPORTS_VIEW`); cashiers cannot open them.

## What counts

- **Orders:** every order sent to the kitchen whose **business date** is in the range,
  except cancelled orders. A business day runs from the 4 AM cutoff to the next 4 AM in the
  shop's time zone, so a 1 AM Saturday order belongs to Friday. Drafts never count.
- **Gross:** line totals before discounts (what the menu prices add up to).
- **Discounts:** coupons, deals and manual discounts, as positive amounts.
- **Net:** gross minus discounts, **before tax and fees**. Shares, hourly figures and the
  average ticket use net.
- **Tax, fees and total** are in the totals for reconciling with the daily close.
- **Refunds** (owner decision Q-128): money given back on a sale, counted on the **business
  day it was given**, whatever day the order was sold, as the daily close and the
  bookkeeper's journal date it. A refund recorded after an order was completed (Cash or
  Credit) and a card refund the card company confirmed; never a test card. Shown on their
  own line, with their count.
- **Net after refunds:** net minus the refunds given on those days (the journal's sales less
  discounts less "Refunds given"; tax stays as charged). Gross, discounts and net do not
  take refunds off, so earlier figures did not move when refunds came in.
- Refunds are never spread over items: the product mix, menu groups, pizzas and toppings
  stay as sold.
- An undone payment ("wrong button", "not paid" or "money given back") is not a refund: it
  stays under payments undone in the operations report. One definition for all of this lives
  in `packages/database/src/reports/counted.ts`; see wave R1 below.

All money is integer cents in the data and plain dollars in CSV (`102.87`).

## Sections

| Section | Rows | Sorted |
|---|---|---|
| Product mix | Item and size: quantity, gross, discounts, net, share of net. A split pizza is its own row ("½ Combination / ½ Hawaiian") | Best sellers by net first |
| Discounts | Kind (coupon, manual, deal…) and label: times used, orders, amount given | Largest first |
| Hourly | All 24 hours by the hour each order was **sent** (not started), in the shop's time zone: orders and net | 00:00 to 23:00 |
| Channels | Channel (counter, phone, AI phone, web) and order type (pickup, delivery…): orders, net, average ticket (rounded half up) | Largest net first |

## Using it

- `GET /v1/reports/sales?from=2026-11-01&to=2026-11-30` returns all sections as JSON
  (`SalesReportSchema` in `@cassidys/contracts`). A range covers at most 366 days.
- `GET /v1/reports/sales/<section>.csv?from&to`, where section is `product-mix`,
  `discounts`, `hourly` or `channels`, downloads that section as CSV, named for example
  `product-mix-2026-11-01-to-2026-11-30.csv`.
- CSV is safe to open in Excel: a text cell that would start a formula (`=`, `+`, `@`, a
  tab, or `-` unless the whole cell is a plain number such as `-3.00`) gets a leading
  apostrophe.
- The admin app's **Reports** tab (M9-T07b, managers and the owner) shows these with quick
  ranges (today, yesterday, last 7 days, this month) or any two dates, an hourly bar
  chart of the open hours, and a Download CSV button on each section.

## For ProfitPlus

The Reports tab also downloads the ProfitPlus sales file (M9-T06): items and toppings by
day and size, with split pizzas counted as their sections. See `PROFITPLUS_EXPORT.md`.

## Tested

`apps/api/test/reports-pg.test.ts` makes real orders through the API on Cassidy's menu
(a discounted counter order, a phone order, a later counter order, a draft, a cancelled
order, an order the day before) and checks every number against hand arithmetic from
the price list. Planted bugs it catches: cancelled orders counted, hours in UTC, the
average rounding down, an unlimited range, a cashier allowed in, and the CSV formula
guard switched off. Not covered by a test: the filter that leaves zero-amount
adjustments out of the discount list (none occur in the test orders).

## Wave 10 (2026-11-11): against the best pizza POS systems

The owner asked for our reporting to be compared with the best modern pizza POS systems
(Toast, Square, SpeedLine, HungerRush and the like; the lead's own knowledge of them, not a
fresh survey) and the gaps closed. We already had sales totals, product mix, hourly sales,
channels, discounts, labor against sales, the daily close, tips, card settlement and the
bookkeeper and ProfitPlus exports. Four reports were missing and are now built. Each is
read-only (`REPORTS_VIEW`, at most 366 days, one read-only snapshot), counts orders exactly
as the sales report does (a test in each holds it to the sales report's totals), and shows on
the Reports view under the same dates.

| Report | Route | What it answers |
|---|---|---|
| Trend | `GET /v1/reports/trend` | Sales day by day beside the same number of days before; net sales, orders and average ticket with the change; sales by menu category and pizza size; the 20 most ordered toppings (topping groups only; a half counts as half; a specialty's own toppings count); orders by weekday and hour. |
| Operations | `GET /v1/reports/operations` | Per employee: orders taken, net sales, average ticket, discounts given, orders cancelled, payments undone, refunds recorded, No Sale presses. Cancellations and refunds by reason (fixed reasons only; a typed reason counts as Other), how customers paid (agrees with the daily close for a day), discounts as a share of gross. Website and phone-assistant orders have their own rows, never a person. Orders follow their business date; money follows the day it was recorded, as the daily close does. |
| Service | `GET /v1/reports/service` | Kitchen time (sent to Ready: median and 9 in 10) overall, by order type and by hour; pickup time to hand-over; delivery: waiting for a driver, on the road, door to door, and how many took over 45 minutes; each driver's deliveries and times. Only steps the hub records are timed; an order missing a step is left out of that figure and counted as not measured. No driver tips: with cards on the shop's Echelon terminals the hub cannot tie a tip to a driver truthfully. |
| Customers | `GET /v1/reports/customers` | Needs `CUSTOMER_VIEW` as well. Customers who ordered, new and returning, the repeat rate, the 20 best customers, how often they order, and regulars who stopped ordering (ranges of two weeks or more). Names only: never a phone, address or note. Only orders with a customer record count; nobody is matched by phone or name; erased customers fall under orders with no customer. |

The screen draws all of them with one chart kit (`apps/admin/src/components/reports/charts.tsx`):
one maroon for the chosen dates, grey for the dates before, the same numbers in a table or in
hover text. A row of jump links follows the page as it scrolls.

Not built, on purpose: food cost and inventory (the owner removed inventory; ProfitPlus does
it from our export), and emailed or scheduled reports (needs an email service: an account and
a cost, the owner's call).

Assumptions the owner may want to change: "Ready" is the POS Ready press (if staff press it
late, kitchen time reads long); a late delivery is over 45 minutes door to door; "new" means
no earlier counted order; the previous period is the same number of days ending the day
before the first date.

## Wave 16 (2026-11-13): the business summary

The owner asked for a business summary with the day's sales, sales by channel, the menu mix
and a breakdown by menu group, specialty, ingredient and item. It is the first section of the
Reports view, **Business summary**, for the dates chosen there (Today by default).

`GET /v1/reports/summary?from&to` (`SummaryReportSchema`, `REPORTS_VIEW`, at most 366 days,
one read-only snapshot). It counts nothing a new way: its totals, channel rows and product mix
are the sales report's own, run inside the same snapshot; menu groups and toppings follow the
trend report. Tests hold every table to the sales report to the cent.

| Part | What it shows |
|---|---|
| The day's sales | Net sales, gross, discounts, tax, delivery fees (fees of kind delivery; a service fee is not one), orders, average ticket (net per order, half up), items per order (order line quantities per order, two decimals). Each beside the same number of days just before: the change in money (or count) and in percent. With no counted orders before, it says "No earlier sales to compare" and shows no change. |
| Sales by channel | Counter, phone, AI phone and web, always all four: orders, net, share of net, average ticket. |
| Sales by order type | Pickup, delivery and dine-in, always all three, the same columns. |
| Menu groups | The menu's categories (from the menu version each order was priced on): units, share of units, net, share of net. A split pizza is in its line's group (Build Your Own), as in the product mix and the trend. |
| Pizzas | Each specialty (an item with a recipe) and build your own (no recipe). A split pizza counts each section as its share (a half 0.5, a third 0.33, a quarter 0.25, kept exactly in twelfths) times the quantity, and its line's net is shared the same way to the cent (a leftover cent to the larger remainder, then the first section). Pizzas, share of pizzas, net, share of pizza net, and the split by size. |
| Toppings | Every topping ordered (not a top 20), in whole pizzas, counted exactly as the trend report counts them (a test holds the two together): "in a recipe" is a specialty's own topping left as it comes; "added by the customer" is one the order names: added, swapped in, or a recipe topping made extra or light (extra pepperoni on a Combination is one pepperoni, the customer's). Extra (with double) and light are shown as parts of the count. Removed ("No onion", at its portion) is its own count and never part of the times; a swap counts the new topping, not a removal. Counts only: no ounces, no cost. |
| Items | The product mix (every item and size) with its share of units as well as of net; ranked by net or by units. |

CSV: `GET /v1/reports/summary/<file>.csv?from&to`, where file is `channels`, `order-types`,
`menu-groups`, `specialties` (an "All sizes" row per pizza, then a row per size), `ingredients`
or `items`; named for example `specialties-2026-11-09-to-2026-11-09.csv`. Pizza and topping
counts are decimals (`2.5`, `0.333`), money in dollars, shares in percent.

Tested in `packages/database/test/report-summary.test.ts` (orders written through the order
store with hand-priced lines: a discounted order with extra and no-onion, a half-and-half with
light pineapple on a delivery, thirds with a removal and an added topping, a cancelled order, a
draft, another shop, the day before, and an empty range; every number by hand) and
`apps/api/test/report-summary-pg.test.ts` (orders priced by the API, the CSV text, managers
only, the range rules).

Assumptions the owner may want to change: build your own means a pizza with no recipe; a
whole-pizza "No sausage" counts as one whole removal even on a split pizza; "items" are order
line quantities (a free ranch is not one).

## Wave 16 (2026-11-13, w53): deliveries, dayparts, coupons, comparisons, CSV

**Deliveries** (`GET /v1/reports/delivery?from&to`, `DeliveryReportSchema`, `REPORTS_VIEW`, at
most 366 days, one read-only snapshot), the "Deliveries" panels after kitchen and delivery
times. A delivery is a counted order (as above) of type delivery. Times are the service
report's: delivered is the stop the driver marked delivered; on the road runs from when that
trip left; door to door from when the order was sent to the kitchen (first OrderFired).

| Part | What it shows |
|---|---|
| Totals | Deliveries, their net sales and share of all net sales, delivery fees (fees of kind delivery on those orders), average delivery ticket. Equal to the summary's delivery order type and delivery fees (a test holds them). |
| Promised against delivered | `orders.promised_at` against delivered. On time is delivered at or before the promise. An order not delivered yet, or with no promised time, is "not measured", never on time. Average lateness of the late ones. |
| Late deliveries | Order number, promised, delivered, minutes late (rounded up), the latest first, at most 100. No customer name or address. |
| By driver | Deliveries, trips (runs with at least one delivered stop), stops a trip, average on the road and door to door, on time. No tips (as decided above). Counts agree with the service report's drivers. |
| By zone | The zone recorded with the order (the hub's delivery evidence on its newest revision); "No zone recorded" last. Fees, deliveries, sales, on time, door to door. |
| By distance | Straight-line miles from the shop: under 1, 1 to under 2, 2 to under 3, 3 or more (a mile is 1609.344 m). Only orders with a stored position; it says how many had none. The shop's position is the route-suggestion setting, else the first round delivery zone's centre; without one there are no distances. |
| By hour | The hour each delivery was sent, as the hourly sales section finds it. |

Note the two "late" figures: the service report's late delivery is over 45 minutes door to
door; here late means after the time the customer was promised.

**Parts of the day** on the summary: before lunch (from the 4 AM cutoff), lunch, afternoon,
dinner and late (to the cutoff), by the time each order was sent, so they add up to the hourly
section. The starts live in the shop's settings, `locations.settings.reportDayparts`
(`{ "lunch": "11:00", "afternoon": "14:00", "dinner": "17:00", "late": "21:00" }`, the
defaults); times that do not follow one another from the cutoff are ignored for the defaults.
There is no settings screen for them yet. Orders, net, share, average ticket.

**Coupons and discounts** on the summary: each kind and label the discount section lists:
times used, discount given, the orders it was on and their net sales, their average ticket and
the average of the other orders ("—" when every order used it). Adds up to the discounts.

**Compared with the days before**: the operations, service and customer reports carry
`comparison` (the summary's one comparison, the same number of days just before, in the same
snapshot): orders, net, average ticket, discounts, cancelled, refunds, payments undone and No
Sale; kitchen median and 9 in 10, door to door, on the road, deliveries and late deliveries;
customers, new, returning, repeat rate, their sales and average. A time or ratio not measured
on either side has no comparison.

**CSV** for the rest, with the same dates, permission and rules as the report:
`/v1/reports/trend/<days|categories|sizes|toppings|busy>.csv`,
`/v1/reports/operations/<employees|tenders>.csv`, `/v1/reports/service/<kitchen|drivers>.csv`,
`/v1/reports/customers/<top|lapsed>.csv` (names only, `CUSTOMER_VIEW` as well),
`/v1/reports/delivery/<late|drivers|zones|distances|hours>.csv`, and on the summary
`dayparts` and `coupons`. Times in minutes with one decimal. A summary CSV builds only the part
its table needs (not the period before, not every cart).

**Fixes from the review of w52.** The trend report and the summary count toppings with one
tally (`reports/toppings.ts`). On a split pizza a topping on the whole pizza covers every
section, so a section whose recipe has it does not count it again: half Combination, half
Cheese with extra pepperoni on the whole is one pizza of pepperoni, all the customer's (it was
1.5). The pizzas table splits sizes by the size's id (a renamed size stays one row, under its
newest name). The CSV guard now quotes any text cell that starts with a minus and is not a
plain number (`-1+1` gets its apostrophe; `-3.00` does not). Share columns say that rounded
shares may not add to exactly 100%.

Tested in `packages/database/test/report-delivery.test.ts`, `report-summary-w53.test.ts`,
`report-trend.test.ts` and the service, operations and customer store tests (every figure by
hand), the `apps/api` route tests (CSV text, managers only, ranges, only the part built) and
the admin screen tests.

Owner questions, with the default built: the daypart hours (11, 2, 5, 9); a whole-pizza
topping on a split pizza counts once (1.0, not 1.5); on time means at or before the promised
minute, with no grace; distance bands stop at "3 or more".

## Wave R1 (2026-11-29): numbers that agree with the daily close

From the reporting audit (`docs/audits/REPORTING_AUDIT_2026-11-29.md`, C1 to C4) and the
owner's answer to Q-128: "a refund counts on the day the refund was given, as the daily close
does."

**One definition** (`packages/database/src/reports/counted.ts`, its header states the rule
with the daily close's own lines). Every store (sales, summary, trend, operations, delivery,
customers, service, staffing history) takes its orders from it: business date in the range,
not a draft, not cancelled. The refunds are the ones the daily close turns into money returned
on that day, less what is not a refund of a sale:

| Record | Daily close | Journal | Reports |
|---|---|---|---|
| Recorded refund (Cash or Credit back on a completed sale) | Money returned on the refund's day | "Refunds given" on that day; tax stays | **Refund** on that day |
| Card refund the card company confirmed | Money returned (a test card on its own line) | "Refunds given" | **Refund** (never a test card) |
| Undo with "money given back" | Money returned | Not a refund (the order owes again, or a cancelled order stops holding money) | Payments undone, never a refund |
| Undo "wrong button" or "not paid" | Lowers what was received | Not a refund | Payments undone |

The close never takes money returned off its sales; for one day its shop money returned is the
reports' refunds plus the undos with "money given back" on Cash, Credit and the card reader.

**New figures** (the hub always sends them; in the contracts they are optional, so a screen
built before them still reads):

- Sales report totals (and so the summary's totals): `refundCount`, `refundCents`,
  `netAfterRefundsCents`.
- Summary figures, against the days before: `refundCents`, `refundCount`,
  `netAfterRefundsCents`.
- Trend: the same three on its totals, on each day and on the days before.
- Operations: `netAfterRefundsCents` on each row (the net of the orders it took less the
  refunds it recorded) and on the totals, and in the comparison. Its refunds were already
  these; they now come from the same definition.
- CSV: `trend/days.csv` gains Refunds, Net after refunds, Refunds before and Net after refunds
  before; `operations/employees.csv` gains Net after refunds. Both are added at the end, so
  every earlier column keeps its place.

**Cancel after the sale** (Q-81). The daily close reads each day as it stood at its end. An
order cancelled on its own business day is not a sale that day (a void) in the close, the
journal and the reports alike. Cancelled on a later business day, the close keeps the sale on
its day and shows the cancel on the later day as a change to an earlier order (less its net,
tax, fees and total; one more void); the journal does the same. The money handed back is an
undo with "money given back". The reports read each order as it is now, so they leave the
order out of its own day altogether: a report of that earlier day alone no longer shows the
sale the close kept, while over a range that holds both days the net agrees. Moving that sale
back to its day would change figures already reported, so it is a question for the owner
(asked by the lead), not built. A refund recorded after an order was completed cannot be
followed by a cancel (the hub refuses it), so a refunded order always stays counted.

**Isolation** (C4). Every report store reads in one read-only repeatable-read snapshot (the
sales, operations, service, settlement, tips, daily close preview and review now say so;
the others already did). The report routes (sales and its CSV, journal, ProfitPlus, summary,
trend, operations, service, delivery, customers, and their CSV) use their own database pool
(`REPORT_DB_POOL` in `apps/api/src/app.ts`: two connections, each statement cancelled after
15 seconds), so a long report waits for its own connections and never takes one the counter
needs. The daily close, its payment list and the card settlement stay on the hub's pool (they
belong to closing the day).

**Tested.** `packages/database/test/report-reconciliation.test.ts` builds one hard day: the
night the clocks go back (a 25-hour business day, Saturday 2026-10-31), a refund given that day
on Friday's order, a partial refund, a cancel after the sale with the cash given back, a
payment by customer credit, a split cash and Credit payment, a half-and-half pizza, an order
cancelled before payment, a draft, and two orders at 1:30 AM (before and after the clocks go
back, both Saturday's). Every figure is worked out by hand, and the summary, sales report,
trend day, operations totals, daily close and journal are held to each other to the cent for
net, refunds, tax and each tender. A second case checks Friday keeps its full sale (its refund
is Saturday's); a third shows the cancel after the sale on a later day as described above.
Planted bug it catches: refunds dated by the order's day instead of the day given.
`apps/api/test/report-pool-pg.test.ts` checks the report routes go through the reports' pool
and never hold more than two connections (planted bug caught: reports on the hub's pool).

Known differences from the daily close and journal (independent review, 2026-11-29; Q-131):
an earlier day's order changed or cancelled on a later business day shows at its new amounts on
its own day here, while the close keeps that day as it stood (over a range holding both days
the figures agree); and the journal counts a refund on a Stripe TEST card as "Refunds given"
while these reports leave test cards out (card refunds are TEST-only and Stripe is off at the
shop, so this shows only on a practice hub). The reports' pool waits up to 30 s for one of its
two connections, so a tab asking for three reports at once queues instead of failing.

Not done here: the 12-terminal rush step with a 366-day report (the audit's R1 item 4) needs
the load-test harness; the delivery and customer reports count orders the same way but carry
no refund figures (a refund is not tied to a delivery or a customer in these totals).

## Overview and Needs a look (2026-11-29)

From the reporting audit (`docs/audits/REPORTING_AUDIT_2026-11-29.md`, G9, G11 and wave R2
item 2) and the owner's answers Q-129 (labor target 26%) and Q-130 (a late delivery is over 45
minutes door to door, sent to the kitchen to delivered).

**`GET /v1/reports/overview?from&to`** (`OverviewReportSchema`, `REPORTS_VIEW`, at most 366
days, one repeatable-read, read-only snapshot). It counts nothing a new way: the summary, the
service report, the exceptions report and (for the owner) the labor hourly report run as they
are inside the same snapshot, and the Overview takes their figures.

| Tile | Where it comes from |
|---|---|
| Net sales, orders, average ticket, each with the change | The summary's figures and its comparison (the same number of days just before) |
| Late deliveries and their share | Deliveries whose door to door is over the setting's minutes, counted from exactly the rows the service report times (the service report counts late only at 45 minutes; a test holds the two equal at 45). Null with no delivery orders. With the change against the days before |
| Kitchen 9 in 10 | The service report's sent-to-Ready 90th percentile and its comparison |
| Labor % against the target | Owner only (`PAY_RATES_MANAGE`, Q-45): the labor hourly report's totals for the dates. Absent for anyone else, never sent empty. Over 62 days (the labor reports' limit) it says so and gives no figure |

**Needs a look** is a list of fixed rules, in this order. Each item carries the rule's id, a
plain sentence, the figure, the threshold (each with its unit) and the report tab that shows
the figures behind it. The rules only compare report figures with thresholds; they work out
no money of their own. No AI.

| Id | Fires when | Threshold | Tab |
|---|---|---|---|
| `labor-above-target` | Labor % for the dates is above the target (owner only) | `reportTargets.laborTargetBps`, default 26% | Labor |
| `labor-hours-above-target` | Any hour of the day (the labor hourly report's rows) has labor % above the target; an hour with no sales has no labor % and is not listed (owner only) | the same target | Labor |
| `late-deliveries` | Late deliveries are above 10% of deliveries | 10% | Delivery |
| `kitchen-slow` | The kitchen's 9 in 10 is over 25 minutes | 25 minutes | Kitchen |
| `discounts-high` | Discounts are above 10% of gross sales | 10% | Money & exports |
| `refunds-up` | Refunds (the exceptions report's count) are at least 3 and at least 50% more than the days before (any number from none before) | the larger of 3 and 1.5 × before, rounded up | Loss prevention |
| `cancelled-after-sale-up` | The same for orders cancelled after the sale | the same | Loss prevention |
| `exception-above-usual` | The exceptions report marks an employee "above usual" for a kind: one item per person and kind, worded "To review" | twice the shop's usual rate for the kind | Loss prevention |
| `net-sales-down` | Net sales are down more than 15% on the days before (only when the days before had sales) | −15% | Sales |

"Above" and "over" are strictly past the line (10.00% exactly does not fire); the two rise rules
fire at a rise of 50% or more. The fixed thresholds live in one place,
`NEEDS_A_LOOK_THRESHOLDS` in `packages/database/src/reports/overview.ts`; the labor target and
the late minutes are the settings below. A rule whose figure was not measured (no sales, no
deliveries, nothing timed, nothing before) does not fire.

The Overview tab shows the late-delivery, kitchen and labor figures as a second row under the
business summary's headline figures, then the list: each item a warning mark, the word
"Check:", the sentence, and a button ("Open Kitchen") that opens its tab through the address
(`?tab=`, keeping the dates; Back returns). With nothing to show it says "Nothing needs a look
for these dates."

**Settings: report targets** (`GET` and `PUT /v1/store-settings/report-targets`, Idempotency-Key
on the save, `REPORTS_VIEW`; its own route so `GET /v1/store-settings` keeps its shape). The
Settings tab's "Report targets" section:

- "Labor target (% of net sales)": `locations.settings.reportTargets.laborTargetBps`, 0 to
  10000, default 2600 (the key the labor hourly report already reads). Only someone with
  `PAY_RATES_MANAGE` sees and changes it; a manager's save sends it back unchanged, and a
  change without the right is refused (403 `OWNER_ONLY`).
- "A delivery is late after (minutes, sent to delivered)":
  `reportTargets.lateDeliveryMinutes`, 10 to 180, default 45.
- The starts of the parts of the day: the existing `reportDayparts` key with its own rules (a
  screen for it, nothing more). A save whose starts do not follow one another from the
  business-day cutoff is refused rather than stored and ignored.

Every field is required on a save. Each target is read on its own: a field missing or out of
range is its default, as the labor report reads it. The section says "Not saved yet" when
neither key is stored and "could not be read" when anything stored under either key did not
pass (the values the reports use now are shown). Its revision covers both keys; a save from a
section someone else saved since is refused with 409 `SETTINGS_CHANGED`. A save is one audit
entry (`REPORT_TARGETS_SETTINGS_CHANGED`, before and after of both keys) and rewrites only
those two keys.

Tested in `packages/database/test/report-overview.test.ts` (each rule at its edge, on figures
written by hand; against the database: every tile worked out by hand, the labor parts absent
for a manager, the settings moving the lines, the late count equal to the service report's at
45, one snapshot), `apps/api/test/report-overview-pg.test.ts` (the route, its permissions and
ranges, the settings' validation, defaults, owner-only labor target, revision, idempotency and
audit) and the admin screen tests `report-overview.test.tsx` and `report-targets.test.tsx`
(under StrictMode).

Owner questions, with the default built: an hour with labor but no sales is not listed as
above target (it has no labor %); "up by 50%" fires at exactly 50%; the labor target is the
owner's to change.

## Drill-down and comparisons (2026-11-29)

From the reporting audit (`docs/audits/REPORTING_AUDIT_2026-11-29.md`, G7 and G8, waves R5
and R6) and the refunds of wave R1 (Q-128), now on screen. Card RPT-R56.

**Refunds on screen.** The business summary shows **Refunds** and **Net after refunds** beside
net sales, each against the dates compared with. Net sales stays the headline figure; under it
the screen adds "Refunds $x" only when money was given back on these dates. Sales by day has
Refunds and Net after refunds columns; Sales by employee has Net after refunds (the net of the
orders a person took less the refunds they gave) when the hub sends it. The (i) beside Refunds
reads "Money given back on these dates, whatever day the order was."

**Compare with** (`&compare=` on `GET /v1/reports/summary` and `GET /v1/reports/trend`, and
their CSV; `ComparedReportQuerySchema`). The date bar has a "Compare with" select, kept in the
address (`&compare=weekday4`; the default leaves it out, and Back returns to the choice before):

| Choice | `compare` | The dates compared with | The figure before |
|---|---|---|---|
| Days before | `previous` (default) | The same number of days just before | As before |
| Same weekdays, last 4 weeks | `weekday4` | The same dates moved back 7, 14, 21 and 28 days (a range longer than a week moves by its length rounded up to whole weeks: 10 days by 14, 28, 42 and 56), so the weekdays match and nothing overlaps | The average of the weeks that had counted orders (a week with none, the shop shut, is left out): money rounded half up to the cent, counts to one decimal (`beforeTenths`: 2.3 orders), the average ticket and items per order from those weeks' totals |
| Last year | `lastYear` | The same dates 52 weeks (364 days) back, so a Friday compares with a Friday, not the same calendar date | As before |

Every report says what it compared with: `compare` (`mode`, the `ranges` with `hadSales`, and
`used`, the weeks averaged), `previous` is the nearest of those ranges, and every delta label
names it ("against the same weekday over the last 4 weeks (average of 3)", "against the same
weekday last year, Fri 28 Nov 2025"). With no counted orders in any of the ranges the screen
says "No earlier sales to compare", as before. On the trend, `previous.days` has one day for each
chosen day (weekday4: each the average of the same weekday in the weeks used, with
`ordersTenths`), and the totals are averaged on their own, so a day's rounding may differ from
the total's by a cent. The CSV's "Orders before" column is the whole number. Only the summary's
figures and the trend's sales follow the choice; the operations, service and customer
comparisons stay the days just before.

**Rolling average.** A trend of 14 days or more carries `rolling7NetCents` on each day: that
day's net sales and the 6 days before it (days before the range included, a day with no orders
as zero) divided by 7, rounded half up. The day chart draws it as a dark mark on each column,
"7-day average" in the legend and the table. (The audit also named 30- and 90-day averages; not
built.)

**Drill-down** (`GET /v1/reports/orders?from&to&…`, `ReportDrillSchema`, `REPORTS_VIEW`, at
most 366 days, one read-only snapshot on the reports' pool). The orders are the counted ones
(`counted.ts`), narrowed by filters, each found exactly as the report it opens from finds it:

| Filter | Matches | Opened from |
|---|---|---|
| `channel`, `type` | The order's channel and order type | Summary channel and order-type rows; the sales channel table (both) |
| `employee` (`UNRECORDED`: a counter or phone order with nobody recorded) | Who took it, as the operations report: the first send's employee, else who started the order; website, phone assistant and marketplace orders have nobody | Sales by employee (a channel row opens by `channel`) |
| `hour` (0 to 23) | The hour it was first sent, in the shop's time zone | Sales by hour; deliveries by hour (with `type=DELIVERY`) |
| `kitchenHour` (0 to 23) | The hour it was fired, with a kitchen time | Kitchen time by hour |
| `date` (inside the range, else 400) | One business date | Sales by day ("Show this day" sets the dates to it) |
| `item` | A menu item id on any line | (for later screens) |
| `zone` (`NONE`: no zone recorded) | The zone recorded with a delivery | Deliveries by zone |
| `driver` | A delivery whose delivered stop was on this driver's trip | Deliveries by driver; Drivers (delivery times) |
| `lateMinutes` | A delivery delivered more than N minutes after it was fired (door to door) | Late deliveries over 45 minutes ("Show them") |
| `order` | One order | Order numbers on the late list and on the events to review |

Rows: order id, number, business date, sent time, channel, type, who took it, net, refunds
(given on these dates on that order), fulfillment and payment status. Never a customer's name,
phone, address or note. At most 200, newest sent first, with `total` (all of them), `truncated`,
and totals of net, refunds and net after refunds over every match. The counts and net add up to
the figure clicked (tests hold the drill to the summary's channel and order-type rows, the
delivery report's drivers, zones and totals, the service report's late deliveries and kitchen
hours, the sales report's hours and the operations report's people). The refunds column need not
add up to the summary's refunds: a refund given on these dates on an order of another day is on
no row here. An order number from an event to review may not be listed: a cancelled order, or
one of another business day, is not in the sales; the dialog says so.

`DrillDialog.tsx`: a figure that opens its orders is a dotted-underlined button (its title says
what it opens; 44 px). The list is a modal over the page: everything behind it inert, focus on
Close, Tab and Shift+Tab stay inside, Escape or Close shuts it and gives focus back to the figure;
44 px rows. On a trend day (a table cell, or a column chosen on the chart) it also offers "Show
this day". There is no order screen in the back office (order history is in the POS, per
customer; ORDER_HISTORY.md), so a row is the end of the drill.

Tested in `packages/database/test/report-compare.test.ts` (the ranges, the rounding, a Friday
against last year's Friday with a same-date and a day-before decoy, the weekday average with a
shut week and a cancelled order in it, no earlier weeks, the rolling average; every number by
hand), `packages/database/test/report-drill.test.ts` (each filter, the 200 cap, no customer
field, the totals against the summary, delivery, service, sales and operations stores),
`apps/api/test/report-drill-pg.test.ts` (the routes, managers only, the range and filter
rules, `compare` on the summary, trend and its CSV) and `apps/admin/test/report-drill.test.tsx`
(the dialog's keyboard under StrictMode, "Show this day", the figures that open it, the
`compare` address, refunds on screen).

Assumptions the owner may want to change: a week with no counted orders is left out of the
4-week average (not counted as zero); a range longer than a week compares with whole-week
blocks of its own length; last year means 52 weeks back, not the same calendar date; the
rolling average counts a day with no orders as zero.

## SelbySoft parity (2026-12-01)

The owner compared the Reports with SelbySoft's "Business Summary Recap" (SP-1) and asked for
its hour-by-hour report, menu groups by order type, menu group sizes, ingredient dollars and
counts by group and size, and the opening till, closing till and difference. Cards RPT-S1 to
S4; owner questions Q-40 (answered in part) and Q-138 to Q-143. Nothing here counts a new way:
the orders are the one counted-orders definition, the menu group is the summary's, the hour is
the sales report's.

**RPT-S1, menu groups by order type and by size** (on `GET /v1/reports/summary`, the `groups`
part). Each menu group gains its average price (net per unit), `byType` (pickup, delivery,
dine-in always, catering only when there was some: units, share of the group's units, net,
share of the group's net, average price) and `sizes`. A size is a pizza's size, "Pan" after it
when the line has the pan crust ("Large Pan"); anything else is its item, with the size in
brackets when the item comes in more than one ("Garlic Twists (Large)"). Both add up to the
group to the cent. CSV: `menu-group-types` and `menu-group-sizes`.

**RPT-S2, ingredient dollars and counts by group and size.** Each topping gains `chargedCents`
(its price on the order lines times the quantity, before discounts; a recipe topping is in the
pizza's price, so $0.00) and `groups`: its times and charge by the line's menu group, then by
size. The new `choices` part lists every other choice on a line (crust, sauce, cheese, soda
flavour, dressing, wing style, sandwich extras and what a sandwich comes with) the same way:
times (in twelfths), the part that came with the item as a group default, taken off, charged,
and by group and size. The topping counts themselves are unchanged (still equal to the trend
report's). CSV: `ingredient-sizes` and `choices` (a row per ingredient, group and size), and
`ingredients.csv` gains a Charged column at the end.

**RPT-S3, hour by hour** (`GET /v1/reports/hourly?from&to`, `HourlyReportSchema`,
`REPORTS_VIEW`, at most 366 days, one read-only snapshot on the reports' pool). SelbySoft's
"Time Period" report. Each hour with orders, in the order of the business day (from the 4 AM
cutoff): orders, net, share of net sales, the first and second half hour; menu group by order
type (units, net, share of that group's units over the dates, the halves); tickets by order type
(orders, net, average ticket, the halves). The hour is the hour the order was sent, as the
sales report's hourly section finds it, so each hour equals that section. A counted order never
recorded as sent is in `untimed`, in the totals but in no hour. CSV:
`/v1/reports/hourly/<groups|tickets>.csv`. Labor by hour and quarter hour stays on the Labor
tab (owner only, Q-45); deliveries and drivers by hour on the Delivery tab.

**RPT-S4, the till** (migration `2026120101_business_day_tills`). For each business day a
manager types the **opening till** (the cash the register started with) and the **closing
till** (the cash left for the next day after the takings are taken out); **difference** is
closing minus opening. Either may be typed first; the opening is suggested from the last
earlier day's closing till. `PUT /v1/business-days/till` (`DAY_CLOSE` and `REPORTS_VIEW`, as
closing the day; idempotency key), saved only over the version the manager saw (else 409
`TILL_CHANGED`), never for a future day (400 `TILL_FUTURE_DAY`), at most $5,000.00 (Q-138).
Each save writes a `TILL_SAVED` audit entry with the amounts before and after. Once the day is
closed the till never changes (409 `TILL_ALREADY_CLOSED`): the database guard takes the shared
side of the business-day gate, as every money write does, and refuses an insert, change or
removal for a closed day; the close's own audit entry records the till as it stood. The daily
close review carries `till` (the saved till and the suggested opening); saving it never makes
the review stale. `GET /v1/reports/till?from&to` lists the days with a till, the days without
one and the total difference. The till is typed, not worked out: there is no over/short
against the cash the POS expected (not asked for; a later step if wanted).

**Tested.** `packages/database/test/report-selbysoft.test.ts` (a day with a quantity of two and
a coupon, a pan Large, a half topping, a regular-crust default, a sandwich with defaults, an
extra and a removal, a 2 Liter and a bottle with their flavours, Garlic Twists in two sizes, an
order never sent, a 1:15 AM order still on the day, a cancelled order: every figure by hand;
the order types and sizes add up to each group, the topping groups and sizes to each topping,
each hour to the sales report's hour and each group's hours to the summary's group),
`packages/database/test/till.test.ts` (the suggestion, the versions, the review token
unchanged by a save, the future day, the cashier, the typo guard, the closed day refused by
the store and by the database, the audit entries, the report, the migration's rollback only
while empty), `apps/api/test/report-selbysoft-pg.test.ts` (an order priced by the API: the
engine's regular crust as a default choice, every new CSV byte for byte, the hourly routes,
managers only, the range rules, the till route with a retried save answered as the first).
