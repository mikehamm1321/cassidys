# Runbook: closing the day (M10-T09)

The business day ends at the cutoff (04:00 by default, Q-14), not at midnight: a late order after
midnight counts for the evening it belongs to.

Cards are charged on the shop's own Echelon card terminals, not through the POS. The POS only
records how each order was paid: **Cash** or **Credit** (ADR-0014). Checked against the code on
2026-11-11.

## Before staff leave

1. **Order board** (**Open orders**, F9, on the POS start screen): nothing should be left
   waiting. Send anything accepted but not sent to the kitchen, finish or cancel drafts, and check
   orders still marked unpaid.
   An order that shows **Partly paid** has had some of its payments recorded but not all. Open
   it and tap **Pay** to take the rest. The **Daily close** does not list Partly paid orders
   and counts only the payments recorded, so the missing part is not in its totals. Settle
   them at the board before you close.
   A customer who still wants a paper receipt: **Receipt** on the order's sheet in **Orders**.
2. **Drivers** (**Driver shifts**, F4, on the POS start screen): for each driver press
   **Manage** (their name), then **Cash collection and settlement**. There, **Receive cash
   hand-in**, **Pay card tips** (only when card tips are still owed), then **Review settlement**
   and **Confirm settlement**. The screen shows the cash the driver owes and, separately, the
   "Credit card orders (paid on the card terminal, not owed)". Settling needs the counted cash
   and the receipts; any difference needs a reason. A driver with an active delivery run must
   return it first ("Return the active delivery run before final settlement"), then **Clock
   out** after settling.
3. **Time clock:** anyone still clocked in shows in the admin **Time clock** tab ("still clocked
   in"). Clock them out, or fix the shift with a reason.
4. **Printer light** green, or the problem written down for the morning (printer-failure.md).
5. **Card terminals:** run each Echelon terminal's batch report as today; keep it with the card
   slips. You type its totals into **Card settlement** below.

## Reports (admin → Reports, managers and the owner)

Orders, net and gross sales, discounts, tax, average ticket, product mix, sales by hour and by
channel, each with a CSV download, plus **Download for ProfitPlus** and **Download sales
journal**. The journal for a day is ready 15 minutes after that day's cutoff.

## Card settlement (admin → Card settlement, managers and the owner)

Compares each terminal's batch report (and later the bank deposit) with the Credit recorded on
the POS.

1. Pick the dates, then **Open** (the date) on the day's row.
2. **Add a terminal batch** for each terminal and type its totals from the batch report, then
   **Save batches**. Leave fees blank if you do not know them; they are never guessed. Totals
   only: never type a card number (the screen refuses anything that looks like one).
3. Read the result: **Matched**, or **Differences** with each one listed. Explain each one (a
   forgotten Credit press, a card keyed twice, a refund).
4. A saved entry is never overwritten: fix a mistake with **Save correction** and a reason.

## Save the daily close (admin → Daily close)

1. Choose the business date (or **Today at the shop**). Compare **Cash**, **Credit** and
   **Online** under "Payments recorded" with the cash and slips; Credit should match the Echelon
   terminals' batch totals. TEST receipts stay separate.
   **Tips by employee** sits below the totals: cash tips each driver declared, card tips, card
   tips paid out and card tips still owed, with **Download CSV**. It lists only tips the POS
   recorded, not tips added on the card terminal.
2. Correct a completed counter payment's wrong tender with **Review recorded payments**, select
   the order, enter a reason and record the correct kind. This changes the record, not money.
3. Resolve what "Before closing" lists: unfinished orders, pending payment/refund operations and
   unsettled drivers. Future scheduled service and drafts do not block the booking day's close.
4. Press **Close day**, tick "I reviewed the totals and unfinished work.", then **Confirm and
   close day**. The saved report names the manager and cannot change. Closing the current day
   blocks new orders, payments and **No sale** until the next business-day cutoff; do this only
   after work is finished.
5. If the reply is uncertain, use **Retry this close**. After reloading/signing in again, select
   the same date to check for **Day closed**. Do not change the hub clock to reopen a day.

Counter floats, physical counted-register close and cash-drop policy still await Q-40. Continue
the shop's existing physical count; a cashier who pressed Cash for a card sale has the card slip
in the drawer, so count the slips with the cash. The report is a record of sales and payments,
not a processor settlement or cash count.
