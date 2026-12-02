# ADR-0014: In-person cards stay on the shop's own Echelon terminals; the POS records Cash or Credit

- **Status:** Accepted (owner, 2026-11-10). Supersedes ADR-0003 for card-present payments at the shop.
- **Date:** 2026-11-10
- **Related tasks:** M6-T06, M6-T11, M6-T12, M8-T05; owner questions Q-56, Q-40, Q-53

## Context
ADR-0003 chose Stripe Terminal readers driven by the hub. On 2026-11-10 the owner decided to
keep his current processor, Echelon Payments, and the way the shop works today:

- The shop has standalone Echelon card terminals that are not connected to the POS. They stay.
- At the counter, the customer's card is charged on the Echelon terminal. On SP-1 the screen
  offers two buttons, **Cash** and **Credit**. Cashiers press Cash for both and put the card
  slip in the register.
- Phone orders for delivery paid by card are keyed into the Echelon terminal.
- For delivery orders staff choose Cash or Credit, and the driver's settlement printout shows
  the total cash the driver owes and the total paid by credit card.
- The shop takes no online orders today (cassidyspizza.com has no ordering). The owner wants
  online ordering built before go-live, and that is the only place the system itself takes a
  card payment. Echelon's documentation for online payments is on its way by email.

## Decision
- **The POS never charges a card in the shop.** It records how an order was paid: **Cash** or
  **Credit** (a card charged on the shop's terminal). Both are plain records in the shared
  money ledger made by a signed-in employee; no card data, no processor call, no reader.
- **Credit is its own tender, not cash.** Both buttons exist as on SP-1. A cashier who presses
  Cash for a card sale (today's habit) still gets a balanced drawer when the card slips are
  counted with the cash, so the close accepts card slips as part of the count. Pressing Credit
  keeps the two totals apart and is what the quick cards teach.
- **Delivery orders carry Cash or Credit**, and driver settlement totals both: cash the driver
  owes, and credit card orders the driver does not owe.
- **Refunds of a Credit payment are made on the Echelon terminal**; the POS records the refund
  (manager approval, reason) and never moves the money.
- **Online orders are paid through Echelon** on an Echelon-hosted payment page or fields, behind
  the existing `PaymentProvider` boundary (M8-T05). No card data enters our systems. Details
  wait for Echelon's documentation (Q-57).
- **The Stripe Terminal integration stays in the code, switched off** (`CARD_PAYMENTS=off`, the
  default). It is tested, costs nothing while off, and remains the route to hub-driven readers
  if the owner ever wants them. No further Stripe work is planned: M6-T08 on-reader tips and
  M6-T10e Clear reader are closed as not needed; Q-54 is finished as far as it goes.

## Alternatives considered
- **Integrate the Echelon terminals with the POS (semi-integrated):** removes double keying, but
  needs a terminal model and API that Echelon has not named, weeks of payment work and its own
  review. The owner prefers today's setup. Possible later behind the same adapter.
- **Stripe readers as built (ADR-0003):** rejected by the owner; he keeps his processor.
- **One "Paid" button with no tender:** loses the cash versus credit totals the driver
  settlement and the daily close need.

## Consequences
- Good: the path to go-live no longer includes live card keys, reader hardware, or the H-PAY
  live-switch; PCI scope for the POS is nil in the shop (the terminals are Echelon's).
- Good: staff keep the flow they know.
- Bad: the POS cannot know that a card was really charged or for how much. A Credit record is
  the employee's statement. The daily close shows the Credit total so the owner can compare it
  with the Echelon batch report; a mismatch is found then, not at the sale.
- Bad: double keying of amounts on the terminal stays, with its mistakes.
- Online ordering (M8) and the cloud it needs (ADR-0008, Q-19, H-SPEND) are back on the path to
  go-live.
