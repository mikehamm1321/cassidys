# Customer credits

The owner, 2026-11-24: "for credits on customer files, I want the system to track and apply
them with manager codes, for example a burnt pizza they get a credit on their account. Manager
password approves credit, selects dollar amount, then to apply manager code to apply."

And, to the five decisions put to him (Q-108 to Q-112): **"Full payment, limit $100 or custom
with manager code approval, everything else you decided is fine. Approved."**

Decision record: `docs/decisions/ADR-0019-customer-credits.md`. Shapes:
`packages/contracts/src/customer-credit.ts`. Ledger table:
`packages/database/migrations/2026112401_customer_credits.ts`. Payments in general:
`PAYMENTS_SPEC.md`, "Recorded payments: Cash and Credit".

## 1. What it is

A credit is dollars kept on a customer's file, in whole cents. The file shows what is there
now and every change: who gave it, which manager approved, why, and which orders it paid for.

On an order a credit is a **way to pay**, beside Cash and Credit: the price and the tax are
those of the full order, and the credit pays part or all of the total. A $12.00 credit on a
$21.89 pizza: tax on $21.89, total $24.02, $12.00 paid by credit, $12.02 still to pay.

It is not a gift card (gift cards stay out, Q-24), not loyalty points, and not a discount.
"Customer credits (refund or review)" in the accounting export (`ACCOUNTING_EXPORT.md`) is a
different thing: money taken beyond what an order owes.

## 2. The ledger

Every change is one row of `customer_credit_entries`; nothing is ever edited or deleted (except
when the customer is erased). The balance is the sum of a customer's rows.

| Kind | Cents | Written when | Needs |
|---|---|---|---|
| GRANT | + | a manager gives credit | a manager's PIN, an amount, a reason |
| REMOVE | − | a manager takes credit back off the file | a manager's PIN, an amount, a reason |
| USE | − | a payment by credit is recorded on an order | a manager's PIN, on the payment |
| RETURN | + | that payment is taken back (undone, or the order was cancelled) | what the undo needs |

The database refuses: a balance below zero (it takes the customer's row lock first, so two
terminals cannot both spend the same credit); a USE or RETURN row that does not match its
payment row (a payment by customer credit, the same order, the same amount with the sign
turned); an order returning more than it used; an order using two customers' credit; a second
row for one request, one approval or one payment row.

An order uses one customer's credit only, for good (even after that payment is undone, its
USE and RETURN rows stay on the order), which is why the hub refuses credit from a second
customer on it (409 `CUSTOMER_CREDIT_IN_USE`). For the same reason, while a payment by credit
stands on an order (not undone), the order keeps its customer: a change that would name
another customer, or none, is refused with that same code and "This order was paid with this
customer's credit. Undo that payment before changing the customer." Choosing the same
customer again (another phone or address of the file) is not a change. Once the payment is
undone the customer may change, and the new customer's credit is then refused on that order.

## 3. A manager's PIN, every time

The permission is `CUSTOMER_CREDIT` (managers and the owner). The hub asks for a holder's PIN
on every grant, every removal and every payment by credit, **whoever is signed in**: a manager
at their own terminal types their PIN too. The approval is the existing one
(POST /v1/auth/override): it is bound to the exact change, lasts 90 seconds, works once, and
names the manager.

At the terminal the amount (and for a grant the reason) is entered first, then the PIN. The
PIN sheet says what is being approved ("$12.00 credit for Dana R."), so the manager approves
an amount they can see. Without an approval the hub answers 403 `PERMISSION_DENIED` with
details `{ permission: 'CUSTOMER_CREDIT', overridable: true, challenge, ... }`; the challenge
is `sha256(canonicalJson({ permission: 'CUSTOMER_CREDIT', change }))` with `change`:

| Action | `change` |
|---|---|
| give | `{ action: 'GRANT', customerId, cents, reason, orderId: orderId ?? null, overLimit }` |
| remove | `{ action: 'REMOVE', customerId, cents, reason, orderId: null, overLimit: false }` |
| pay | `{ action: 'PAY', orderId, expectedRevision, amountCents, dueCents }` |

## 4. Giving and removing

- **Give:** POST /v1/customers/:customerId/credits `{ cents, reason, orderId? }`.
  - The usual limit for one grant is `CUSTOMER_CREDIT_MAX_GRANT_CENTS`, default 10,000
    ($100.00). **Above it the grant is not refused** (the owner: "limit $100 or custom with
    manager code approval"): the 403 that asks for the PIN carries `overLimit: true` and
    `maxGrantCents`, the screens say "above the usual $100.00 limit", the approval is bound to
    `overLimit`, and the audit row keeps it. One grant above $1,000.00
    (`CUSTOMER_CREDIT_HARD_MAX_CENTS`) is refused as a typing mistake.
  - `reason`: 1 to 200 characters, the manager's words ("burnt pizza, order 1042").
  - `orderId`, optional: the order that went wrong; it must be an order of this customer.
- **Remove:** POST /v1/customers/:customerId/credits/remove `{ cents, reason }`, never more
  than the balance (409 `CUSTOMER_CREDIT_SHORT` with what is there).
- Both: an Idempotency-Key (a repeat writes nothing and answers the same); the approval is
  spent in the same transaction as the row; an audit row (`CUSTOMER_CREDIT_GRANTED`,
  `CUSTOMER_CREDIT_REMOVED`) with the amount, the customer, who was signed in and who
  approved, and **never the reason text** (the audit log outlives a customer's erasure).
- **Read:** GET /v1/customers/:customerId/credits (anyone who may see customers): the balance,
  the newest 100 entries, the usual limit for one grant.

## 5. Paying with credit

### The request

`POST /v1/tenders/customer-credit` (permission `PAYMENT_RECORD`, idempotent exactly as
`POST /v1/tenders`, plus the PIN of section 3):
`{ orderId, expectedRevision, amountCents, dueCents, overrideId? }`.

- `dueCents` is always sent: the balance the terminal showed. `amountCents` is from 1 cent up
  to it: a part of the balance, or all of it.
- The hub records it only when the order is at that revision, `dueCents` is exactly its own
  balance (the total less every payment row), the order has a customer from the file
  (else 422 `CUSTOMER_CREDIT_NEEDS_CUSTOMER`), and that customer's file holds at least
  `amountCents` (else 409 `CUSTOMER_CREDIT_SHORT` with `{ balanceCents }`).
- The refusals of a recorded payment apply unchanged: `TENDER_CONFLICT`,
  `TENDER_AMOUNT_MISMATCH`, `TENDER_ORDER_UNAVAILABLE` (draft, cancelled, completed, already
  paid), `TENDER_CARD_PAYMENT_OPEN`, `TENDER_KEY_REUSED`. `TENDER_DRIVER_COLLECTS` does not
  (that rule is about cash): a delivery may be paid by credit at the counter at any time
  after it is sent, like Credit.
- Answer: `{ paymentId, orderId, orderRevision, amountCents, remainingCents, balanceCents }`
  (`balanceCents`: what is left on the customer's file).
- The checks come in this order: the request's shape; the order and what is due; the
  customer and the balance; **then** the PIN. No manager is asked to approve what would be
  refused.

### What one payment by credit writes (one transaction)

1. the approval, spent (same session, same challenge, not expired, not used);
2. the money command `RECORD_TENDER` (its request names `tender: 'CUSTOMER_CREDIT'`);
3. a two-line journal: `CUSTOMER_CREDIT_REDEEMED` plus, `ORDER_CLEARING` minus; source
   `CUSTOMER_CREDIT_RECORDED`;
4. the payment row: `tender_type = 'CUSTOMER_CREDIT'`, no shift, no tendered or change
   amounts, no tip, no provider;
5. the ledger row: USE, minus the amount, `payment_id` = that payment row;
6. the order event `OrderCustomerCreditRecorded` (shaped as `OrderExternalCardRecorded`) and
   the new revision, PAID when the payments reach the total, else PARTIALLY_PAID;
7. the outbox event the other tenders write, and an audit row `CUSTOMER_CREDIT_USED` (the
   amount, the order, the customer, who was signed in, who approved).

The cash drawer does not open. The kitchen is not told. The database checks the set at commit
(the recorded-payment trigger, extended: the command, the journal with this account and
source, the event, the whole-or-part rule, **and** the ledger row for this payment and this
order's customer). A payment row of this kind without its ledger row cannot be committed, and
the ledger's own trigger refuses a row without its payment.

### Taking it back

- **Undo** (`POST /v1/tenders/undo`, its rules unchanged: PAYMENT_RECORD and REFUND, or a
  manager's PIN; not on a completed order): the reversal row of the same kind with the amount
  negative, the `TENDER_REVERSED` journal on `CUSTOMER_CREDIT_REDEEMED`, the event, the audit
  row, **and a ledger RETURN row** for the reversal row. The customer has the credit again;
  the order owes that amount again.
- **Cancel** (before the sale, after the sale, or a delivery cancelled from its failed run on
  the dispatch board, `RESOLVE_CANCEL`): right after the cancel is committed the hub takes
  back every payment by credit still standing on that order, through the same undo (reason
  `MONEY_RETURNED`), as the person who cancelled, with no further PIN: nothing is handed over
  a counter. Should that step fail, the cancel stands, the order's Payment sheet shows the
  payment to undo by hand, and the day's close waits for it as it does for cash held on a
  cancelled order. The same cancel sent again (a retry after a lost answer) returns only
  what is still standing, so a credit goes back once. A cancel after the sale is not refused
  because the order was paid by credit. The only cancels with nothing to return are the
  website's and the phone assistant's take-backs of their own drafts: a draft cannot be paid.
- **Refund:** a refund of a Cash or Credit payment works as before on an order that also has
  a payment by credit, and returns no credit. A payment by credit cannot itself be refunded
  (the hub says to undo it or cancel the order).
- **Correction** (Cash to Credit or back): never for a payment by credit.

## 6. The day's books

- **Daily close:** one more line, "Customer credit" (payments by credit less the ones taken
  back, that day), beside Cash, Credit and Online. It is not part of the shop's takings
  (`shopNetCents`): no money came in. The database's check of a saved close learns the new
  key.
- **Operations report and its CSV:** its own tender row, "Customer credit".
- **Journal export:** `CUSTOMER_CREDIT_REDEEMED` maps to its own account, "Customer credit
  redeemed"; the export still balances and still refuses an account it does not know.
- **Settlements** (the card batch against the Credit line): unchanged; a payment by credit is
  never counted as a card.
- **Driver cash:** a payment by credit lowers what the driver collects, as any payment does;
  it is not in `creditCents` (that is cards).

## 7. Where it shows

- **Customer's file** (the customer sheet): the balance; "Add credit" (amount, reason, then the
  PIN); "Remove credit"; the history, newest first.
- **Order screen:** no new control on the screen itself. Where the order's customer is shown,
  one line says when there is credit on the file.
- **Paying:** in the pay sheet and in Finish & pay, "Customer credit" is offered beside Cash
  and Credit when the order's customer has credit: the amount (the smaller of the balance and
  what is due, or less), then the PIN. What is left is paid by Cash or Credit as a split is.
- **The order's Payment sheet:** the payment is listed as "Customer credit" and can be undone
  there.
- **Receipts:** "Customer credit" with its amount among the payments, on the customer's
  receipt and the driver's; the driver's receipt collects only what is still due.
- **Away from the hub:** credit cannot be given, removed or used to pay; nothing is queued or
  noted for later.

## 8. Privacy

A customer's export includes their credit entries. Erasing a customer deletes them; the
payment rows stay with the de-identified order, as its other payments do.

One thing follows from that. Once a customer is erased, nothing says whose credit paid one of
their orders, so a payment by credit still standing on such an order can no longer be undone
or put back: the undo answers that it cannot be undone, and a later cancel leaves it standing.
On an order that is still open the payment simply stays and the rest is paid as usual. On a
cancelled order it waits in the day's close, like money held on any cancelled order, until a
manager marks it kept there (nothing is handed back: the credit had no other place to go, and
the customer asked to be forgotten). Before erasing a customer with credit still on an open
order, a manager should undo that payment or finish the order first.

## 9. Not built

Expiry (Q-111: never), use on website or phone-agent orders, moving credit between customers,
credit for anyone not on the file, a report of credits by manager, a refund back to credit.
