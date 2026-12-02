# Accounting export: daily sales journal (M9-T10)

This is what the bookkeeper imports to record each day's sales and money. Q-21 (which
accounting system, and the bookkeeper's account names) is not answered yet, so this is the
default: a CSV journal in **QuickBooks Online's journal import layout**, with placeholder
account names. It is not accounting advice; the bookkeeper decides the accounts and how
each line is booked.

**Not verified yet:** the Blueprint asks for a sample import. That needs the shop's
QuickBooks (or the bookkeeper's system). Until then the layout follows QuickBooks
Online's documented journal import columns.

## Getting the file

- In the admin app, go to **Reports**, pick the dates, then under **For your bookkeeper**
  choose **Download sales journal**. Managers and the owner can do this (`REPORTS_VIEW`).
- Or call `GET /v1/reports/journal.csv?from=YYYY-MM-DD&to=YYYY-MM-DD`, covering at most
  366 days. The file is named `sales-journal-<from>-to-<to>.csv`.

## One entry per business day, recording what changed that day

Each business day (4 AM to 4 AM) gets one journal entry, numbered `POS-YYYYMMDD`. Days
with no change have no entry. **An entry records what changed that day, so a day already
imported never changes afterwards.** The hub only ever adds order revisions and ledger
entries; it never edits them.

- **A sale** posts on the day it is sent, at its saved prices. Nothing is repriced.
- **A payment** posts on the day it is taken. A Tuesday payment for Monday's order clears
  Monday's "Unpaid orders" on Tuesday.
- **A cancellation** of an order sent on an earlier day posts the reversal of its sale on
  the day it is cancelled. Any money already taken becomes a customer credit, to refund
  or review.
- **An edit to a sent order** posts the difference on the day of the edit.

**Finished days only.** A business day can be exported 15 minutes after its cutoff (4:15
AM the next morning by default), so a payment or edit begun just before 4 AM has
committed. Asking for a day that has not finished is refused (409
`JOURNAL_DAY_NOT_FINISHED`); choose dates up to yesterday.

Every entry balances: total debits equal total credits. If it would not, the hub refuses
the file (409 `JOURNAL_UNBALANCED`) and names the order whose saved prices do not add up.

**Starting out.** The first day imported should be the shop's first day on this POS (or
the bookkeeper enters opening balances for "Unpaid orders" and "Card tips payable" as of
the day before): later days clear amounts owed and tips from earlier days. The drawer's
first opening count credits "Opening balance equity"; if the books already hold that
cash, the bookkeeper maps it to the account it came from instead. An order for a later
date (a scheduled order) counts as a sale on the day it is sent.

## Accounts (placeholder names)

| Account | Normally | What moves it |
|---|---|---|
| Cash on hand | Debit | Cash payments taken, less card tips paid out of the drawer and cash count shortages |
| Card payments clearing (Stripe) | Debit | Card charges, tips included: what Stripe pays out, before its fees |
| Card payments clearing (Stripe TEST - not real money) | Debit | Sandbox card charges, which are never real money |
| Customer credit redeemed | Debit | Credit the shop gave a customer (on the customer's file, ADR-0019) that the customer spent on an order, less what was put back (a payment undone, an order cancelled). Not money received: the bookkeeper books it as he sees fit (for example as a discount or a promotion expense) |
| Unpaid orders | Debit | What sent orders still owe |
| Discounts given | Debit | Coupons, deals and manual discounts |
| Refunds given | Debit | Card refunds on orders that still count (not cancelled), on the day Stripe confirms them (M6-T09). Sales tax is not reduced (Q-21) |
| Cash over and short | Either | Manager-accepted differences when a driver's cash is counted |
| Sales - *tax category* (Prepared food, Beverage…) | Credit | Line totals before discounts |
| Delivery fee income / Service fee income | Credit | Fees charged |
| Sales tax payable | Credit | Sales tax charged |
| Card tips payable | Credit | Card tips owed to staff, less tips paid out |
| Customer credits (refund or review) | Credit | Money taken beyond what an order owes: paid on an order since cancelled, or paid twice |
| Opening balance equity | Credit | The cash drawer's first opening count |

"Customer credit redeemed" and "Customer credits (refund or review)" are different things:
the first is credit a customer spent (no money came in), the second is money taken beyond what
an order owes.

What an order owes and any money paid beyond it never net against each other: they go to
separate accounts. Moves between the shop's own cash (a bank handed to a driver, a
driver's hand-in) net to nothing and do not appear. The hub's internal control ledger
(`ACCOUNTING_LEDGER_SPEC.md`) is the source for every money line.

Columns: `Journal No.`, `Journal Date` (MM/DD/YYYY), `Account Name`, `Debits`, `Credits`
(in dollars, with the other column blank), and `Description` (the date and what the line
counts, such as "3 orders" or "2 card payments, 1 tip payout"). Account names never
contain a colon, which QuickBooks reads as a sub-account, or a double quote. Tax category
names come from the current menu.

## Not covered yet

- **Refunds** made in the POS (M6-T09) are in the file: card clearing is credited on the day
  Stripe confirms the refund; on an order that still counts the amount is "Refunds given",
  on a cancelled order it clears the customer credit. A refund made outside the POS (in the
  Stripe Dashboard) is not in the file: the customer credit stays until the bookkeeper
  records it. Cash refunds wait for counter cash (Q-40).
- **Stripe fees and payouts:** the hub does not see them yet. The bookkeeper books them
  from Stripe's payout report against the card clearing account.
- **Counter cash** (Q-40) is not built. Only driver cash from deliveries shows as cash.
- **Account mapping:** the names are placeholders (Q-21). In QuickBooks, "Unpaid orders"
  should be an Other Current Asset account, not Accounts Receivable (an Accounts
  Receivable line needs a customer name, which this file does not have). Sales tax may
  need its own liability account if QuickBooks' automated sales tax account cannot take
  journal entries.
- **More than one shop** (M12): the journal number has no location code yet.
- **Sandbox orders:** in the test sandbox, orders paid with TEST cards still post their
  sales. Only the clearing account is marked TEST. A live shop has no TEST payments.

## Tested

- `packages/domain/test/journal.test.ts`:
  - a day of sales against card, cash, tips and unpaid orders, worked out by hand
  - a payment on a later day
  - a cancellation after payment
  - an edit after payment
  - an overpaid order next to an unpaid one
  - tip payouts, count differences and drawer-to-driver moves
  - sandbox money
  - refusal of prices that do not add up
- `apps/api/test/journal-pg.test.ts`: real orders through the API with card captures as the
  verified card path records them.
  - Monday is checked line by line.
  - Monday's file is byte-identical after Tuesday's payment and cancellation, and
    Tuesday's lines are checked exactly.
  - Every day balances, and cashiers are refused.
- `apps/api/test/journal-csv.test.ts`: the layout and the account-name cleaning.
- Ten planted bugs were all caught:
  - netting overpaid with unpaid
  - ignoring the start-of-day state
  - skipping the price check
  - dropping discounts
  - reading the wrong end of the day
  - counting today's payment twice
  - a flipped payment sign
  - sandbox money booked as real
  - ISO dates
  - colons left in account names
- Two independent reviews (money weight). The first found two blockers (past days changing
  after a later payment or cancellation; continuous numbering hiding every order), fixed by
  this design and by commit 4f4f77e. The second found no blocker; its should-fixes (finished
  days only, indexes for the per-day reads, names of tax categories no longer on the menu)
  are in. Twelve planted bugs caught in all, including no grace after the cutoff and open
  days allowed.
