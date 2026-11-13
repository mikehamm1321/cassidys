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
- Card refunds exist (M6-T09) and are in the bookkeeper's daily journal ("Refunds given").
  The sales reports here do not subtract them yet: a refunded order still counts at its
  full amount. Refund totals come to these reports with the daily close (M6-T12).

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
- CSV is safe to open in Excel: a text cell that would start a formula (`=`, `+`, `@`,
  `-` before text) gets a leading apostrophe.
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
