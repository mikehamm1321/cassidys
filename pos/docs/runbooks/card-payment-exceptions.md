# Runbook: card payment problems (M10-T09)

**Card payments run in the card company's test mode only.** Taking live cards is a human gate
(H-PAY): it needs the owner's approval and the go-live checklist (M10-T10). Everything below is
how the POS behaves, checked in test mode.

The rule behind every screen: **a card is never charged twice, and cash is never taken while a
card payment might still go through.** When in doubt the screen says "do not take cash".

## What the cashier sees, and does

| The card screen says | Do |
|---|---|
| "Card declined. Ask for another card and press Present again, or cancel the card payment to take cash." | Another card and **Present again**, or **Cancel payment** → "Yes, cancel it", then cash. |
| "The card reader is not responding. Check that it is on and online." | Check the reader's power and Wi-Fi; Present again. |
| "Cannot reach the hub. The reader may still be asking for the card, so do not take cash yet. Checking again…" | Wait. Do not take cash. See hub-failure.md if it lasts. |
| "The hub could not confirm this payment automatically. Do not charge the card again and do not take cash; ask a manager." | Get a manager. |
| "Card payment cancelled. Nothing was charged." | Take cash or another card. |
| "Internet offline: cards unavailable" (and the red banner) | Take cash; internet-outage.md. |

- Closing the card screen does not stop the payment; opening the order again shows it.
- Cancelling after the card was approved does nothing: the payment stands.
- While a payment is open the order's items cannot change ("A payment holds this order's price").

## What a manager does

Press the **Reader** light: **Card payments** lists what needs a person.

- **Needs a manager:** the hub could not learn the outcome (for example the card company did not
  answer in time). Look the payment up in the card company's dashboard by the time and amount, and
  tell the customer whether they were charged. Do not take cash if it was charged.
- **Reader not released:** the reader is still held by an earlier payment; it frees itself when that
  payment settles.
- **Waiting a long time:** a payment open more than 3 minutes; ask the cashier what happened.

The hub keeps checking unsettled payments in the background with the same request, so it
finishes each one once; it never presents a card again or cancels one by itself.

## Refunds (M6-T09)

Open the order (Orders, F9) and press **Refund card**; after cancelling a card-paid order the
refund screen opens by itself. Pick the card payment, **All** or **Part of it**, and the reason
(Other needs a note). A cashier needs a manager's PIN, which approves that one refund only. The
money goes back to the same card (the customer sees it in a few days); the card reader is not
needed. Card tips are not refunded here yet; cash refunds come with the cash drawer (Q-40).

| The refund screen says | Do |
|---|---|
| "Refunded $X to the card." | Done. The ticket says refunded or partly refunded. |
| "Sending the … refund to the card company." / "The card company is processing …" | Nothing: the hub finishes it by itself. **Do not give cash and do not refund again.** |
| "The card company refused this refund. Nothing was refunded." | A manager looks the payment up in the Stripe Dashboard (already refunded there, or disputed). |
| "The refund never reached the card company … you can try again." | Try again. |
| "The hub could not settle this refund by itself …" | Get a manager. |
| "Cannot reach the hub. This refund may have gone through … Checking…" | Wait: the screen finds out by itself. **Do not give cash and do not refund again.** Closing the screen is safe; reopening the order shows the refund if it was made. |
| "The hub has no record of this refund, so nothing was refunded." | **Try again** sends the same refund; it cannot go through twice. |
| "The card company returned $X to the card, but the hub has not recorded it yet." | The customer has the money. Do not refund again; tell a manager. |

The amount being refunded is held: nobody can refund the same money twice, even from two
terminals at once. A refund is recorded in the books only once the card company confirms it.

In **Card payments**, a manager also sees refunds still on their way and those that failed today:

- **Refund sending / processing:** the hub is finishing it with the same request; it cannot go
  through twice. Nothing to do.
- **Refund needs a manager:** the hub could not settle it by itself (it could not reach the card
  company for a day). Find it in the Stripe Dashboard (Payments, the order's payment, Refunds)
  before doing anything; never refund it again from the POS while it shows here.
- **Refund made, not recorded:** the card company returned the money, but the hub could not
  write it into the books. The customer is fine. Never refund it again; tell the owner (the
  hub keeps trying, and its log has the reason).
- **Refund failed:** nothing was refunded; the text says why.

## Known gaps (not built yet)

- Buttons to resolve an exception or release the reader from the POS (M6-T10b).
- Refunds of card tips (Q-10/Q-39) and of cash (Q-40); payments taken outside the POS are refunded
  in the Stripe Dashboard.
- A refund that succeeds and later fails at the card company (rare) is not watched after it
  succeeds: the daily reconciliation (M6-T12) is where it will show.
- Disputes show as a "disputed" label only. Split payments and tips on cards (M6-T07, M6-T08).
