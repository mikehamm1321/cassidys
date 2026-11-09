---
name: pci-terminal-isolation
description: >-
  Payment rules for Cassidy's POS: card data only ever touches the Stripe
  Terminal reader, plus the server-driven Stripe Terminal flow, tips, refunds
  and money math. Use whenever writing or reviewing checkout, payments,
  tipping, refunds, split checks, card readers, Stripe API calls, or anything
  that handles payment amounts. Read alongside the stripe-best-practices skill.
---

# Payments and PCI isolation for Cassidy's POS

Goal: keep the POS out of PCI scope. Card numbers never enter our software.

## Hard rules

- **Never build a field that accepts a card number, expiry or CVC**: no HTML
  input, no keypad screen, no logging of card data. Cards are tapped, dipped or
  swiped on the **Stripe Terminal reader** only. Phone orders are paid on the
  reader at pickup or delivery, or via a Stripe-hosted payment link. Never key
  card details into our UI.
- **Secret and restricted keys live only on the shop hub** (environment
  variables / OS secret store), never in browser code, the repo, or logs. Use a
  restricted key (`rk_`) with only the Terminal and PaymentIntent permissions
  we need.
- Store only what Stripe returns that we need: PaymentIntent ID, amount,
  status, card brand and last 4, and the reader ID. Nothing else about the card.
- **All money is integer cents.** Use one shared module for subtotal, tax,
  tip, discounts and split math, with unit tests. Splits must add up exactly
  to the total; assign leftover cents to the last share.

## Server-driven Terminal flow (hub → Stripe API → reader)

The reader sits on the shop's payment Wi-Fi/VLAN but talks to **Stripe's
cloud**, not to the hub. The hub tells Stripe to push a payment to the reader,
so **card payments need internet**. The offline policy is in `local-first-pos`
and Q-09. All of this sits behind the `PaymentProvider` interface in
`packages/payments` (ADR-0003); only that package imports the Stripe SDK.


1. Hub creates a PaymentIntent with `amount` (cents), `currency: 'usd'`,
   `allowed_payment_method_types: ['card_present']`, and scoped order/attempt
   metadata. M6-T03a1 verified this parameter with Node23.1.0/API2026-10-28.endive;
   the original payment_method_types example predates that SDK/API pair. Keep the
   official upstream skill unmodified and follow the verified ADR-0003 example.
2. Hub calls `stripe.terminal.readers.processPaymentIntent(readerId, { payment_intent })`.
   The terminal UI shows "Waiting for card…" with a Cancel button that calls
   `stripe.terminal.readers.cancelAction(readerId)`.
3. The result arrives by webhook (`terminal.reader.action_succeeded` /
   `terminal.reader.action_failed`) or by polling the reader. Mark the order
   paid **only** from a confirmed succeeded PaymentIntent, never from the UI.
4. Use a Stripe idempotency key per payment attempt so a retry after a timeout
   can't charge twice.
5. Webhooks need internet to reach the hub. If the hub can't receive them
   directly, poll the PaymentIntent status as the fallback; never assume
   success.

Always check the current Stripe Terminal docs for exact method names and
parameters before writing code; the API version is pinned in
stripe-best-practices.

## Tips, refunds and voids

- Tips: prefer on-reader tipping (Terminal tipping configuration) so the
  customer picks the tip on the reader. Delivery tips added later need
  `capture_method: 'manual'` with an incremental or adjusted capture; decide
  this per order type and document it.
- Refunds go through the Stripe Refunds API against the PaymentIntent and need
  a manager PIN. Log who, when, how much, and why.
- Voiding an unpaid item is a local order event; refunding a paid one is a
  Stripe action. Don't mix them up.

## Testing

- Use a Stripe **sandbox** and a **simulated reader** for all dev and CI runs.
  In tests, `stripe.testHelpers.terminal.readers.presentPaymentMethod` stands
  in for tapping a card.
- Cover: approved, declined, customer cancel, reader offline, network timeout
  mid-payment (no double charge), split check, partial refund.
- A review that finds a card-number input, a key in client code, or card data
  in logs is a blocking issue.
