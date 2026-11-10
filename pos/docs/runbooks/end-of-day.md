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

## Save the daily close (admin → Daily close)

1. Choose the business date. Compare **Cash**, **Credit** and **Online** with the cash and slips;
   Credit is the standalone Echelon terminal's batch total. TEST receipts stay separate.
2. Correct a completed counter payment's wrong tender with **Review recorded payments**, select
   the order, enter a reason and record the correct kind. This changes the record, not money.
3. Resolve the displayed unfinished orders, pending payment/refund operations and unsettled
   drivers. Future scheduled service and drafts do not block the booking day's close.
4. Press **Close day**, review the date/consequence and confirm. The saved report names the
   manager and cannot change. Closing the current day blocks new orders, payments and No sale
   until the next business-day cutoff; do this only after work is finished.
5. If the reply is uncertain, use **Retry this close**. After reloading/signing in again, select
   the same date to check for **Day closed**. Do not change the hub clock to reopen a day.

Counter floats, physical counted-register close and cash-drop policy still await Q-40. Continue
the shop's existing physical count. Partial/complaint refunds that leave an order sold remain
M6-T06c. The report is a record of sales and payments, not a processor settlement or cash count.
