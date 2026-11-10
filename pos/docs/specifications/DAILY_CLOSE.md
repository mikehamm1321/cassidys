# Daily close (M6-T12)

Status: read-only preview (T12a) shipped. Whole-payment counter correction (T12b) is
implemented and verified. Closing/locking a day remains T12c.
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

## Verification plan

Hand-computed fixtures cover mixed tenders, undo versus refund, prepayment/late receipt,
driver hand-in versus collection, TEST isolation, cancelled/draft orders, tax/discounts,
cent rounding/overflow, local cutoff and DST. Test authorization and immutable/idempotent
close behavior, plant bugs, obtain an independent money review, then verify the manager UI
at 1024×768 against the local hub before shipping each visible slice.
