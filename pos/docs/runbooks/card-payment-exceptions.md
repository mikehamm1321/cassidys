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

## Known gaps (not built yet)

- Buttons to resolve an exception or release the reader from the POS (M6-T10b).
- **Refunds and voids** (M6-T09): do them at the card company's dashboard for now, and note them
  for the books (reports do not subtract them yet).
- Disputes show as a "disputed" label only. Split payments and tips on cards (M6-T07, M6-T08).
