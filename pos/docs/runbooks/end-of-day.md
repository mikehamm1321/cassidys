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
4. **Printer light** green, or the problem written down for the morning (printer-failure.md).
5. **Card terminal:** run its batch report as today; keep it with the card slips.

## Reports (admin → Reports, managers and the owner)

Orders, net and gross sales, discounts, tax, average ticket, product mix, sales by hour and by
channel, each with a CSV download, plus **Download for ProfitPlus** and **Download sales
journal**. The journal for a day is ready 15 minutes after that day's cutoff.

## Known gaps (not built yet)

- The **daily close (Z report)** with the day's Cash and Credit totals, and the register count
  (M6-T11, M6-T12). Cash and Credit are recorded on each order (M6-T06) and are in the sales
  journal; until the close screen exists, count the register by hand as today and compare the
  card slips with the card terminal's batch report.
- A payment recorded as the wrong kind on an order that is already completed cannot be
  changed yet (an open order: Payment → Undo this payment, then Pay again). Note the amount
  for the count. Refunds that leave the order sold are not recorded yet.
- A single end-of-day screen that lists unsent, unpaid and open items.
