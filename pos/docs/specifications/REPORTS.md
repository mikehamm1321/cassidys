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
