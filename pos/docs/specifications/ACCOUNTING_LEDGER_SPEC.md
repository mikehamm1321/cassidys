# Accounting ledger — proposed settlement prerequisite

2026-11-08. **Q-36 approved; shared ledger implementation in progress.** Applies owner Q-18 and ADR-0005.
The pure driver-settlement projection in packages/payments shipped0a08ace. T10b1
adds internal journal storage; authorized cash commands and screens follow. No
provider or real-shop operation is enabled by this development work.

## Sequencing and review boundary

M5-T10 needs cash/payment facts, but the blueprint introduces their shared tables
in M6, which itself requires T10. Proposed resolution: implement the minimum common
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

## Journal implemented; cash integration requirements next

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

The remainder below describes integration requirements for T10b2/T10b3:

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
