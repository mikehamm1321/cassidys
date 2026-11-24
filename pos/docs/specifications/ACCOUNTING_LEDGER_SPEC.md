# Accounting ledger — implemented foundation and remaining M6 design

2026-11-08. **Q-36 approved; shared ledger and delivery settlement implemented.** Applies owner Q-18 and ADR-0005.
Projection0a08ace and journal66b963e underpin cash commands, settlement, confirmed
card facts, tip payouts and shared screens through3769498. No
provider or real-shop operation is enabled by this development work.

## Sequencing and review boundary

M5-T10 needs cash/payment facts, but the blueprint introduces their shared tables
in M6, which itself requires T10. Q-36 approved and implemented the minimum common
ledger and cash-capture foundation as T10b/T09b prerequisites, then finish T10's
settlement simulation before starting the rest of M6. Reuse these facts in M6;
never create a competing delivery-only paid flag or duplicate ledger. H-SCOPE
review explicitly covers this dependency adjustment. H-PAY covers the prepared
calculation code and future financial merges. Neither review authorizes live money.

## Recorded facts and calculation

Each immutable movement records location, driver, shift, actor, device, recorded
time, a stable ID and a durable command key. The database supplies sequence order;
timestamps are for audit, not replay ordering. A declaration of starting bank is
not issuance. Only a confirmed drawer-to-driver transfer creates BANK_ISSUED.

| Fact | Driver's shop cash | Drawer cash | Driver card-tip liability |
|---|---:|---:|---:|
| Bank issued B | +B | −B | 0 |
| Captured customer cash C, excluding retained tips | +C | 0 | 0 |
| Cash handed to manager H | −H | +H | 0 |
| Captured card tip T attributed to driver | 0 | 0 | +T |
| Card tip paid from drawer P | 0 | −P | −P |
| Cash tips declared by driver | 0 | 0 | 0 |

Expected shop cash = issued bank + cash captures − hand-ins, with referenced
reversals. Card tips owed = captured/attributed card tips − allocated cash payouts.
Cash tips are a separate reporting total. Count variance = actual shop-cash count
minus expected shop cash. Counts do not post receipts or deductions. Negative cash
balance means excess was handed in; display it for manager review, never clamp it
to zero or take it from tips. All arithmetic uses existing checked integer cents.

Cash-tip declaration entries record additional amounts, not replacement totals.
Correct a prior declaration by referencing its reversal and adding the corrected
fact. A future screen must make that distinction explicit and preserve its key
on retries; entering the same cumulative total twice must not silently add it twice.

Drawer deltas above are movements, **not opening/closing drawer balances**. Journal
postings must pair each asset movement with its counterparty: bank/hand-in transfer
between drawer and driver cash; cash capture against order receivable/payment
clearing; card capture against processor clearing and tip liability; tip payout
against driver-tip liability. Operational facts and balanced journal entries share
one transaction. Revenue/tax allocation uses the hub's existing quote; this module
does not price, compute tax, infer wages or calculate vehicle expenses.

## Implemented journal and cash integration requirements

T10b1 implements the common journal portion: cash_drawers, money_accounts,
journal_transactions and journal_postings (migration0809). Journal rows/postings
are immutable; postings can only be inserted in their header's creating database
transaction. Deferred constraints require at least two distinct accounts, zero net
delta and safe-cent account balances. Location-scoped keys and business sources
are unique. A command hash uses explicit actor fields; property ordering cannot
turn a legitimate replay into a new command. Each post and its ID-only outbox
notification commit together. Business date comes from the shop timezone/cutoff.

Money writes require READ COMMITTED, enforced by both internal service and deferred
SQL guard. Callers lock affected orders first, then the location; the location
lock serializes balances and duplicate checks. A repeatable-read snapshot created
before another posting must not write using stale balances. Read-only projections
can use a repeatable-read snapshot. There is no arbitrary-journal HTTP endpoint;
future cash services construct postings after authorization and business checks.

The remainder below describes T10b2/T10b3 invariants. Reversal commands remain
future work; projection support alone does not make an operational refund safe:

- Append-only records and compensating entries; no DELETE/UPDATE of history.
  Unique (location, command key) receipt with canonical request hash and original
  response. Identical replay returns that response; changed content rejects.
- Single transaction locks current location/shift, relevant orders and tip balances
  in a documented global order. Writes money facts, journal, order payment event
  and revision where applicable, receipt, audit and outbox together. Any failure
  rolls back everything. Database constraints back non-negative source amounts,
  allocation limits and same-location references; two managers cannot pay one tip.
- CASH_CAPTURED links one confirmed cash payment to one order/driver shift. Never
  derive it from delivered, a browser flag, an unpaid order or handed-in cash.
  CARD_TIP_EARNED links a confirmed card capture and explicit driver attribution.
  Do not accept an arbitrary UI-entered earned-tip amount. No card data fields.
- Payouts allocate cents to earned-tip records, permitting partial/prior payouts.
  Reject missing, reversed, repeated or overpaid allocations. Capture identity
  remains reserved even after reversal; a replay cannot recapture it as new money.
- Manager-confirmed bank issuance, hand-in, payout, reversal and final discrepancy
  disposition require current permission and reasons where specified. Own drivers
  may declare tips/count and initiate permitted cash collection. Employee/device,
  location and current authority must be checked before cached/durable replay.
- A correction reversal is **not a refund or evidence that cash moved**. A real
  reversal operation must validate the corresponding payment/journal state and
  physical correction/refund intent atomically. No standalone public reversal API
  is authorized by this projection. Reverse a payout before reversing an earned
  tip it consumed. No chained reversals; correct again with a new reviewed fact.
- Final settlement records expected/actual/difference, receipts handed over,
  manager and driver, pending payments and unresolved exceptions. It must not
  erase a shortage, automatically deduct wages/tips, or mark unpaid tips paid.
  T10b2c1 implements cash discrepancy disposition and close guards internally;
  T10b2c2 adds confirmed-card tip attribution and source-capped manager payouts;
  Scoped HTTP and shared POS/driver screens now integrate those commands.

## Prepared code limits

projectDriverSettlement reads a single ordered shift history, validates scope,
references, duplicate IDs/keys/captures, allocations, reversals and exact cents,
and returns a report. It has no I/O and cannot enforce staff permissions, durable
replay, cross-shift uniqueness, actual captured-payment authenticity or concurrent
cash operations. Reconstructing an identical history is deterministic, but this
is not a substitute for transactional command idempotency. Tests exercise the
owner's example, partial allocations, multiple drawers, variance and invalid data.

Card-tip accrual is one fact per payment in this initial projection. Future manual
capture adjustments, tip reassignment across shifts, cash refunds and split tender
need reviewed source/allocation rules before activation. An actual provider, a
cash refund and counter checkout remain unimplemented. Delivery cash collection
and settlement use the common journal, immutable summaries and deferred database
consistency checks; scoped API/UI and live evidence are in M5-T10-verification.md.

## Account map and future close/reconciliation

Positive deltas increase assets; liabilities/clearing are credited with negative
deltas. Every journal sums to zero. These are control accounts, not a complete
sales/tax general ledger.

| Implemented account | Meaning and entry |
|---|---|
| DRAWER_CASH | Actual physical drawer asset; initial count, transfers and payouts |
| DRIVER_CASH | Shop cash held by a driver shift; bank + capture − hand-in |
| OPENING_EQUITY | Counter-entry for one-time physical drawer opening balance |
| ORDER_CLEARING | Counter-entry for captured base order amounts |
| PROCESSOR_CLEARING | Confirmed captured card base plus tip awaiting settlement |
| REGISTER_CASH | Cash taken at the counter and recorded by staff (M6-T06); one account per location until drawers have sessions (Q-40) |
| EXTERNAL_CARD | Cards charged on the shop's own card terminal and recorded by staff (M6-T06, ADR-0014); owed by the shop's processor |
| CUSTOMER_CREDIT_REDEEMED | Credit on a customer's file spent on an order (ADR-0019): debited when a payment by credit is recorded (source CUSTOMER_CREDIT_RECORDED), credited when it is undone (TENDER_REVERSED). Not money received: credit the shop gave and a customer spent. In the journal export as "Customer credit redeemed", for the accountant to book as he sees fit; never the card or cash account, never "Customer credits (refund or review)" |
| TIPS_HELD | Captured delivery tips not yet attributed to successful delivery |
| DRIVER_TIPS_PAYABLE | Earned captured tips still owed to a driver |
| CASH_VARIANCE | Explicit manager-accepted shortage/overage at settlement |

Future revenue/tax/discount allocation must use the saved hub quote and source
references, never a second pricing engine or current menu repricing. Processor
fees and payouts need separate sourced entries; fees do not reduce driver tips.
Pending/unknown provider operations are durable workflow reservations, not money
postings. Confirmed refunds use compensating source-linked journals and allocation
caps; they never delete or relabel captured history. Built for card refunds (M6-T09):
source `CARD_REFUNDED`, one journal per Stripe-confirmed refund (PROCESSOR_CLEARING
−amount, ORDER_CLEARING +amount), capped by trigger at the payment's captured base
(PAYMENTS_SPEC "Refund and void behavior"). Preserve actual provider
effective time and ingestion time for late observations and close exceptions.

Future daily drawer shifts count the existing asset; do not post OPENING_EQUITY
again every morning. Counted cash and expected journal balance remain distinct.
Deposits, drops, paid-outs and count variances require their own explicit commands,
permissions and immutable reasons. Business-day close checks unresolved attempts,
inbox exceptions, cash/tip liabilities and missing counts before locking its
report. Late provider facts must remain recordable through an explicit adjustment
linked to the closed day; never discard actual money to keep a report unchanged.

T12/T13 must prove captures minus confirmed refunds equal net tenders; drawer
opening plus movements equals expected closing; tip liabilities reconcile earned
and paid allocations; processor gross minus refunds/actual fees and other explicit
balance transactions equals payout. Summing taxes/sales uses original quote
allocations, not ORDER_CLEARING alone. Actual GL/export mapping and policy-specific
daily close requirements remain later implementation, not inferred accounting advice.
