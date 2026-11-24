# Payments: implemented cash boundary and remaining M6 design

2026-11-08. **Q-36 approved implementation for T09b/T10; no live payments enabled.** Read together with
ACCOUNTING_LEDGER_SPEC.md and DRIVER_SETTLEMENT.md. Delivery cash and settlement
are implemented through3769498. The M6 provider/refund sections below are design
requirements, not implemented checkout or authorization to activate a provider.

## Recorded payments: Cash and Credit (M6-T06, ADR-0014; built)

2026-11-10. **This is how the shop is paid.** The owner keeps his processor (Echelon) and its
standalone card terminals; the POS charges no card in the shop. Staff record how an order was
paid, as on SP-1: **Cash** or **Credit**. The Stripe reader sections below describe an
integration that is built, tested and switched off (`CARD_PAYMENTS=off`).

- **What a record is.** An employee's statement that the money was taken: cash into the
  register, or a card charged on the shop's card terminal (at the counter, or keyed in for a
  phone order). No processor is called, no card data is seen, no internet is needed.
- **`POST /v1/tenders`** (permission `PAYMENT_RECORD`: cashier, manager, owner; idempotent):
  `{ orderId, expectedRevision, tender: CASH | CREDIT, amountCents, tenderedCents? }`. The
  terminal sends the amount it showed; the hub records it only when that is exactly what is
  still due at that revision. Answer: `{ paymentId, orderRevision, tender, amountCents,
  changeCents }`. Refusals: `TENDER_CONFLICT` (the order changed), `TENDER_AMOUNT_MISMATCH`,
  `TENDER_ORDER_UNAVAILABLE` (draft, cancelled, completed, already paid),
  `TENDER_DRIVER_COLLECTS`, `TENDER_CARD_PAYMENT_OPEN`, `TENDER_KEY_REUSED`.
- **The whole balance, or a named part of it (M6-T07, Q-59; hub and POS screen built
  2026-11-11).** Without `dueCents` one record pays the order in full and the order becomes PAID,
  as before. A split check sends `dueCents`, the balance the terminal showed as still due:
  the hub records `amountCents` (1 cent up to that balance) only when `dueCents` is exactly
  its own balance (total less every payment row; an undo is a negative row), answers
  `remainingCents`, and the order is PARTIALLY_PAID until the parts reach the total. Each part
  is a full record of its own (command, journal, payment row, order event with the running
  `capturedCents`, revision). Never more than the total; no tips yet (Q-10). The trigger
  accepts a part only when its command carries that `dueCents` (migration 2026111019), so a
  part payment cannot be written by code that did not mean one.
  `GET /v1/orders/:id/tenders` carries `dueCents`, the hub's count of what is still owed.
  Two terminals taking a part at once: one is recorded, the other gets `TENDER_CONFLICT` and
  asks for the new balance.
- **The pay sheet (M6-T07b, `apps/pos/src/order/PaySheet.tsx`).** A card is charged on the
  shop's terminal *before* Credit is pressed, so an amount on screen that the hub would refuse
  is already a wrong charge. The sheet therefore never offers the order screen's total: it
  asks the hub what is due and at which revision (`GET /v1/orders/:id/tenders` returns
  `dueCents` and `orderRevision` from one statement) every time it opens, after every
  refusal, and after a press that had to be sent again (the answer replayed for a key can be
  older than the order). Until the hub has answered, nothing can be pressed. The answer to a
  first press (`remainingCents`, `orderRevision`) is the next balance. Every record, whole or
  part, is one press with its own idempotency key and names that balance (`dueCents`) and
  revision; a lost reply can only be asked again with the same key and the same record.
  **Split** proposes shares with `splitDue` (evenly 2 to 4 ways, one typed amount with the
  rest as the second share, or by item while the hub's balance is the order's total); a plan
  is used only while its remaining shares add up to the hub's balance, so after a refusal or
  a payment elsewhere it either still fits or is not used. The change of a cash part stays on
  screen under the next part. The printed receipt shows the payment status only (as before);
  the parts are listed on the order's **Payment** sheet.
- **Sharing the balance** (`splitDue` in `packages/domain/src/money/split-due.ts`): evenly
  (2 to 20 ways, the odd cents on the last shares), by typed amounts (the last share takes the
  rest), or by item (each guest's part of the balance is their lines' part of all lines, so
  tax and fees follow the food; largest remainder). Shares always add up to the balance and
  none is zero. This only proposes amounts; every share is recorded and checked as above.
- **A split order afterwards.** One part can be undone on its own (the order owes that part
  again). A refund needs the order PAID and completed, as before, and each payment gives back
  at most its own amount; a partly paid order is put right with an undo, not a refund. A
  Cash or Credit correction needs the order PAID. A delivery can take a Credit part at the
  counter; the driver collects the rest (`CAPTURE_CASH` already works on what is left).
- **Cash for a delivery is the driver's once the driver has left with it** (Q-83, then Q-88,
  owner 2026-11-23). Until its run is out the counter may record its cash, planned for a
  driver or not; from then on it is collected on the driver's shift (`CAPTURE_CASH`,
  unchanged) and the counter is refused (`DRIVER_COLLECTS`). The hub will not let a driver
  record cash for an order that is already paid. A delivery can be recorded as Credit by the
  counter at any time after it is sent.
- **Written once, checked by the database.** One transaction writes the money command
  (`RECORD_TENDER`, who and which terminal), a two-line journal (`REGISTER_CASH` or
  `EXTERNAL_CARD` plus, `ORDER_CLEARING` minus; sources `COUNTER_CASH_RECORDED`,
  `EXTERNAL_CARD_RECORDED`), the payment row (`CASH` without a driver shift, or
  `CARD_EXTERNAL`), the order event (`OrderCashCaptured`, `OrderExternalCardRecorded`) and the
  new revision. The trigger `validate_recorded_tender` refuses a payment row of these kinds
  that lacks any of them, that is neither the whole balance nor a named part, that pays a draft, cancelled or
  completed order, or that is counter cash on a delivery (migration 2026111001); an open card
  attempt of the hub's own reader is refused by the reservation trigger of 2026110818. The same press again (same key)
  answers with the saved record; the key with other content is refused.
- **The kitchen is not told.** A payment event changes neither food nor fulfillment and is
  never routed or printed.
- **POS.** A sent order that still owes money has **Pay**; a new order has **Send & pay**
  (sends to the kitchen first). The sheet shows the amount due, the cash amounts a customer is
  likely to hand over (one tap records and shows the change), **Other amount**, and **Credit**
  (with the reminder to charge the card terminal first). After a press no other choice can be pressed until the hub
  answers; a lost reply, a busy hub or an ended session is asked again with the same key (only
  a `TENDER_*` or validation refusal means "nothing recorded"). The cashier can always close
  the sheet and look at the order: if it still shows Pay, nothing was recorded. A hub that
  drives no card reader shows no Reader light. Recording needs the hub: with the hub
  away or changes still queued, the cashier takes the money and records it when the order has
  reached the hub.
- **Driver settlement.** The driver's cash view carries `creditCents`: this shift's deliveries
  paid by Credit, shown beside the cash ("not owed"). A Credit delivery is PAID, so it never
  blocks settlement.
- **Books.** The sales journal maps `REGISTER_CASH` to Cash on hand and `EXTERNAL_CARD` to
  "Card payments (shop card terminal)". The day's Credit total is what the Echelon terminals'
  batch report should show; the POS cannot verify it at the sale (ADR-0014).
- **Upgrades:** once a payment has been recorded, the previous release cannot read that
  order's payment event or export that day's journal. Fix forward; do not roll the hub back
  past this release.
- **Undo (M6-T06b, built).** A payment recorded at the counter can be taken back in full:
  the wrong button, recorded by mistake, or the money was given back (usually after a cancel).
  `POST /v1/tenders/undo` `{ paymentId, orderId, expectedRevision, reason: WRONG_BUTTON |
  NOT_PAID | MONEY_RETURNED, note?, overrideId? }` needs PAYMENT_RECORD and REFUND, or a
  manager's PIN approving exactly this undo (the challenge names the payment, order, reason
  and note; spent in the same transaction). Payments stay append-only: the undo is its own
  payment row of the same kind with the amount negative, pointing at the payment it takes
  back (`reverses_payment_id`, once per payment), written with its command
  (`REVERSE_TENDER`), a two-line journal (`TENDER_REVERSED`: the register or card-terminal
  account minus, `ORDER_CLEARING` plus), the order event `OrderPaymentReversed`, the new
  revision and an audit row (`TENDER_UNDONE`: who, who approved, why); the trigger
  `validate_tender_reversal` checks the set at commit (migration 2026111002). Every sum of an
  order's payments therefore already means "still paid". After an undo the order owes the
  amount again (UNPAID) and can be paid the right way; a cancelled order simply stops holding
  the customer's money. Not on a completed order (it could not be paid again), not for driver
  cash (it is in the driver's settlement), not for a card the hub's own reader took, and not
  on a delivery whose driver has already settled (`TENDER_DRIVER_SETTLED`: nobody could
  collect it any more; a cancelled delivery may). An order's total is held only while its
  net paid amount is not zero, so an order whose payments were all undone can be changed
  like any unpaid order. The trigger also checks a cash reversal's tendered and change
  amounts, the revision's quote total and the audit row. The migration's `down` keeps
  `reverses_payment_id`, its foreign key and its unique index (they say what each negative
  row took back) and only refuses new reversals.
  `GET /v1/orders/:id/tenders` lists what was recorded, by whom, and what can be undone.
  POS: a paid order has **Payment** (the record); **Undo this payment** asks what happened,
  then "Yes, undo it"; a cashier gets the manager PIN sheet.
- **The register (M6-T11, built).** The cash drawer hangs on a printer's drawer port. Each
  terminal that stands at a register names that printer (`devices.drawer_printer_id`): a
  manager sets it at that terminal in the Print manager (`PUT /v1/register/drawer`,
  PRINT_MANAGE, audited `REGISTER_DRAWER_SET`); a terminal without one opens nothing and shows
  no "No sale". `GET /v1/register` answers this terminal's drawer.
  - **When it opens:** a Cash payment recorded at that terminal; a Credit payment at the
    counter (the slip goes into the register, as on SP-1; `DRAWER_OPENS_ON_CREDIT=off` turns
    that off; never for a delivery, whose slip travels with the driver); a cash payment undone
    as "money given back"; and **No sale**. The payment is recorded whether or not the drawer
    can open, and a repeated press (same key) never opens it twice.
  - **No sale:** `POST /v1/register/no-sale` `{ note?, overrideId? }`, one key per press.
    Needs NO_SALE (managers and the owner; "no sales need manager", owner, 2026-11-14, Q-73)
    or a manager's PIN for one opening from that terminal and session (cashiers, cooks,
    drivers). Writes the
    request and an audit row `NO_SALE` (who, and who approved). Refused with
    `REGISTER_NO_DRAWER`, nothing logged, when the terminal has no drawer or its printer is
    turned off.
  - **The log and the queue:** `drawer_opens` (migration 2026111003): one row per request
    with who, which terminal, why (`NO_SALE`, `CASH_PAYMENT`, `CREDIT_PAYMENT`,
    `CASH_RETURNED`), the payment it belongs to, and what happened: `SENT` (the printer took
    the command; the hub cannot see the drawer), `FAILED` (refused before anything was sent),
    `UNKNOWN` (the connection broke on the way), `EXPIRED`. A request is good for 15 seconds
    and gets one try: it is never sent again and never sent late, so a drawer cannot open
    after the printer comes back with nobody standing at it. The database refuses any change
    to who, where and why, any second run of a finished request, and any delete.
  - **Sending:** the hardware service's loop takes the drawer before the next ticket and
    sends it as its own job, never inside a ticket: `ESC p` for `escpos`, BEL for the Star
    profiles (to be confirmed on the shop's exact printer, Q-08).
    Only TCP printers can open drawers: Windows queues can retain a kick and deliver it
    late. Setting one is refused with `REGISTER_PRINTER_UNSUPPORTED` (409); the worker
    also refuses it. T11b will address timely queue cancellation after Q-08 names the models.
    A drawer error is logged separately and does not stop the ticket spooler.
    The opening deadline travels through the health probe and TCP connection and is checked
    immediately before bytes are written. A claimed request that expires before writing is
    `FAILED / NOT_SENT_IN_TIME`, never retried. A lost hub reply asks staff to check the
    drawer rather than claiming it stayed shut.
  - POS: **No sale** on the start screen (one tap; the toast says "The register should open now"). If the
    register stays shut the cashier presses again or uses the key.
    In Print manager, **Set as this terminal's cash drawer** assigns the printer;
    **Remove this terminal's cash drawer** clears it.
- **Daily close preview/corrections (M6-T12a/b):** managers compare Cash, Credit and Online
  totals, refunds, recorded register movement and No sale counts. Completed counter receipts
  can be corrected Cash↔Credit in full with a reason; the original receipt and paid/completed
  state remain intact, with an append-only transfer and history. No drawer kick or processor
  call. See [DAILY_CLOSE.md](DAILY_CLOSE.md). Final close/day locking shipped in T12c.
- **Recorded refund foundation (M6-T06c1):** a manager-authorized internal store records
  some or all of a completed recorded payment returned to its effective Cash/Credit tender.
  It preserves the original sale, tax, fulfillment and capture; appends a `tender_refunds`
  fact, `REFUND_TENDER` command, `TENDER_REFUNDED` balanced journal, `OrderTenderRefunded`
  revision, audit and outbox in one transaction. Remaining refundable cents are bounded
  under the order lock. Exact key/content replay returns the original receipt after restart
  or daily close; a different request with that key is refused. Corrections determine the
  effective tender; a partially refunded receipt can no longer be reclassified or undone.
  The database verifies companions, same-transaction identity, unchanged sale and live order
  projection. The kitchen ignores this money event. Daily close and bookkeeper export count
  returns on the journal day, preserving closed reports and the original sale/tax (Q-21).
  No new refund is allowed on a closed current business day; later-day returns are allowed.
- **Refund off what the driver hands in (Q-89, owner 2026-11-23).** Cash a driver collected
  is refunded from the register once that driver is cashed out (Q-81). Before the cash-out
  the same refund comes out of the driver's hand: its journal takes the amount from
  `DRIVER_CASH` of that shift (not `REGISTER_CASH`), its `REFUND_TENDER` command carries the
  shift, and one driver cash entry `CASH_RETURNED {paymentId, orderId, amountCents}` is
  written with it (migration `2026112303`; the database refuses the entry without its refund
  and the refund without its entry). The entry lowers the driver's balance and the
  settlement's expected hand-in by exactly that amount; the settlement summary carries
  `cashReturnedCents` when there is any; the daily close counts the refund against driver
  cash, never the counter's; no drawer opens. A register refund (a counter payment, or a
  cashed-out driver's cash) still waits until every driver on the order is cashed out. An
  undo, and cancelling after the sale, still wait for the cash-out. A hub rolled back to an
  earlier release cannot read a shift that holds such an entry (hub-install.md).
  Driver cash and orders containing legacy reader captures are explicitly refused here:
  their refund/settlement lifecycles must be handled in the reviewed combined flow when
  extending split payments (M6-T07). Completed externally paid deliveries are supported;
  no driver account moves. No card data or provider calls. HTTP/POS, durable client recovery,
  manager PIN approval and drawer requests are T06c2, not claimed by this foundation.
- **Recorded refund workflow (M6-T06c2, built).** `POST /v1/tenders/refund`
  `{ paymentId, orderId, expectedRevision, amountCents, reason }`, one idempotency key per
  press, needs a session holding REFUND (managers, the owner); there is no PIN approval for
  other staff. Refusals: 403, 404 `TENDER_REFUND_NOT_FOUND`, 409 `TENDER_REFUND_CONFLICT`,
  `_NOT_REFUNDABLE`, `_AMOUNT_EXCEEDED`, the closed-day refusal; anything else is 503 and
  the same request may be sent again. `GET /v1/orders/:id/tenders` now lists each payment's
  refunds (amount, reason, when, who), `refundedCents` and `canRefund` (a completed order
  whose payments were all recorded at the counter, with something left).
  POS: Orders, **Done**, the order, **Payment**, **Record a refund**: the amount (or "All of
  it"), what happened (four buttons), one confirm. The screen says where the money moves:
  "Give $5.00 from the register" or "Refund $5.00 on the card terminal first". A cashier sees
  the refunds without the button. One press keeps its key, its amount and the revision it
  was sent with: after a lost reply, a signed-out session or "still working" only that same
  request can be sent again; leaving the form then reloads the order and the record. The
  register does not open by itself for a refund (the manager presses No sale).
- **Not built yet:** a starting float and a counted close (only if the owner asks, Q-40),
  card tips on recorded payments (Q-10), a printed settlement.

### Paying with customer credit (ADR-0019; built 2026-11-24)

The owner, 2026-11-24: credit on a customer's file is a **way to pay**, beside Cash and
Credit. The rules in full are in [CUSTOMER_CREDITS.md](CUSTOMER_CREDITS.md) section 5; this is
what the hub writes and how it is taken back. The pay screens, the receipts ("Customer
credit") and the day's books (its own line in the daily close, outside the shop's takings; its
own row in the operations report; its own account in the journal export) are in
CUSTOMER_CREDITS.md sections 6 and 7.

- **The request.** `POST /v1/tenders/customer-credit` (permission `PAYMENT_RECORD`, one
  idempotency key per press) `{ orderId, expectedRevision, amountCents, dueCents, overrideId? }`.
  `dueCents` is always sent; the amount is that balance or a part of it. Answer:
  `{ paymentId, orderId, orderRevision, amountCents, remainingCents, balanceCents }`
  (`balanceCents`: what is left on the file). It is its own request, not a third value of
  `tender`: the Cash-or-Credit choice is also what a refund and a correction name.
- **A manager's PIN every time.** Whoever is signed in, a manager and the owner included.
  Without `overrideId` the hub answers 403 `PERMISSION_DENIED` with
  `{ permission: 'CUSTOMER_CREDIT', overridable: true, challenge }`; the challenge is the hash
  of `{ permission: 'CUSTOMER_CREDIT', change: { action: 'PAY', orderId, expectedRevision,
  amountCents, dueCents } }`. The approval (POST /v1/auth/override, 90 seconds, once) is spent
  in the same transaction as the payment: this shop, this permission, the session that asked,
  exactly that change. Any other approval is `TENDER_APPROVAL_SPENT` (403), nothing written.
- **The checks come before the PIN.** The request's shape; the order and what is due (the
  refusals of a recorded payment: `TENDER_CONFLICT`, `TENDER_AMOUNT_MISMATCH`,
  `TENDER_ORDER_UNAVAILABLE`, `TENDER_CARD_PAYMENT_OPEN`, `TENDER_KEY_REUSED`); the order's
  customer (422 `CUSTOMER_CREDIT_NEEDS_CUSTOMER`; 409 `CUSTOMER_CREDIT_IN_USE` when the order
  has already used another customer's credit); the balance (409 `CUSTOMER_CREDIT_SHORT` with
  `{ balanceCents }`). Only then is a PIN asked for. Without an approval these are checked
  read-only; with one they are checked again under the payment's locks (the order, the shop,
  then the customer's row, so two terminals cannot both spend the same credit).
  `TENDER_DRIVER_COLLECTS` does not apply: a delivery out with its driver can be paid by
  credit at the counter, and the driver then collects that much less.
- **What one payment writes, in one transaction:** the approval, spent (and its
  `MANAGER_OVERRIDE_USED` audit row); a two-line journal (`CUSTOMER_CREDIT_REDEEMED` plus,
  `ORDER_CLEARING` minus; source `CUSTOMER_CREDIT_RECORDED`); the payment row
  (`tender_type = 'CUSTOMER_CREDIT'`: no shift, nothing handed over, no change, no tip, no
  provider); the credit ledger's `USE` entry for that payment row, minus the amount; the order
  event `OrderCustomerCreditRecorded` and the new revision (PAID when the payments reach the
  total, else PARTIALLY_PAID; never COMPED); the money command `RECORD_TENDER` (its request
  names `tender: 'CUSTOMER_CREDIT'`, never the approval); the outbox event `tender.recorded`;
  and an audit row `CUSTOMER_CREDIT_USED` (the amount, the order, the customer, the ledger
  entry, who approved and with which approval: ids and cents, no name and no reason text).
  The cash drawer does not open. The kitchen is not told. The customer receipt prints by
  itself when nothing remains due, as for any payment.
- **Checked by the database** (migration `2026112402`). The recorded-payment trigger now
  checks this kind too, by name (its account, source and event are never "otherwise card"),
  and refuses a payment row by credit without exactly one `USE` entry for that row, that
  order, the order's own customer and the same amount. The credit ledger's own rules refuse
  the entry without its payment and a balance below zero.
- **Undo.** `POST /v1/tenders/undo`, its rules unchanged (PAYMENT_RECORD and REFUND, or a
  manager's PIN; not on a completed order; any of the three reasons): the reversal row of the
  same kind, the `TENDER_REVERSED` journal on `CUSTOMER_CREDIT_REDEEMED`, the event, the audit
  row, and the ledger's `RETURN` entry for the reversal row, on the file the credit came from.
  The database refuses the reversal without that entry. No drawer opens. The answer's
  `tender` is `CUSTOMER_CREDIT`. Once the customer has been erased the entry that says whose
  credit it was is gone, and the payment can no longer be undone.
- **Cancel.** Right after a cancel is saved (before the sale or after it) the hub takes back
  every payment by credit still standing on the order, through that same undo, as money given
  back, in the name of the person who cancelled. No further PIN and no REFUND: nothing is
  handed over a counter, and the cancel itself was authorized. Each payment is its own
  transaction. If one cannot be put back the cancel still stands, the payment stays on the
  order's Payment sheet, and the day's close waits for it like any money held on a cancelled
  order. A cancel after the sale is not refused because of a payment by credit. Cash and
  Credit on the same order are untouched: a person hands those back and records it. A
  delivery cancelled from its failed run (the dispatch board's "cancel" for a failed stop)
  returns its credit the same way; a draft cancelled by the website or the phone agent holds
  no payment and needs nothing. While a payment by credit stands on an order, the order's
  customer cannot be changed or taken off (409 `CUSTOMER_CREDIT_IN_USE`).
- **Refund and correction.** A refund of the Cash or Credit part of an order also paid by
  credit works as before and returns no credit. A refund of the payment by credit itself is
  refused (409 `TENDER_REFUND_CUSTOMER_CREDIT`: "Customer credit is put back by undoing the
  payment or cancelling the order"). A correction is never for a payment by credit.
- **The list.** `GET /v1/orders/:id/tenders` shows it as `CUSTOMER_CREDIT` (never Credit or
  a card on the reader), with its undo reasons; `canRefund` is always false for it.
- **Upgrades:** once a payment by credit has been recorded, the previous release cannot read
  that order's payment event. Fix forward; do not roll the hub back past this release.

## Source of truth and states

Fulfillment and payment remain independent. Failed delivery cancellation does not
refund, successful delivery does not capture, and driver return does not settle.
The hub owns the quote, outstanding amount, allocation and resulting payment state.
Clients display hub amounts and send versioned intents with idempotency keys.

Proposed payment-attempt states: CREATED → PENDING → AUTHORIZED → CAPTURED;
automatic capture may go directly from PENDING to CAPTURED. FAILED and CANCELLED
are confirmed outcomes, not guesses from a timeout.
An uncertain response stays PENDING/needs reconciliation, never a new attempt
with a new key. Authorization alone is not capture. REFUNDED/PARTIALLY_REFUNDED
derive from separately confirmed refund records. Captures and refunds emit order
events and immutable revisions in the transaction that books their ledger facts.

For cash collection, the driver confirms actual cash received for the selected
order. The hub determines due from confirmed payment allocations and current
revision. Tendered cash and change must reconcile to the captured order amount;
retained cash tips are declared separately. Cash collection needs a reachable hub
in this first release. Lost replies recover the same saved request before another
collection is allowed. No browser acknowledgement alone marks an order paid.

T10b2b internal implementation: CAPTURE_CASH requires the cash-state version and
order revision, positive collected cents, and tendered cents covering collection.
Only the shift's eligible active/successful delivery attempt may collect; a
successful returned stop can still collect before shift closure. Failed/resolved
attempts cannot. The immutable shared payments row, cash movement, balanced journal,
OrderCashCaptured event/revision, durable receipt and notifications commit together.
Partial/full status comes from confirmed payment sums versus the saved hub quote.
Cash tips remain a separate declaration. Changes to an already-captured order's
total require a future reviewed adjustment/refund flow; contact-only changes that
preserve totals remain governed by the usual fulfillment/edit permissions.

Scoped cash HTTP routes and shared POS/driver UI are implemented; real-hub
synthetic verification is in M5-T10-verification.md. No payment provider is enabled.

For cards, only Stripe Terminal/hosted payment flows handle card entry. Provider
adapter calls and keys stay on the hub; only confirmed captured provider amounts
can become payments/tip liabilities. T03a1 added the internal SDK boundary; the
owner-authorized test sandbox and simulated reader are now provisioned (see
runbooks/stripe-sandbox-setup.md). Durable integration and checkout remain planned;
no live setup or completed payment-provider acceptance is implied.

## Driver settlement integration

T10b2c2a internal implementation: accept confirmed card-capture facts only through
an internal service for a future verified provider adapter/inbox. Record them in
the shared payments table with opaque provider account/reference identity, base
order cents and separate tip cents. No public command can fabricate this fact.
Provider code must durably retain its verified fact before accounting; stale-order,
overpayment or closed-state conflicts require reconciliation, not discarding the
provider result or blindly trying a new charge. This slice uses synthetic facts
only and does not implement or activate a payment provider.

Delivery tips can be captured before a driver is assigned. Hold those cents in a
separate TIPS_HELD liability account until successful delivery, then attribute
each captured tip once to the successful driver's open cash shift. Failed/retried
attempts do not earn the tip. A capture confirmed after delivery can use that same
successful stop if its shift remains open/unsettled; a closed-state conflict must
remain visible to the future provider reconciliation workflow. Do not modify a
settled history. Every attribution transfers liability from TIPS_HELD to
DRIVER_TIPS_PAYABLE and records a source-linked immutable cash history entry.

T10b2c2b implemented internally: manager payout selects earned-tip entries and positive allocated cents, validates
remaining liability and available drawer cash under the shared location/shift
lock, and posts DRIVER_TIPS_PAYABLE against DRAWER_CASH. Partial/prior payouts
remain supported. The physical payout confirmation, allocations, receipt and
notification commit together. No fees or shortage offsets reduce the tip.
Immutable normalized allocation rows and deferred database checks prevent overpaying
an earned source, adding allocations later, or settling while tips remain owed.
Settlement summaries retain actual earned and paid totals. Existing uppercase-ID
receipts replay through canonical request comparison with the original actor/device;
changed amounts or actors still fail. Scoped HTTP/UI integration is implemented.

Actual bank issuance, captured customer cash, manager cash receipt and card-tip
payout are distinct audited facts. The initial bank recommendation is2000 cents,
explicitly confirmed from a chosen drawer, never silently copied from a declaration.
No per-mile/per-delivery vehicle reimbursement is part of the normal company-truck
workflow. Cash tips stay with drivers. Card tips remain owed until an actual,
manager-confirmed drawer payout allocates each cent once. Payroll export must
distinguish already-paid tips from tips still owed to prevent double payment.

## Required integration evidence before use

Tests must prove exact outstanding amount, full/partial collection, change,
repeated keys, changed-key payload rejection, conflicting managers, service restart,
capture/ledger/order/outbox rollback, stale revisions, current authorization before
replay, failed-delivery payment isolation and tip allocations that cannot overpay.
UI needs lost-reply/storage-failure recovery and real-hub synthetic cash handoff.
T10 simulation must balance cash, drawer movements and tips to the cent. Card
approval/decline/cancel/network/refund tests require the later FakeProvider and
Stripe sandbox/simulated reader. No real money/hardware is part of these checks.

Q-36 approves the reviewed foundation, the common-ledger prerequisite adjustment,
and continued cash/settlement implementation and commits without repeated approval.
H-PROD/live keys/spending remain separate gates. Q-18 workflow answers are settled.
The current implementation checkpoint and remaining verification are in PROGRESS.

## Delivery cash HTTP boundary (T10b3)

- `GET /v1/cash/mine`: the signed-in employee's current open shift, or null.
- `GET /v1/cash/shifts/:id`: own current/historical shift, or any local shift for
  CASH_MANAGE. Missing and non-owned shifts return the same404.
- `GET /v1/cash/drawers`: CASH_MANAGE only; current ledger balances.
- `POST /v1/cash/commands`: strict CashCommand and Idempotency-Key; CASH_COLLECT
  required, plus CASH_MANAGE for drawer/bank/hand-in/payout/settlement intents.
  Defaults grant both to owner/manager, CASH_COLLECT only to drivers. Custom roles
  performing manager cash commands must retain both permissions.

Cash view returns the projection, immutable settlement, active-run indicator and
hub-priced order/revision/captured/due summaries from one repeatable-read snapshot.
No customer addresses/phones or provider references appear. Only current active or
successfully delivered stops belong in the collectible set; failed/reassigned
attempts are excluded. Successful returned-run orders remain collectable until
paid/settled. No silent pagination truncates this shift's order money.

The HTTP cache scopes by location/device/employee/current manager authority; the
durable command receipt retains original actor and intent. Current authorization
precedes either replay. A lost response can retry the exact saved key and body
after hub restart, even after the HTTP cache expires. Internal confirmed-card facts
and arbitrary journals are never public commands.

The money realtime topic is location-scoped and requires signed-in CASH_COLLECT
at connection. Notifications contain IDs/version only; all monetary details come
from freshly authorized HTTP reads. Clients must refresh after reconnect and poll
as a fallback, and clear visible financial state on failed/denied reads. Permission
changes on an existing socket cannot disclose balances through its ID-only events.

## M6 provider contract and durable attempt lifecycle (planned)

Owner requirement (2026-11-08): make a future processor change practical when rates
or service improve. ADR-0003 defines the portability boundary. The current port
and fake are the foundation, not proof that provider switching is implemented.
Durable T03a2/T04 work must bind attempts, operations and observations to a provider,
account and environment independently of the current default. Preserve the existing
shared ledger's provider/source identity; keep provider-specific validation and SDK
objects inside the adapter. The ledger consumes normalized confirmed money facts.
T03a2a adds strict optional `providerScope: { provider, environment }` to internal
confirmed capture facts. New adapters must always supply it from their saved
binding, never from a browser or mutable default. Scoped receipts and database
uniqueness include provider/environment/account/reference. Environments are TEST
or LIVE as a data discriminator; accepting a synthetic LIVE-labeled fact in a
test is not authorization to activate a live provider.

Migration0816 adds nullable provider_name/provider_environment without updating old
payments or receipts. Unscoped historical/synthetic callers retain their original
account/reference namespace and byte-compatible command keys/hashes. Do not infer
that old rows belong to Stripe or retroactively label them. New scoped captures use
versioned keys; the database checks their exact scope against the immutable receipt
and retains append-only protections. The raw old account/reference identifiers may
also exist in a new explicit namespace; this is deliberate, not a way to retry an
existing payment. Durable attempts/inbox must prevent recording the same provider
fact under different namespaces. This slice does not implement those services or
change the default processor; migration0816 is applied to local dev after full-gate
commit62e6c4b. No live shop or provider was changed.

Required regression evidence: changing the default leaves existing attempts bound
to the old provider; delayed observations, refunds and reconciliation still route
there; identical reference strings from different providers/accounts cannot collide;
an unresolved attempt cannot be retried on the replacement provider; unsupported
capabilities fail explicitly without silently changing capture or tip behavior.
New attempts use the new configured binding only after its integration is verified.
No second processor, live configuration or automatic rate routing is added now.

The provider port is hub-only, with createCheckout, getStatus, capture, cancel,
refund and reconcile (ADR-0003), plus separately keyed process for reader start
and deliberate same-intent retry after decline. Saved payment methods remain deferred. Inputs use
hub-priced base cents and separate tip cents, USD, location/order/attempt identity,
reader identity and an explicit capture mode. No card data or browser secrets.
The first fake exercises provider outcomes only: it does not authorize staff,
price, mutate orders, journal money or prove Stripe compatibility.

Persist an attempt and exact provider operation/key before network I/O. Store the
provider account/reference as soon as known. Separate keys for create, reader
processing, capture, cancel and each refund; retry one operation with identical
parameters. A reader's action success is not captured-payment evidence. Cancellation
must reconcile the PaymentIntent as well as the reader action; a race may already
have captured. Decline permits another presentation on the same intent only after
reconciliation and explicit staff action, not an automatic new charge.

Network failure means UNKNOWN observation, not FAILED payment. Keep the order
balance reserved by the unresolved attempt; another terminal cannot charge that
same outstanding amount until reconciliation releases it. Reserve selected split
amounts transactionally and cap combined captures/reservations by the saved quote.
Do not hold a database transaction open during a provider call.

Hub command receipts persist independently of provider retry windows. For Stripe
API v1, retry identical requests within the documented first24 hours; beyond that,
reconcile before any further mutation. Provider5xx/409/network errors must not
generate new keys. See [Stripe error handling](https://docs.stripe.com/error-low-level).

## Verified inbox and reconciliation (planned T04/T10/T13)

T03a2b1 implements internal payment reservations in additive0818. The hub locks
the order and location, reserves only unpaid/unreserved base cents, and saves the
original provider/account/environment/reader/amount/capture mode and actor. Exact
authorized retries return the original intent. Cash and other captures cannot spend
reserved cents; repricing or closing an unresolved order is blocked. Only a matched
authenticated intent cancellation releases a reservation. Captures convert their
own reservation atomically with accounting; permitted cash payments can advance
the order revision while the original reservation revision remains in the receipt.
Both SQL and service require READ COMMITTED. Scoped provider references cannot be
shared by an unlinked capture and reservation in either write order. Append-only
events validate each transition, including intermediate states in one transaction.
These are internal primitives: no browser payment facts or network calls are exposed.
T03a2b2 adds immutable operation commands (original intent plus adapter version,
kind, key and reference), append-only possible sends and sanitized responses. The
journal saves a send before I/O and leases it for up to60 seconds. Its retry cutoff
is fixed23 hours after the first possible send, conservatively inside Stripe's24h
maximum; retries never extend it. Observed expiry or backward-clock detection saves
an immutable send-block marker, so restart or a later clock correction cannot reopen
the retry window. Contradictory receipts also require reconciliation. Late matched responses remain acceptable after
lease/expiry; they neither rewrite earlier responses nor book money automatically.
CREATE, CAPTURE and both cancellation operations cannot acquire replacement keys
on an attempt. A separate PROCESS key requires the previous operation's receipt;
the gateway must additionally reconcile a proven decline and authorize another
presentation. Only the gateway can validate external identity, serialize the reader,
check a send lease immediately before dispatch, and dispatch the pinned adapter
version with identical parameters. The journal is internal, with no HTTP endpoints.
No raw Stripe/card payloads are stored. The actual adapter remains required.

T03a2b3 implements `StripeSandboxTransport`, the low-level SDK executor. It accepts
only the saved command, matching original binding and pinned adapter version. The
journal supplies sentAt/leaseUntil/retryBefore; transport checks them before reads
and immediately before its single POST. Restricted TEST keys only, no SDK retries.
Known location/reader resources must match before mutation. Intent replies are
validated and returned independently of reader replies, with no secondary lookup
that could discard a successful CREATE/CAPTURE response. PROCESS must acknowledge
the intended intent, including completed/failed actions; CANCEL_READER must return
a cleared action. Read-only intent observation works with an unreachable reader.
This is not yet a full checkout gateway or PaymentProvider implementation: the hub
must serialize reader ownership across unknown outcomes, persist replies, reconcile
captures/cancellation and authorize staff. No public checkout is exposed by this class.

T03a2b4 adds the internal `PaymentCheckoutGateway` and `CheckoutRecoveryStore`.
Additive0820 stores persistent scoped reader claims, immutable normalized observations
and cancellation requests. A reader claim has no expiry. Release requires a terminal
attempt, an idle/reachable reader observation at that terminal attempt version, and
no unresolved/conflicting reader-cancel operation. Send insertion and release lock
the same claim row, so an uncommitted cancellation cannot cross into the next checkout.
An uncertain CANCEL_READER may retry its original key after terminal payment only
while ownership is still held and the original operation retry window remains valid.
Terminal intent plus idle reader proof can resolve an unknown PROCESS acknowledgement.

The gateway prepares/claims/sends/completes without holding a transaction during
network I/O, resolves saved binding and adapter versions, and reconstructs unambiguous
completed operation receipts before polling. Missing historical adapters report
CONFIGURATION_REQUIRED rather than switching to the default processor/version.
Capture evidence is retained before accounting. Capture inbox facts use original
reservation amounts, revision and actor, plus one canonical first-observed timestamp.
Recovered operation evidence retains the receipt's original recorded_at and uses
inbox source OPERATION; real polling uses POLL. Later observations never rewrite
that canonical fact. Saved capture evidence prevents contradictory cancellation
from releasing its reservation before accounting/reconciliation.

Start/cancel enforce the supplied current collection authority before replay;
background recovery uses the already-authorized saved intent. This does not replace
HTTP staff/location authorization. Decline presentation retry, background scheduling,
exception UI, production configuration, public routes and payment UI remain separate
integration work. ConfirmedCardStore still accepts delivery captures only; counter
checkout eligibility must be explicitly tested/extended before T05 is exposed. No
actual Stripe payment mutation or browser checkout acceptance is claimed by these tests.

T03a2b5a (additive0821) adds deliberate presentation after a decline. PROCESS keys
are per presentation generation, `<attempt>:PROCESS:<n>`; generation 1 is the first
presentation and each later one needs an append-only `checkout_presentation_requests`
row (staff actor, request key, the two evidence observations). The database refuses
any PROCESS operation whose key is not the current generation's, so no presentation
exists without its request. `retryPresentation(location, attempt, context,
seenGeneration)` requires current collection authority and the generation the
cashier saw (`status().generation`): if another terminal already retried, nothing is
presented, so a slow request cannot approve a later decline nobody saw. It first
recovers the previous generation's acknowledgement with its ORIGINAL key (within its
lease and retry window; otherwise UNKNOWN and nothing is requested), then reads the
intent and reader again. Every gateway read is stamped with `observed_after`, the
attempt's highest observation ordinal when the read began; only reads that began
after the acknowledgement count. Proof is intent PENDING plus reader DECLINED with no
newer non-decline reader reading. The trigger re-checks all of it and refuses with
distinct codes: CP001 attempt no longer open (not reserved, cancel requested,
capture/cancel operation, any non-PENDING intent), CP002 previous presentation
unresolved, CP003 evidence missing or stale (the gateway gathers fresh evidence once
more), CP004 not the next generation. Without proof nothing is presented and
`advance` acts on the new evidence (a late approval is booked, a wait reported). A
request key replays; two terminals racing produce one generation. Attempt ids are
accepted in any letter case. `advance` treats a decline of the current generation as
final until staff act and sends the current generation's PROCESS when a saved request
has not gone out (e.g. after a crash). The same intent and reservation are reused: no
new CREATE, charge or reservation release. `status` reports phase (CREATING,
PRESENTING, WAITING, IDLE, DECLINED, READER_UNAVAILABLE, AUTHORIZED, CANCELLING,
CAPTURED, CANCELLED), presentations, generation, canRetry (also needs the reader
claim and a configured adapter), canCancel and exceptions (RECONCILE_REQUIRED,
CONFLICTING_RECEIPTS, CAPTURE_NOT_APPLIED) from durable facts with targeted queries
and no provider I/O. `pending` lists reserved attempts and finished ones still
holding a reader, least recently observed first. Independent review found no
blockers; its nine findings (unseen second decline, missing DB link, error mapping,
id case, stale reads, starvation/backoff, status wording, doc, tests) are fixed with
tests. Not yet done: public routes, UI and a real sandbox decline (no documented
number-free decline selector was verified, and no card numbers belong in our code;
the simulator-backed tests cover decline).

T03a2b5b wires the hub. `CARD_PAYMENTS=off` (default) exposes nothing. `sandbox`
requires `STRIPE_RESTRICTED_KEY` (restricted TEST keys only; live or secret keys fail
config without echoing the value), `STRIPE_ACCOUNT_ID`, `STRIPE_TERMINAL_LOCATION_ID`
and `STRIPE_READER_ID`; the API's dev/start scripts also read the ignored
`.env.stripe-sandbox`. New attempts use that binding; the resolver answers only for
the exact saved binding and pinned operation version, so an attempt saved under
another account/reader/version reports CONFIGURATION_REQUIRED. The key reaches only
the transport factory. `CheckoutRecoveryScheduler` runs one pass at a time every
`PAYMENT_RECOVERY_MS` (default 2 s): `pending` then `advance` per attempt, errors
reported per attempt. A pass sends only what staff already authorized (the intent's
CREATE and first presentation, a saved retry's presentation, capture of an
authorization, a requested cancellation). Attempts waiting on a person (DECLINED,
EXCEPTION, CONFIGURATION_REQUIRED, READER_BUSY, UNKNOWN) back off per attempt,
doubling to 60 s; `reset(id)` returns one to the fast path after a staff action.
Journal leases keep a second hub process from sending twice, but T-03
(single-instance outbox pump) applies here too before the pilot.

M6-T05a adds the hub's card checkout API (`/v1/card-checkouts`). The terminal sends only
the order, the revision it saw and its own attempt id (UUIDv7, so a lost reply retried
with the same id and Idempotency-Key reuses the attempt); the hub computes the balance
due (saved quote total minus payments and unresolved reservations), reserves it with
tip 0 and automatic capture on the configured binding, and answers the durable status.
GET returns status for one attempt or every attempt of an order; retry takes the
generation the cashier saw; cancel records a staff cancellation. All routes need the new
CARD_COLLECT permission (Q-39 default: cashier, manager, owner; migration 0822) and the
current session; each staff action resets that attempt's background backoff. Errors map
to CARD_* codes; provider and SQL details are never returned. ConfirmedCardStore now
accepts pickup, dine-in and catering captures only with tip 0 (Q-10 open; delivery keeps
its driver-tip flow). With CARD_PAYMENTS off every route answers 503 CARD_PAYMENTS_OFF.
The simulated reader's test card is never reachable from hub routes; demos use a
sandbox-only dev command.

M6-T05b adds the POS side. The hub's health probe reports `cardPayments`, a boolean. The
ticket shows "Pay by card" when the hub takes cards, the cashier has CARD_COLLECT, and the
order is sent, open, priced by the hub and not fully paid. The card payment sheet resumes
the order's open card payment or starts one, once per open sheet. The terminal sends no
amount and no tip, only its attempt id, the order and the revision on screen. One loop
talks to the hub at a time, so polls never overlap, and a late reply never moves the
status backwards. The sheet reports "Paid." only when the hub has booked the capture.
Present again appears only when the hub allows a retry, and it sends the generation the
cashier saw. Cancel needs a confirmation and can be backed out of with Keep payment.

The sheet says "take cash" only when the hub answers that card payments are off. If the
hub never answered, it warns that a payment may be on the reader and never starts one later. Once a
start was sent, losing the hub shows "the reader may still be asking for the card, do not
take cash yet". The sheet keeps checking and resends a start that got no reply with the
same attempt id. A card payment is never queued offline. While this terminal still has
order changes queued, or when an edit refusal opened it, the sheet can resume or cancel an open payment but not start one.
An edit that the hub refuses because a payment holds the price
(ORDER_PAYMENT_ADJUSTMENT_REQUIRED) tells the cashier to finish or cancel the card payment
and opens the sheet. Closing the sheet does not stop the payment: the hub keeps
recovering it, and reopening the sheet resumes it.

M6-T05d lights the header's Reader light. The transport gets a read-only
`readerHealth()`. It retrieves only the configured reader and validates it as
strictly as checkout reads do. The hub's `GET /v1/card-reader` is open to any
signed-in staff. It answers ONLINE, BUSY (any reader action in progress), OFFLINE or
UNKNOWN. BUSY also covers an open card payment that holds the hub's reader claim (after
a decline Stripe shows no action, but another order would wait). One Stripe read per
15 s is shared by every terminal; failures are cached
as UNKNOWN with no provider details. Terminals poll every 15 s, and only while someone
is signed in and the hub takes cards. The light is never payment state: payments
follow the attempt's own status.
M6-T05e adds "Send & pay by card": the order goes to the kitchen first, and the card
sheet opens only when the hub accepted and fired it and money is still owed. Otherwise
the cashier is told why no card payment started. Sent tickets show the hub's payment
status (paid, partly paid, comped, refunded, partly refunded, disputed).

M6-T10a gives managers a read-only list of card payments that are open or need
attention: `GET /v1/card-attention` (new permission PAYMENT_REVIEW, manager and owner,
migration 0823), opened from the header Reader light. It lists attempts with an
exception (blocked for reconciliation, conflicting receipts or a capture not applied;
since M6-T10b only while the payment is open), then attempts background recovery still follows. Reasons: EXCEPTION,
READER_HELD (finished more than 60 s ago, reader still held), WAITING_LONG (open over 3 minutes),
OPEN. At most 50, most urgent first; an attempt the hub cannot read is counted and
logged, never hiding the others.

M6-T10b adds the manager's tools for a stuck card payment (PAYMENT_REVIEW; migration
2026110911). All of them make the hub look and act on what it finds; nothing is ever marked
paid or cancelled by hand. Two rules sit under them: **the payment never waits on the
reader**, and **the reader is released only on proof**.

- **A cancel always finishes when nothing was presented.** The reader is claimed only once
  an intent exists (after CREATE). When staff cancel a payment for which no presentation was
  ever prepared and which does not hold the reader: with no intent reference the reservation
  is released at once, with no Stripe call (the internet may be down; an intent Stripe may
  have made from a lost first request is never presented, because nothing is sent for a
  cancelled attempt); with a reference the intent is read and cancelled at Stripe without
  touching the reader, also while another payment holds it. A database trigger allows a
  cancelled attempt without a reference only on a saved cancel request and with no operation
  other than CREATE.
- **A payment behind a busy reader waits and says so.** While another attempt holds the
  reader, an attempt without an intent asks Stripe for nothing and answers READER_BUSY
  (status phase `READER_BUSY`: "The card reader is busy with another payment"). It starts by
  itself when the reader is free, or the cashier cancels it at once.
- **A cancel never waits on the reader.** The reader's action is cancelled first
  (CANCEL_READER), then the intent (CANCEL_INTENT). When the reader cancel fails in this
  pass, or can never be confirmed (stopped, its 23-hour window closed, its answers
  conflict), the intent is cancelled anyway. Stripe decides that alone and refuses once a
  card was approved, so nobody is charged for a cancelled payment and the order can take
  cash at once. A pass that finds another pass sending the reader cancel waits for it. The
  reader stays held by the cancelled attempt; the background pass sends the reader cancel
  again every minute (same key) and releases the reader as soon as it is answered idle.
  Checked in the Stripe TEST sandbox (smoke scenario E): after its intent is cancelled the
  reader still shows the prompt until its own action is cancelled.
  One bounded wait: a presentation that was sent and never answered may still reach the
  reader. Unless the reader already shows the prompt, the cancel waits for that
  presentation's lease (a minute at most) before it clears the reader, so a late prompt
  cannot appear after the only reader cancel was spent.
- **A cancel is never followed by a card prompt.** `advance` asks for the cancel request
  again after CREATE and after the reader is claimed, and the database refuses to prepare a
  presentation, or to send one already prepared, once a cancel request exists (all three
  lock the attempt row).
- **Conflicting receipts no longer stop a requested cancel.** Stripe refuses to cancel a
  captured intent and a capture read on the way is booked, so cancelling stays safe.
- **What counts as an exception.** `exception` is about the payment and only while it is
  open (RESERVED): a blocked or conflicting operation other than the reader cancel, or a
  capture not applied. A finished payment is settled and never an exception; trouble with
  the reader cancel only keeps the reader held (`readerHeld`, list reason READER_HELD after
  60 s). `GET /v1/card-attention` therefore lists open payments and finished ones that still
  hold a reader, and nothing stays on it for good.
- **Check with Stripe** (`POST /v1/card-checkouts/:id/reconcile`): a fresh read of the
  intent, saved as an observation even when receipts conflict (ordinary recovery stops there
  before reading), then the ordinary recovery step, which books a capture or releases a
  cancellation from that saved reading. Answers what Stripe said (or that it did not answer)
  and the payment as it stands. Audited (CARD_PAYMENT_CHECKED: who, what Stripe said, what
  the hub did).
- **Release reader** (`POST /v1/card-checkouts/:id/release-reader`): Stripe is read and the
  ordinary step runs first (it usually releases the reader by itself). Otherwise, on a fresh
  reader reading taken now, the claim is released when the payment is final (finished here,
  or a saved CAPTURED or CANCELLED reading), the reader reads idle, and any unconfirmed
  reader cancel was stopped and is at least ten minutes past its last send's lease (it
  cannot still land on the next customer's card). The first call that finds the reader idle
  stops that cancel for good (block reason MANAGER_STOPPED, reader cancels only; audited
  CARD_READER_CANCEL_STOPPED) and answers CANCEL_IN_FLIGHT with `retryAt`; without the stop
  the background pass would send it again every minute and the ten minutes would never
  pass. The trigger on the claim enforces the same rules and requires a manager release row
  (`checkout_reader_releases`: who, which reading, when; the reading at most a minute older
  than the row) for the relaxed cases; the release is audited (CARD_READER_RELEASED, with
  the request id). Refusals say why: PAYMENT_OPEN, READER_NOT_IDLE, CANCEL_IN_FLIGHT,
  PROVIDER_UNREACHABLE, CONFIGURATION_REQUIRED.
- **Nothing is sent to a released reader.** The send trigger refuses a presentation or a
  reader cancel for an attempt whose claim was released.
- **Background pace.** A finished payment that still holds its reader is looked at every
  8 s at most, not every pass (each look reads the reader at Stripe and saves the reading);
  a manager's action looks at once.
- **The manager's screen** offers Release reader for a payment that is finished, or that
  has a capture on file (phase CAPTURED) whatever else is wrong with it; never for an open
  one.
- **The adapter and a busy reader.** While the reader shows another payment's action the
  Stripe adapter refuses CREATE, PROCESS and CANCEL_READER. Cancelling or capturing this
  payment's own intent does not involve the reader and goes through.
- **Check a refund now** (`POST /v1/card-refunds/:id/reconcile`): the refund's next step at
  once, on its saved command and key.
- A capture Stripe made that the books refuse (CAPTURE_NOT_APPLIED) has no hub-side remedy
  yet beyond releasing its reader: refund it in the Stripe Dashboard and tell the owner. No
  path to it is known (reservations hold the balance and the order open).
- Known limits, to close with M6-T10e and to check on the real reader before go-live
  (GO_LIVE_CHECKLIST section 5):
  - The hub has one reader cancel per payment (one idempotency key). When the reader still
    shows a cancelled payment's prompt and that cancel was already answered, or none exists
    (the intent was cancelled outside the hub), the hub cannot clear the reader itself: the
    prompt goes when a card is tapped on it (refused, not charged), someone cancels on the
    reader, or the reader restarts; the hub then releases it by itself.
  - Stripe answers a repeated idempotency key with its first result, errors included, for
    24 hours. A reader cancel Stripe once answered with an error may therefore never succeed
    on a re-send; the manager's Release reader (stop, then about eleven minutes) is the way
    out. M6-T10e: a manager's "Clear reader", a fresh reader cancel with a new key.

Polling timestamp limit: retrieved PaymentIntent/Charge `created` is object creation,
not a capture timestamp. Future gateway normalization must persist and reuse the
first verified hub observation time, documenting its provenance; never substitute
creation time for manual capture. Provider event times may be retained separately.
The sandbox helper can present the documented default successful card without card
numbers; its exact restricted-key permission remains unverified. Sources:
[PaymentIntent fields](https://docs.stripe.com/api/payment_intents/object),
[simulated presentation](https://docs.stripe.com/api/terminal/readers/present_payment_method).

Stripe v1 POST retries are limited to24h; an HTTP200 PROCESS response acknowledges
the reader action, not capture. Reader cancellation has no conditional intent
parameter and must never target a different attempt's work. Empty PaymentIntent
search is not proof of failed CREATE because search is eventually consistent.
Sources: [idempotency](https://docs.stripe.com/api/idempotent_requests),
[retry limits](https://docs.stripe.com/error-low-level#post-requests),
[reader cancellation](https://docs.stripe.com/api/terminal/readers/cancel_action),
[search consistency](https://docs.stripe.com/api/payment_intents/search).

T04a internal prerequisite: `ConfirmedCardStore.recordInTransaction` composes with
the caller's transaction; `record` retains its transaction-owning wrapper. An inbox
consumer can commit the existing capture/ledger/order/outbox effects and its applied
marker together. Results are provisional until the outer commit. Tests prove outer
failure rolls everything back and retry/replay creates one payment. This method
does not verify a provider message, persist observations or implement an inbox;
those remain separate responsibilities, and a durable observation must exist before
application so a rollback cannot lose the provider fact.

T04b implements the internal **capture-only** `VerifiedCardInboxStore`. `observe`
accepts only normalized CAPTURED facts with explicit providerScope, account,
original local actor, source WEBHOOK/POLL and stable eventRef. It commits before
`apply` starts. The observation body and identity are immutable. Equal event
identities replay only identical content at the same location; duplicate provider
events and poll observations of one capture share the accounting source receipt.

`apply` locks one inbox entry, then uses the capture service's order/location lock
order in the same transaction as its APPLIED marker. Known business rejections
become retained EXCEPTION entries with allowlisted codes. Infrastructure failures
roll back accounting and leave the already-saved observation PENDING. A conditional
exception update cannot overwrite another worker's successful application. SQL
checks bind applied markers to the exact scoped payment, order, amounts, capture
time, command and revision. Terminal entries cannot be rewritten or deleted.

This internal store does **not** authenticate webhook payloads or accept browser
facts. The future verified adapter must derive facts from authenticated provider
state and the immutable local attempt; do not pass provider metadata directly.
No webhook endpoint, polling worker, exception-resolution UI, pending/authorized
intent handling or non-delivery capture eligibility is implemented by this slice.
Exceptions remain retained for explicit reconciliation, never a new charge. The
scoped `get`/`pending` methods are internal; callers must apply their own staff
authorization before exposing anything to a UI. Migration0817 shipped e50b63f
after independent review and the full gate, and is applied to local development.
Real adapter/checkout acceptance is still outstanding.

Persist verified, minimally retained provider observations in a durable inbox,
uniquely keyed by account and event identity, before accounting consumption.
Verify webhook signatures over raw bytes with timestamp/replay checks; polling
authenticated provider state uses the same ingestion path. Do not log raw payment
payloads or allow browser-submitted provider facts. Webhook relay delivery is
durable/retryable; polling recovers missed events and pending/unknown attempts.

Deduplicate by business capture/refund identity as well as event ID, since several
events and polling can describe one payment. Fetch authoritative current status
when events arrive out of order. Never regress a capture to pending. Apply the
existing confirmed-card service only after account/order/currency/amount matching;
commit its order event, journal and inbox applied marker atomically. A stale quote,
closed shift, unknown order or excess capture leaves an explicit reconciliation
exception with the provider fact retained; it must not disappear or trigger a
second charge. Refund/dispute facts need their own immutable stores, not updates
to original captured rows. Scheduled reconciliation compares provider captures,
refunds and settlements with journal sources; differences remain visible until
explicitly resolved. Payout matching uses provider balance transactions and fees,
not an assumed percentage or the date of the order.

## Refund and void behavior (M6-T09, built in the TEST sandbox)

An unpaid void changes the order, not the provider (order cancel). An uncaptured
authorization requires confirmed cancellation (the checkout's CANCEL_INTENT). A captured
payment requires a refund. Manager authority, a reason, source payment and exact base/tip
allocation are required. Reserve pending refund allocations under source locks so
concurrent managers cannot refund more than captured. A request acknowledgement is not
money returned: PENDING/UNKNOWN remains reserved; only confirmed FAILED/CANCELLED releases
it and SUCCEEDED posts refund/order/journal facts once. Partial refunds preserve the
original capture and remaining balance. Full refund means all eligible captured cents,
not the order's latest edited price. See [Stripe refunds](https://docs.stripe.com/refunds).

How it is built (migration 2026110910, `CardRefundStore` / `CardRefundGateway`,
`POST /v1/card-refunds`):

- **Request.** The terminal sends its own refund id, the payment, the order amount and a
  reason (CUSTOMER_COMPLAINT, WRONG_ORDER, ORDER_CANCELLED, CHARGED_TWICE, OTHER with a
  note). Starting one needs CARD_COLLECT and REFUND: a manager's session, or a manager PIN
  approval whose challenge names this refund id, payment, amount, reason and note, spent
  in the refund's own transaction (MANAGER_OVERRIDE_USED audit) from the session that
  asked. Only this hub's own Stripe TEST captures (taken through its checkout, with their
  saved attempt) on its configured account are refundable; anything else is refused.
- **Reservation.** Under the order, location and payment locks, refunds not FAILED or
  CANCELLED may not exceed the payment's captured base; a database trigger enforces the
  same sum. The order must be PAID or PARTIALLY_REFUNDED.
- **Stripe call.** One saved command per refund (`refund:<id>` idempotency key, the original
  checkout intent). Each send is claimed with a 60 s lease inside a 23-hour window from the
  first send (Stripe keeps keys 24 hours); the database refuses a send outside them. The
  adapter first reads the PaymentIntent and decodes it as the original checkout, captured;
  only then `refunds.create` with the refund id in metadata. The reader is not involved.
- **Receipts.** Every reply or read is saved before it changes anything; the state only
  moves forward from a saved receipt (trigger). An outright Stripe refusal (HTTP 400, not an
  idempotency conflict) is definitive: FAILED/REFUSED. Timeouts, 5xx, 409 and 429 prove
  nothing: the refund stays REQUESTED, held, and is sent again under the same key. After the
  window closes the hub stops sending and, ten minutes after both the last lease and the
  moment the window closed (so a hub clock that jumped forward cannot search while a create
  is still landing), reads the payment's whole refund list (`refunds.list` by
  PaymentIntent, never the eventually consistent Search API) for its id: found is booked;
  absent is FAILED/NOT_CREATED (released); a list longer than one page proves nothing. A
  refund that was never sent within 23 hours of being asked for (the hub was off, cards were
  switched off) expires the same way: it is never sent late. A read that repeats the last
  receipt is not stored again.
- **Lost answers at the terminal.** The terminal chooses the refund id. When the hub does
  not answer a refund request (no reply, 5xx), the POS locks the sheet to that refund and
  asks for it by id: found is shown as it stands; a 404 offers the same refund again (same
  id, so the hub makes it at most once: a request repeating a saved refund's id and content
  returns that refund). Editing the amount is not possible until the hub has answered.
- **Money.** A Stripe success writes, in one transaction: journal `CARD_REFUNDED`
  (PROCESSOR_CLEARING −amount, ORDER_CLEARING +amount), the `OrderCardRefunded` event and
  revision (PARTIALLY_REFUNDED or REFUNDED; fulfillment untouched), the refund row and the
  outbox. A deferred trigger checks them together at commit. The revision skips kitchen
  routing, like a capture: routing changed since the order fired can neither block the
  booking nor print tickets. If the booking still cannot be written the receipt stays saved
  and the status says `moneyReturned` with the refund not SUCCEEDED ("refund made, not
  recorded"): never refunded again, retried by recovery, shown to managers.
- **Background.** A recovery loop finishes open refunds on their saved command (pending at
  Stripe: polled with backoff up to 60 s). A refund that succeeded and later fails at Stripe
  is not polled again: that is a reconciliation exception for T12, never an automatic reversal.
- **Order rules.** A refunded order may complete (paid, then money given back by a manager)
  and counts as settled for driver settlement. The daily journal shows a refund on an order
  that still counts as "Refunds given" (owing nothing); on a cancelled order it clears its
  customer credit. Sales tax is not reduced automatically (the bookkeeper's call, Q-21).

Not refunded here yet: card tips (Q-10/Q-39; the sheet says so), cash (Q-40, cash drawer),
payments taken outside the hub's checkout (Stripe Dashboard).

Already-paid driver tips cannot be silently clawed back or deducted from wages.
Any tip-refund accounting conflict requires an explicit exception/disposition; do
not rewrite settled shifts. Counter tip pooling/after-the-fact tip adjustment Q-10
remains open; delivery captured-tip cash payout Q-18 is settled. No default new tip
policy is activated by this document.

## Provider integration readiness

Use the accepted server-driven Terminal design and sandbox simulated reader for
T03. It needs internet and does not support offline card acceptance. Current docs
separate authorization and capture; see [Terminal collection](https://docs.stripe.com/terminal/payments/collect-card-payment?terminal-sdk-platform=server-driven).
The page checked2026-11-08 uses allowed_payment_method_types. T03a1 pins Stripe
Node23.1.0/API2026-10-28.endive; the generated request is type-checked against that
SDK and tested. ADR-0003/project PCI example now use that spelling; upstream Stripe
skill remains unmodified. Actual sandbox contract acceptance is still pending
owner claim/sign-in, since the temporary claimable key cannot create Terminal
resources. No change to the accepted server-driven architecture is implied.

T03a1's internal boundary checks response amounts, currency, sandbox mode,
PaymentIntent/reader/location identities and metadata against the saved hub intent.
Only succeeded with the exact expected captured amount maps to CAPTURED. Reader
success alone never does. Unknown/malformed states and mismatched source facts
require reconciliation; raw error messages, client secrets and customer/card fields
never enter the projected result. Another intent's active reader action remains
explicitly busy. SDK automatic retries are disabled so durable hub operations own
the saved key/retry window; this boundary alone is not that durable operation layer.

T02's Q-37-approved fake models a declined presentation as PENDING with lastFailure;
the same intent remains available for a later deliberate process command. Each
reader action has IDLE/WAITING state; replaying a prior process receipt does not
restart the reader. Fake-only present simulates a reader outcome after process.
AUTHORIZED,
CAPTURED and CANCELLED refer to intent state. Its refund PENDING/SUCCEEDED/FAILED
states are independent; capture history stays unchanged after refund. Captures
use the exact authorized base/tip; adjustments and on-reader tip selection remain
T03/T08 work, not silently approximated by this fake.

Contract tests must cover approval, decline, reader unavailable, cancel/capture
race, manual authorization, partial/full refund, pending/failed refund, changed
payload/key rejection, and committed-but-lost replies recovered without duplicate
effects. Hub integration additionally needs restart/rollback, competing terminals,
current authorization, durable inbox duplicates/out-of-order events and exact
ledger reconciliation. Provider-neutral fake tests cannot satisfy T03's sandbox
acceptance. Actual provider account/configuration and live activation remain gates.
