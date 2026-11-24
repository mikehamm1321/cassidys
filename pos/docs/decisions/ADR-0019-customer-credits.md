# ADR-0019: Customer credits are a ledger on the customer's file, spent as an order adjustment

- **Status:** Accepted
- **Date:** 2026-11-24
- **Related tasks:** C-0 to C-4 (the customer-credits wave, `docs/PROGRESS.md`); rules in
  `docs/specifications/CUSTOMER_CREDITS.md`; questions Q-108 to Q-112

## Context

The owner, 2026-11-24: "for credits on customer files, I want the system to track and apply
them with manager codes, for example a burnt pizza they get a credit on their account. Manager
password approves credit, selects dollar amount, then to apply manager code to apply."

Nothing in the system kept money-like value for a customer. Gift cards were removed from scope
(Q-24) and no house account was built. What exists and can be built on:

- a manager approval bound to one exact change, spent in the same transaction as that change
  (`manager_overrides`, POST /v1/auth/override);
- discounts as order adjustments, priced by the one pricing engine before tax;
- the loyalty points ledger: append-only entries, a balance that is their sum and that the
  database keeps from going below zero, removal only when the customer is erased.

## Decision

1. **A ledger, not a number.** `customer_credit_entries` holds every grant, removal, use and
   return as its own row in whole cents. The balance is the sum. The database refuses a
   balance below zero, an order returning more than it used, an order using two customers'
   credit, every update, and every delete outside a customer's erasure.
2. **A manager's PIN every time.** Granting, removing, and putting credit on an order (or
   raising it) each need an approval of the new permission `CUSTOMER_CREDIT`, held by managers
   and the owner. The hub asks for the PIN whoever is signed in, a manager included: the
   approval names the manager and the exact amount, which a shared signed-in terminal does not.
3. **On an order it is an adjustment, not a payment.** The cart carries
   `customerCredit: { cents }`; the pricing engine takes it off last of the discounts, never
   more than the food and drink still to pay for, and tax is worked out on what is left, as
   for the shop's other discounts (Q-108). It is never a tender: nothing goes through the
   payment tables, no change is owed, the cash drawer is not involved.
4. **Credit is taken when the order is sent, not while it is a draft.** A draft only asks.
   When an order is live, each saved revision keeps the ledger equal to what the order's quote
   uses (one USE or RETURN row for a revision that changes it); cancelling returns all of it.
   A draft left open therefore never locks a customer's credit, and two terminals cannot both
   spend it: the second send is refused, saying what is left.
5. **Staff only.** Website and phone-agent carts cannot carry credit (their schemas refuse it,
   and the hub refuses it from an integration, as it does manual discounts).

## Alternatives considered

- **A new kind of tender ("store credit" as a way to pay).** It would touch about twenty source
  files and eight migrations of payment checks, refunds, settlements and the daily close, all
  behind the payments gate (H-PAY), to gain one thing: tax on the full price. Kept as the
  alternative of Q-108. If the owner or his accountant wants it, the ledger stays as it is and
  only how an order spends it changes.
- **A manual discount with a reason.** No balance: nothing would know what a customer is still
  owed, or stop the same credit being given twice.
- **Loyalty points.** A different promise (earned by buying, not owed for a mistake), switched
  off by default, with redemption rules the owner has not set.
- **Reserving credit on a draft.** A forgotten draft would hold a customer's credit until
  someone found it.

## Consequences

- Good: no payment code changes; every credit names who approved it; the database itself
  holds the money rules; a credit shows on receipts and reports as its own kind of discount.
- An order covered in full by credit owes nothing and settles as COMPED, as any order
  discounted to zero does today (R-02).
- A refund of what was paid does not return credit; cancelling the order does (Q-110).
- "Customer credits (refund or review)" in the accounting export is a different thing (money
  taken beyond what an order owes); `docs/specifications/CUSTOMER_CREDITS.md` says so.
- The audit log keeps amounts and who approved, never the reason text (it outlives a
  customer's erasure); the reason lives on the ledger row and is erased with the customer.
- Follow-ups for the owner: Q-108 (before or after tax), Q-109 (the limit for one grant),
  Q-110 (refunds and cancels), Q-111 (expiry), Q-112 (a PIN even for a signed-in manager).
