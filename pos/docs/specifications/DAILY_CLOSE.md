# Daily close (M6-T12)

Status: T12a preview and T12b corrections shipped; T12c final close implemented and verified.
This document does not change prices, tax, tip policy or payment processors.

## Scope and decisions

- ADR-0014: Credit is a record of a charge on the standalone Echelon terminal. The close
  shows that total for comparison with its batch report. The POS makes no processor call.
- Cash, Credit and Online stay separate. Stripe TEST receipts/refunds are shown separately
  and never silently included in the shop's tender totals. Hosted online payments still
  await Q-57; a zero Online total is valid while no hosted payment exists.
- Use the location's time zone and business-day cutoff (04:00 default, Q-14). The window
  begins at that date's cutoff and ends at the next date's cutoff; DST is not a 24-hour
  assumption. Future business dates are not closeable.
- Integer cents only; aggregate with overflow checks. Sales are hub-priced order snapshots,
  not totals recomputed from a menu on a client.
- Float, blind drawer counts and drawer sessions remain Q-40. The preview can show recorded
  register cash movements; it must not claim that this is a physical count or a verified
  opening float. Driver banks/hand-ins/tip payouts follow the approved driver workflow.

## T12a: preview

For one business day, managers/owner (`REPORTS_VIEW`) can read:

- Gross sales, discounts, net before tax/fees, tax, fees, total, order count and average.
  Drafts do not count. Show cancelled-order counts/amounts separately. Read snapshots as of
  the report window, so later edits cannot silently rewrite a previous day's state.
- Changes to earlier orders are a separate signed net/tax/fee/total adjustment on the change
  day, with earlier-order void counts/amounts. They neither disappear nor rewrite the original
  day's sales. A payment/fulfillment-only revision does not invent a sales adjustment.
- Customer payment totals by Cash, Credit and Online, including negative undo records.
  Counter and driver cash can be broken out. Payment time/business date controls receipts;
  a payment for an earlier or future order is not silently moved to the order's sales day.
- Refunds are explicit. Distinguish money returned from a wrong-button undo; a reclassification
  will move tender categories without creating sales/refunds or changing total paid.
- Register cash movement from the ledger, showing driver banks, hand-ins and recorded tip
  payouts separately. A driver's cash collection and later hand-in are one customer payment,
  not two. Bank movements are not sales.
- No sale count and operational exceptions needed before close. Unknown card classifications
  must be visible, not coerced into Online or Credit.

The screen is a **preview**, not a finished Z report. Current-day numbers may change while
staff work. Its hub response includes the exact window/as-of time. A final close will save
the report and the staff identity in one transaction and return that saved result on retries.

## Customer credit (ADR-0019, 2026-11-24)

**For the owner:** the "Customer credit" line is credit your customers spent today (credit a
manager put on their file, for a burnt pizza for example). No money came in for it, so it is
not in "Net shop payments", not in "Money returned", and not in the counter or driver cash.

- One more row in **Payments recorded**, after Online, with the same columns. Received: credit
  spent on orders today, less payments by credit undone with "wrong button" or "not paid".
  Returned: credit put back on a customer's file as money given back (the hub does this by
  itself when an order paid by credit is cancelled). Net: Received less Returned.
- Dated like every recorded payment: by the business day its record was written (the
  journal's business date), not the order's day.
- The day adds up: what the day's orders were paid = Cash + Credit + Online + other card
  payments + Customer credit (each one's Net). Net shop payments is the first four only.
- Not money taken ahead: credit spent on an order for a later day is not counted there.
- A cancelled order still holding a payment by credit (the automatic return did not happen)
  holds up the close, as cash held on a cancelled order does. Undo the payment on the order's
  Payment sheet; the credit goes back on the file.
- Saved closes: the hub's check of a saved close (migration `2026112403`) accepts the report
  with this line and the one without it, so a close saved before 2026-11-24 stays valid and
  the previous release could still close a day. A saved close without the line reads it as zero.
- The operations report shows it as its own tender, "Customer credit", after Online; the card
  settlement (Credit against the Echelon batch) never counts it.

## T12b/T12c follow-up

T12b uses **whole-payment counter corrections**: the hub gets the amount from the original
payment, never from a new amount entered by staff. Append a correction fact and equal
REGISTER_CASH/EXTERNAL_CARD journal transfer; keep the original payment, order balance and
completed state intact. Order records show original/effective tender and the correction
history. Historical daily reports retain original receipts and add signed transfers on the
correction's journal date. Do not both reclassify a historical receipt and count its transfer.

The manager's daily-close page offers dated, paginated recorded-payment lookup and a
correction form. Completed food orders remain read-only; no need to enable the ordinary order
editor or its undo action. Manager permissions, reason, revision and idempotency key are required.
The correction chain uses order revisions, not timestamp order. Delivery/driver money remains
outside this counter slice; it must never silently change a settled driver's account.

The form requires a reason and shows the original tender, current tender and correction
history. If the response is lost or still processing, it preserves the exact request/key
and offers confirmation by retry, even if refreshed history already reflects the correction.
Known refusals require reloading the receipt. A tab reload/sign-out discards the local form;
reopen the payment history to inspect the saved result. The hub's revision and effective-tender
checks prevent a stale new request from applying the same correction again.

- Corrections require a manager/owner, a reason, an idempotency key and append-only journal,
  payment history and order events. They never kick the drawer or call a processor. Completed
  orders remain completed and paid. Preserve settled-driver accounting and closed-day history.
- Closing a day must serialize with money/order writes without reversing the established
  order→location lock order. An immutable close snapshot cannot omit a concurrent payment
  and then silently accept it into the closed day. Add regression tests before guards.
- Define readiness and late adjustments explicitly before the locking slice. Do not weaken
  payment/order/ledger triggers or bypass human gates to make a day close.

## T12c: final close and concurrency plan

A manager/owner with `DAY_CLOSE` reviews the hub's totals and exceptions, then explicitly
closes one current or earlier business date using the returned review token and an
idempotency key. Refuse changed totals/readiness and future dates. Save the exact report,
business window/as-of, actor identity, audit and outbox event atomically. A retry returns the
original saved result; another close cannot overwrite it. Reading a closed day displays its
saved report. This is a recorded-sales close, not a counted drawer or a processor settlement.

Readiness blocks unfinished submitted work due by that day's end, unresolved payment
reservations/refunds initiated before that end (including unfinished tests), and unsettled driver funds. Drafts and work
scheduled for a later service day do not prevent closing the booking day. TEST payment
activity stays separately reported and cannot become shop takings; an unresolved provider
operation still needs resolution before its day is locked. Exact query boundaries
and funded-shift eligibility must be pinned in database fixtures before implementation.

The lock protects the **actual hub-recorded change day**, not an order's original booking
date. Closing Tuesday must not stop a Friday preorder from firing on Friday. Later edits,
cancellations and payment corrections on an open day appear as dated adjustments and leave
Tuesday's saved report intact. Closing the current day prevents further recorded changes for
that business day until rollover; show that consequence before confirmation.

Implemented transaction protocol: use one transaction-scoped advisory
gate per location. Writers take a shared gate in deferred constraint guards and check the
actual recorded day with a fresh READ COMMITTED statement; refuse stale-snapshot isolation.
Cover order revisions, journals, No sale requests and reservation/refund initiation. Existing
row locks and money consistency checks remain in force.

The close takes the exclusive gate first, then `KEY SHARE NOWAIT` on every location/staff/
device parent needed by final inserts. A busy parent rolls back the whole close and releases
the gate; bounded retries use the same command. After the gate, never wait on an application
row lock. Sample the close clock only after gate/parents, then read readiness and build the
report on that same transaction. Insert one final immutable close row (no provisional fact
or later update). Do not put the advisory wait and closed-row read in one SQL statement.

Independent core and API/UI reviews approved the implementation. Regression tests include writers before/after the gate, busy FK parent rollback, two
closes, deferred trigger ordering, the T11 printer/payment lock regression, pending-provider
initiation, exact replay, rollover/DST and later fulfillment/corrections of preorders.

Managers use **Daily close → Close day → Confirm and close day**, after reviewing totals and
readiness. The screen freezes the reviewed token during confirmation. Unknown replies preserve
the exact command/key for **Retry this close**; a known refusal requires **Review again**.
A reload/sign-out discards the local form: read the date again to see whether it closed. The
unique day record prevents a second close. Cached replay requires current report and close
permissions. Busy-parent refusals are retryable and are not retained as HTTP final results.
Older review reads cannot replace a successful close, or restore financial data after denial.

SQL also protects initial/immutable sales dates, complete canonical reports, audit/outbox
companions and transaction-scoped exclusive ownership. Driver cash settlement clears readiness
even if the employee has not clocked out. Dates/time zones in fixtures match the hub's startup
configuration; changing location time-zone configuration requires restarting the hub.

## Verification plan

Hand-computed fixtures cover mixed tenders, undo versus refund, prepayment/late receipt,
driver hand-in versus collection, TEST isolation, cancelled/draft orders, tax/discounts,
cent rounding/overflow, local cutoff and DST. Test authorization and immutable/idempotent
close behavior, plant bugs, obtain an independent money review, then verify the manager UI
at 1024×768 against the local hub before shipping each visible slice.
