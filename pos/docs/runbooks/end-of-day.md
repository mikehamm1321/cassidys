# Runbook: closing the day (M10-T09)

The business day ends at the cutoff (04:00 by default, Q-14), not at midnight: a late order after
midnight counts for the evening it belongs to.

## Before staff leave

1. **Order board:** nothing should be left waiting. Send anything accepted but not sent to the
   kitchen, finish or cancel drafts, and check orders still marked unpaid.
2. **Drivers** (POS → Drivers): for each driver, **Receive cash hand-in**, **Pay card tips**, then
   **Review settlement** and settle. Settling needs the counted cash and the receipts; any
   difference needs a reason. A driver with an active delivery run must return it first ("Return
   the active delivery run before final settlement"), and clocks out after settling.
3. **Time clock:** anyone still clocked in shows in the admin **Time clock** tab ("still clocked
   in"). Clock them out, or fix the shift with a reason.
4. **Printer and card lights** green, or the problems written down for the morning
   (printer-failure.md, card-payment-exceptions.md).

## Reports (admin → Reports, managers and the owner)

Orders, net and gross sales, discounts, tax, average ticket, product mix, sales by hour and by
channel, each with a CSV download, plus **Download for ProfitPlus** and **Download sales
journal**. The journal for a day is ready 15 minutes after that day's cutoff.

## Known gaps (not built yet)

- **Counter cash and the drawer** (opening float, cash sales, blind count, over/short) and the
  **daily close (Z report)** that locks the day: M6-T06, M6-T11, M6-T12, waiting on Q-40. Count
  the counter drawer by hand as today.
- Matching card payouts to the bank (M6-T13).
- A single end-of-day screen that lists unsent, unpaid and open items.
