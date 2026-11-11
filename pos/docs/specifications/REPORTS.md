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
