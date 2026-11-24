# ADR-0019: Customer credits are a ledger on the customer's file, spent as a way to pay

- **Status:** Accepted
- **Date:** 2026-11-24 (first written the same morning with credit as a discount; rewritten
  after the owner's answer the same day)
- **Related tasks:** C-0 to C-3 and P-1 to P-3 (the customer-credits wave, `docs/PROGRESS.md`);
  rules in `docs/specifications/CUSTOMER_CREDITS.md`; questions Q-108 to Q-112, all answered

## Context

The owner, 2026-11-24: "for credits on customer files, I want the system to track and apply
them with manager codes, for example a burnt pizza they get a credit on their account. Manager
password approves credit, selects dollar amount, then to apply manager code to apply."

Asked how a credit should count on an order (off before tax like a discount, or a way to pay
with tax on the full price), what the most one credit may be, and three smaller rules, he
answered: **"Full payment, limit $100 or custom with manager code approval, everything else
you decided is fine. Approved."**

Nothing in the system kept money-like value for a customer. Gift cards were removed from scope
(Q-24) and no house account was built. What exists and is built on:

- a manager approval bound to one exact change, spent in the same transaction as that change
  (`manager_overrides`, POST /v1/auth/override);
- recorded payments (ADR-0014, PAYMENTS_SPEC "Recorded payments"): a payment is a row the
  database itself checks against its money command, its two-line journal and its order event,
  whole or a named part of the balance, with an undo that is its own negative row;
- the loyalty points ledger: append-only entries, a balance that is their sum and that the
  database keeps from going below zero, removal only when the customer is erased.

## Decision

1. **A ledger, not a number.** `customer_credit_entries` holds every grant, removal, use and
   return as its own row in whole cents. The balance is the sum. The database refuses a
   balance below zero, a use or return that does not match its payment row, an order
   returning more than it used, an order using two customers' credit, every update, and
   every delete outside a customer's erasure.
2. **A manager's PIN every time.** Granting, removing, and paying with credit each need an
   approval of the permission `CUSTOMER_CREDIT`, held by managers and the owner. The hub asks
   for the PIN whoever is signed in, a manager included: the approval names the manager and
   the exact amount, which a shared signed-in terminal does not.
3. **On an order it is a payment.** A third recorded tender beside Cash and Credit:
   `CUSTOMER_CREDIT`. The order's price and tax are those of the full order; the credit pays
   a named part of the balance or all of it. It is written exactly as a recorded payment is
   (money command, two-line journal, payment row, order event, revision), plus one ledger
   USE row for the same amount, in one transaction, and the database checks the set at
   commit. No change is given, the cash drawer does not open, and it is never a refund's or a
   correction's "from" or "to".
4. **It comes back the way a payment is taken back.** An undo of the payment (the existing
   undo) writes the reversal row and a ledger RETURN row. Cancelling an order takes back its
   payments by credit automatically, right after the cancel, through that same undo: there is
   nothing to hand over a counter, so nothing waits for a person. A refund of cash or card
   returns no credit, and a payment by credit cannot itself be refunded.
5. **The usual limit for one grant is $100.00; a manager's PIN approves more, knowingly.**
   Above the limit the screens say so, the approval is bound to "over the limit", and the
   record keeps it. A typo guard refuses one grant above $1,000.00.
6. **Its own line in the books.** The journal gives redeemed credit its own account
   (`CUSTOMER_CREDIT_REDEEMED`); the daily close shows "Customer credit" beside Cash, Credit
   and Online, outside the shop's takings (no money came in).
7. **Staff only, and only with the hub.** A payment by credit is never queued and never
   noted for later: it needs the balance and the approval.

## Alternatives considered

- **Off the price like a discount** (the first design, built for an hour): tax on what is
  left, no payment code touched. The owner chose the other way.
- **Widening the Cash-or-Credit choice itself** (`RecordedTenderSchema`). That enum is also
  what a refund and a correction name; widening it would offer "customer credit" where money
  is handed back or a wrong button is put right. Paying by credit has its own request and
  its own route; the lists that show an order's payments gain the new kind.
- **A manual discount with a reason.** No balance: nothing would know what a customer is still
  owed, or stop the same credit being given twice.
- **Loyalty points.** A different promise (earned by buying, not owed for a mistake), switched
  off by default, with redemption rules the owner has not set.
- **Leaving the return after a cancel to a person**, as for cash. Cash must be handed back by
  someone; credit has nowhere else to go, and a forgotten step would hold the day's close.

## Consequences

- This is payment code: the gate H-PAY applies. The owner chose it and approved it on
  2026-11-24; the change is read line by line by the lead before it is merged.
- Several places decide "cash, otherwise card" by default (the recorded-payment trigger, the
  undo, refund and correction account mappings, the daily close's buckets, the operations
  report, the receipt). Each is taught the third kind explicitly, with a test that a payment
  by credit is never counted or printed as a card.
- An order paid in full by credit is PAID, not COMPED.
- A payment by credit at the counter lowers what a driver collects, as any payment does.
- "Customer credits (refund or review)" in the accounting export stays what it was (money
  taken beyond what an order owes); redeemed credit is "Customer credit redeemed".
- The audit log keeps amounts and who approved, never the reason text (it outlives a
  customer's erasure); the reason lives on the ledger row and is erased with the customer.
- Once a payment by credit has been recorded, the previous release cannot read that order's
  payment event. Fix forward; do not roll the hub back past this release.
