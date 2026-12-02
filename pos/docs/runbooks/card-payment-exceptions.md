# Runbook: card payment problems (M10-T09)

> **Not in use:** card payments through the POS are switched off (ADR-0014). Kept for the
> record.

**Not used at the shop (ADR-0014, 2026-11-10).** The shop charges cards on its own Echelon
card terminals and the POS only records Cash or Credit (quick-cards.md). This runbook describes
the POS's own card-reader integration, which is built and switched off. It applies only if the
owner ever turns it on.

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
| "The card reader is busy with another payment. This one starts when the reader is free…" | Wait for the other payment, or **Cancel payment** and take cash. |
| "Internet offline: cards unavailable" (and the red banner) | Take cash; internet-outage.md. |

- Closing the card screen does not stop the payment; opening the order again shows it.
- Cancelling after the card was approved does nothing: the payment stands.
- While a payment is open the order's items cannot change ("A payment holds this order's price").
- **Cancel payment works at once when the card was never asked for**: the internet dropped as
  the payment started, or another payment was using the reader. Nothing was charged.
- **Cancel payment does not wait for the reader.** If the reader is off or does not answer, the
  payment is still cancelled with the card company and the screen says so: take cash. The
  reader may keep showing the old amount for a while; a card tapped on it then is refused,
  not charged. New card payments say "busy" until the reader is back (the hub clears it by
  itself within a minute of it answering). A manager sees it as **Reader not released**.
- **"Cancelling the card payment…" for up to a minute** happens in one case: the amount was
  sent to the reader and the reader never answered. The hub waits until that request cannot
  arrive any more, then cancels. Do not take cash until the screen says cancelled.

## What a manager does

Press the **Reader** light: **Card payments** lists what needs a person. Each payment has
buttons (M6-T10b). They make the hub look for itself; nothing is marked paid by hand.

- **Needs a manager** is only ever an open payment. A finished payment (paid or cancelled)
  never needs anything but, sometimes, its reader released.
- **Check with Stripe:** the hub asks the card company about that payment now and records the
  answer. The line at the top says what it found: "went through. It is recorded on the order
  now", "was cancelled. Nothing was charged", "no card has paid this yet", or "Stripe did not
  answer. Nothing was changed". Use it first on anything marked **Needs a manager**.
- **Cancel payment:** asks first ("Yes, cancel it"). The hub asks the card company to cancel.
  If the card had already been approved, the payment stands and is recorded: do not cancel
  the order's food because of it.
- **Release reader** (on **Reader not released** only): asks first. Use it when new card
  payments wait on the reader although it shows no payment. First try the simple thing: make
  sure the reader is on and online; the hub then usually releases it by itself within a
  minute. The hub checks the reader before releasing and may refuse:
  - "This payment is still open": check it with Stripe or cancel it first.
  - "The reader is busy or not answering": it still shows a payment, or is off. Turn it on.
    If it keeps showing the amount of a payment that is already cancelled, press cancel on
    the reader or restart it (the hub cannot always clear it itself), then try again.
  - "A cancel sent to the reader may still arrive … press Release reader again after
    3:42 PM": the hub has stopped sending that cancel. Press **Release reader** again after
    the time shown (about eleven minutes). Until then, take cash or use the other reader.
- **Waiting a long time:** a payment open more than 3 minutes; ask the cashier what happened,
  then finish it on the order or cancel it here.

If "Check with Stripe" says the payment went through **but the hub could not record it on the
order**: the customer was charged. Do not charge again. Refund it in the Stripe Dashboard if
the order is not to be paid this way, and tell the owner.

The hub keeps checking unsettled payments in the background with the same request, so it
finishes each one once; it never presents a card again or cancels one by itself. Each
**Check with Stripe**, each stopped reader cancel and each **Release reader** is written to
the audit log with who pressed it.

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
  through twice. Nothing to do; **Check now** makes the hub take its next step at once.
- **Refund needs a manager:** the hub could not settle it by itself (it could not reach the card
  company for a day). Find it in the Stripe Dashboard (Payments, the order's payment, Refunds)
  before doing anything; never refund it again from the POS while it shows here.
- **Refund made, not recorded:** the card company returned the money, but the hub could not
  write it into the books. The customer is fine. Never refund it again; tell the owner (the
  hub keeps trying, and its log has the reason).
- **Refund failed:** nothing was refunded; the text says why.

## Known gaps (not built yet)

- A card payment the card company took but the hub cannot record has no button yet beyond
  releasing its reader: Stripe Dashboard and the owner (no known way to get there).
- Refunds of card tips (Q-10/Q-39) and of cash (Q-40); payments taken outside the POS are refunded
  in the Stripe Dashboard.
- A refund that succeeds and later fails at the card company (rare) is not watched after it
  succeeds: the daily reconciliation (M6-T12) is where it will show.
- Disputes show as a "disputed" label only. Split payments and tips on cards (M6-T07, M6-T08).
