# Customer credits

The owner, 2026-11-24: "for credits on customer files, I want the system to track and apply
them with manager codes, for example a burnt pizza they get a credit on their account. Manager
password approves credit, selects dollar amount, then to apply manager code to apply."

Decision record: `docs/decisions/ADR-0019-customer-credits.md`. Shapes:
`packages/contracts/src/customer-credit.ts`. Table:
`packages/database/migrations/2026112401_customer_credits.ts`. Open questions: Q-108 to Q-112.

## 1. What it is

A credit is dollars kept on a customer's file, in whole cents. The file shows what is there
now and every change: who gave it, which manager approved, why, and which orders used it.

It is not a gift card (gift cards stay out, Q-24), not loyalty points, and not a way to pay:
on an order it comes off like a discount. "Customer credits (refund or review)" in the
accounting export (`ACCOUNTING_EXPORT.md`) is a different thing: money taken beyond what an
order owes.

## 2. The ledger

Every change is one row of `customer_credit_entries`; nothing is ever edited or deleted (except
when the customer is erased). The balance is the sum of a customer's rows.

| Kind | Cents | Written when | Needs |
|---|---|---|---|
| GRANT | + | a manager gives credit | a manager's PIN, an amount, a reason |
| REMOVE | − | a manager takes credit back off the file | a manager's PIN, an amount, a reason |
| USE | − | an order that has been sent takes credit | (the PIN was given when it was put on the order) |
| RETURN | + | that order gives credit back | nothing: it follows the order |

The database refuses: a balance below zero; an order returning more than it used; an order
using two customers' credit; a second row for the same request; a second change for the same
order revision.

## 3. A manager's PIN, every time

The permission is `CUSTOMER_CREDIT` (managers and the owner). The hub asks for a holder's PIN
on every grant, every removal, and every time credit is put on an order or raised, **whoever
is signed in**: a manager at their own terminal types their PIN too. The approval is the
existing one (POST /v1/auth/override): it is bound to the exact change (who, how much, why),
lasts 90 seconds, works once, and names the manager.

The order at the terminal: the amount and the reason are entered first, then the PIN. The PIN
sheet says what is being approved ("$12.00 credit for Dana R."), so the manager approves an
amount they can see.

Lowering the credit on an order, or taking it off, needs no PIN.

## 4. Giving and removing

- **Give:** POST /v1/customers/:customerId/credits `{ cents, reason, orderId? }`.
  - `cents` from 1 to the hub's limit for one grant: `CUSTOMER_CREDIT_MAX_GRANT_CENTS`, default
    10,000 ($100.00, Q-109); above it: 422 `CUSTOMER_CREDIT_OVER_LIMIT`.
  - `reason`: 1 to 200 characters, the manager's words ("burnt pizza, order 1042").
  - `orderId`, optional: the order that went wrong; it must be an order of this customer.
- **Remove:** POST /v1/customers/:customerId/credits/remove `{ cents, reason }`, never more
  than the balance (409 `CUSTOMER_CREDIT_SHORT` with what is there).
- Both: an Idempotency-Key (a repeat writes nothing and answers the same); the approval is
  spent in the same transaction as the row; an audit row (`CUSTOMER_CREDIT_GRANTED`,
  `CUSTOMER_CREDIT_REMOVED`) with the amount, the customer, who was signed in and who
  approved, and **never the reason text** (the audit log outlives a customer's erasure).
- **Read:** GET /v1/customers/:customerId/credits (anyone who may see customers): the balance,
  the newest 100 entries, the hub's limit for one grant.

## 5. Putting credit on an order

The cart carries `customerCredit: { cents }` ("up to this much"), put on, changed and taken off
by order events (`AdjustmentApplied` / `AdjustmentRemoved`, kind `CUSTOMER_CREDIT`). One credit
an order; putting it on again changes the amount.

The hub, on every create and revise:

1. **Staff only.** An order from the website, the phone agent or any integration can never
   carry credit (403, as for manual discounts); their cart schemas refuse the field too.
2. **A customer from the file.** No customer on the order: 422
   `CUSTOMER_CREDIT_NEEDS_CUSTOMER`. The customer of an order that carries credit cannot be
   changed or taken off: 409 `CUSTOMER_CREDIT_IN_USE` ("take the credit off first").
3. **The PIN.** When a change puts credit on, or raises `cents` above what the saved order
   had: an approval of `CUSTOMER_CREDIT` bound to that change, whoever is signed in.
4. **Enough on the file.** `cents` may not be more than the balance plus what this order
   already uses: 409 `CUSTOMER_CREDIT_SHORT` with `{ balanceCents }`. (For a draft this is a
   courtesy check; the ledger decides when the order is sent.)

### What it does to the price (the pricing engine, the one place)

After automatic deals, combos, coupons and the manual discount; before fees and tax:

- the base is what is still to pay on the food and drink (the same base the manual discount
  uses, after it);
- applied = the smaller of `cents` and the base; spread over the lines as discounts are;
- one adjustment: `{ id: 'customer-credit', kind: 'CUSTOMER_CREDIT', label: 'Customer credit',
  cents: -applied }`. It is part of `discountCents`;
- it never comes off the delivery fee, never off tax, never makes a total negative, and no
  change is owed. With nothing to take it off, there is no adjustment and a warning says so;
- it combines with any coupon or discount (it is the customer's own balance, not a second
  offer);
- tax is worked out on what is left, as for the shop's other discounts (**Q-108**).

### When the credit is really taken

- **A draft takes nothing.** The file's balance does not move while the order is being rung up.
- **A live order** (sent; not a draft, not cancelled): in the same transaction as each saved
  revision, the hub makes the ledger equal to what that revision's quote uses: a USE row for
  more, a RETURN row for less, nothing when unchanged.
- **Not enough when it is sent** (another order spent it meanwhile): the send is refused, 409
  `CUSTOMER_CREDIT_SHORT` with what is left; nothing is saved.
- **Cancelled** (before or after the sale): all of it goes back, in the cancel's transaction.
- A refund of what the customer paid returns no credit (Q-110).
- An order covered in full owes nothing and settles as COMPED, like any order discounted to
  zero.

## 6. Where it shows

- **Customer's file** (the customer sheet): the balance; "Add credit" (amount, reason, then the
  PIN); the history, newest first; "Remove credit" for a manager's correction.
- **Order screen:** no new control on the screen itself. Credit is put on from the existing
  **Discounts** sheet (a tile that says what is on the file), and the ticket shows it with the
  order's other discounts. Where the order's customer is shown, a short note says when there
  is credit on the file, so it is not forgotten.
- **Receipts:** "Customer credit" with the other pricing details, on the customer's receipt
  and the driver's. Kitchen tickets and screens: nothing.
- **Reports:** its own row among the discounts ("Customer credit").
- **Away from the hub:** credit cannot be given, removed or put on an order (it needs the
  balance and the approval); an order that already carries it keeps it.

## 7. Privacy

A customer's export includes their credit entries. Erasing a customer deletes them; the
adjustment stays on the de-identified order, as its other amounts do.

## 8. Not built

Expiry (Q-111), credit as a way to pay (Q-108), use on website or phone-agent orders, moving
credit between customers, credit for anyone not on the file, a report of credits by manager.
