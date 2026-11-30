# Exceptions report (RPT-R4, reporting audit G6)

Events a manager may want to look at, for a range of business days, with each employee's rate
per 100 orders against the shop's usual rate. Every row is **to review**: something the POS
recorded, never a finding about a person. The report says so (`label: "TO_REVIEW"` and
`EXCEPTIONS_REVIEW_NOTE` in `@cassidys/contracts`). Hub side only; the screen comes later.

## Using it

- `GET /v1/reports/exceptions?from=2026-11-01&to=2026-11-30` (`ExceptionsReportSchema`).
  `REPORTS_VIEW` (managers and the owner; cashiers are refused), at most 366 days, one
  read-only repeatable-read snapshot. Read-only: no audit row, no idempotency key.
- `GET /v1/reports/exceptions/rows.csv?from&to` and `/employees.csv?from&to`, with the same
  dates and rules and the shared CSV formula guard. Money in dollars, rates as "7.50" per 100
  orders. `employees.csv` has one line per employee and kind with at least one event.

## What each kind reads

Only what the hub records; nothing is inferred. Each row has the kind, when the hub recorded
it, the business date it counts on, the order (id and number, when there is one), who, an
amount in cents where the kind has one, the reason and a fixed detail word.

| Kind | What it reads | Day | Who | Amount |
|---|---|---|---|---|
| Changed after the kitchen got it | A revision after the order's first `OrderFired` whose priced lines lost a line, or a lower quantity of a line, against the revision just before it (the changes that make a MODIFIED ticket). An addition alone is not listed; the cancelling revision is not a change. Detail: "Line removed", "Quantity lowered" or both | Order's business date | The employee who wrote the revision | Net (subtotal less discounts, before tax and fees) before minus after. Negative if the same change added more than it took off |
| Discount after payment | A revision with a coupon or manual discount (`AdjustmentApplied`) that raised the order's discount, after any payment event on the order (cash, card, Credit, customer credit). The hub refuses a new total while a payment stands, so in practice this is a payment undone and then a discount | Order's business date | The employee who wrote the revision | The rise in the order's discount |
| Payment undone | A payment row that reverses a recorded payment (`OrderPaymentReversed`). Detail: the tender | Journal's business date | Who recorded the undo | The payment taken back |
| Tender corrected | A `tender_corrections` row (Cash to Credit or back). Detail: "Credit to Cash" | Journal's business date | Who recorded it | The payment moved |
| Cancelled after the sale | An order cancelled whose last cancel event is `OrderCancelledAfterSale` (Q-81). Detail: where it was ("Was completed") | Order's business date | The employee on the event; `approvedBy` is the approving manager when that is someone else | The order's total (with tax and fees), as the operations report counts cancellations |
| Refund | A refund recorded on a counter payment (`tender_refunds`), or a card refund the card company confirmed (`card_refunds`, SUCCEEDED). Detail: the tender | Journal's business date | Who recorded it (card: who asked) | The refund |
| No Sale | A `drawer_opens` row with reason NO_SALE. `approvedBy` when a manager's PIN allowed it | The time it was pressed, cutoff to cutoff | Who pressed it | None |
| Manager approval used | A `manager_overrides` row that was spent (`consumed_at`). `action` is the permission (for example `ORDER_VOID_SENT`), with words in `detail`; the order is the one the hub's `MANAGER_OVERRIDE_USED` audit row names, or the card refund it approved | The time it was spent | Who asked for it (the requesting session's employee); `approvedBy` is the manager whose PIN it was | None |

Money kinds follow the daily close's rule (recorded before the end of the range and not after
now); a payment on a Stripe test card is not money and is left out, as in the operations
report.

**Who.** Copied from the operations report: the employee the hub recorded; with none, the
order's channel row ("Website", "Phone assistant", "Marketplace"), else "Not recorded". A
channel row is never a person and is never flagged.

**Reasons.** The fixed button staff chose, as the operations report labels it: cancel after
the sale ("Customer complaint", "Wrong order", "Never delivered", "Entered by mistake"),
refund ("Wrong or missing item", "Quality", "Late"; card refunds have their own fixed list),
undo ("Wrong button", "Not paid yet", "Money given back"). Anything typed reads **Other** and
the text never leaves the hub. Some kinds have no staff-chosen reason and show none (null):
a change after the kitchen got it (the POS writes its own fixed void text), a coupon, a No
Sale without a note, and an approval (its text describes the change, not a reason). Always
typed, so always Other: a tender correction's reason, a manual discount's reason, a No Sale
note. No customer name, phone, address or order note is in the report.

## Rates and the shop's median

- **Orders** are counted and attributed as the sales and operations reports do: orders sent
  with a business date in the range, not cancelled; the employee who sent it (its first
  `OrderSubmitted`), else who started it; website, phone-assistant and marketplace orders on
  their channel row.
- **Rate**: events of a kind per 100 orders that row took, in hundredths
  (`ratePer100Hundredths`, 750 = 7.50 per 100), rounded half up. No orders: no rate (null).
- **Median**: over employees with at least 20 orders in the range (channel rows never), zero
  rates included; the middle rate, or the mean of the two middle rates. Nobody with 20 orders:
  no median (null). Worked exactly in integers; shown rounded half up.
- **Above usual** (`aboveUsual`): an employee with a rate, at least 3 events of the kind and a
  rate at least twice the median. When the median is 0, any 3 events meet it. An employee
  with fewer than 20 orders does not move the median but can still be above usual.

## Order and size

Rows by kind (the order of the table above), then time. At most 500 rows; `truncated` says
there were more and `totalRows` how many. `totals` (per kind: events and amounts) and the
employee rates always count every event, listed or not. Employees by name, then channel rows,
then "Not recorded".

## Not detected, and why

- **Reopened orders** (audit wave R4 item 1): the hub has no reopen event. A cancel after the
  sale is recorded and listed; editing a closed order has no event of its own.
- **Price overrides**: there is no price-override event; only a spent manager approval for
  `PRICE_OVERRIDE`, which is listed under approvals.
- **Card refunds in practice**: the hub only refunds payments taken on its own card reader,
  which is switched off at the shop (ADR-0014) and runs on Stripe test cards; those are not
  money and are left out, as in the operations report. A live card refund would be listed.
- **A change that swaps a topping or lowers a line's price without removing it or lowering
  its quantity** is not listed: the card defines this kind as lines removed or quantities
  lowered.

## Tested

`packages/database/test/report-exceptions.test.ts`: orders and money written through the
order, tender, refund, correction, register and staff stores; every kind; typed reasons as
Other (and none of the typed text in the answer); a website order changed with no employee on
the Website row; an employee with 4 orders left out of the median but still rated; the 4 AM
cutoff; the row limit; another shop; nothing written. Rates and medians by hand (an even
number of employees, exactly twice the median, rounding half up, no median).
`apps/api/test/report-exceptions-pg.test.ts`: orders priced by the API from Cassidy's menu
(a quantity lowered and a line removed after the kitchen got the order, an addition not
listed), both CSV files with the formula guard, a cashier refused, the owner allowed, the
366-day limit.

## Owner questions (defaults built)

- An employee under 20 orders can be flagged above usual (the 20-order rule only shapes the
  median), and a median of 0 is met by any 3 events.
- "Who" for an approval is the employee who asked; the approving manager is shown beside it.
- The amount for a change after the kitchen got it is the whole revision's net change, so a
  swap for something dearer reads negative.
