# ADR-0003: Stripe Terminal (server-driven) behind a PaymentProvider adapter

- **Status:** Accepted
- **Date:** 2026-11-06
- **Related tasks:** M6-T02, M6-T03, M6-T04, M8-T05

## Context
The owner chose Stripe as the card processor on 2026-11-06 after comparing Stripe, Square, Helcim and independent processors. Stripe has the strongest developer tooling, a free sandbox with simulated readers, and no monthly fee; its 2.7% + 5¢ in-person rate suits small pizza tickets. The owner may still want to switch processors later for better rates at volume. Card data must never enter our software.

## Decision
- Card-present payments use **Stripe Terminal smart readers** (BBPOS WisePOS E or Stripe Reader S700) with the **server-driven** integration: the hub creates a PaymentIntent with `allowed_payment_method_types: ['card_present']` and calls `readers.processPaymentIntent`; the reader talks to Stripe's cloud directly. Parameter spelling verified against Stripe Node23.1.0/API2026-10-28.endive in M6-T03a1 (2026-11-08); this updates the older API example, not the integration architecture.
- Online and pay-by-link payments use Stripe-hosted Checkout or the Payment Element.
- All payment logic sits behind a `PaymentProvider` interface in `packages/payments` (`createCheckout`, `getStatus`, `capture`, `cancel`, `refund`, `reconcile`, later `savePaymentMethod`). `StripeTerminalProvider` is the first implementation; `FakeProvider` is used in tests. Only `packages/payments` may import the Stripe SDK.
- Restricted API keys (`rk_`) live only on the hub.

### Processor portability (owner reaffirmed 2026-11-08)

The owner explicitly requires the ability to change processors for better rates.
Keep pricing, orders, cash, tips and the shared ledger independent of Stripe. The
hub selects a configured adapter; provider SDK types, status strings and reader
protocols stay inside that adapter. Provider references are opaque outside it.

Each durable attempt and financial source must retain its original provider,
account and environment binding. Changing the default affects new attempts only;
capture, cancellation, refunds and reconciliation of earlier payments continue
through their original binding. Never retry an uncertain charge on a new processor.
Keep old bindings available for outstanding work and history; do not rewrite them
on cutover. Test these rules in the durable integration before checkout ships.

An additional adapter must pass the common payment contract and declare unsupported
capabilities explicitly. Switching is an integration/configuration change, not a
rewrite of ordering or accounting. Readers, provider onboarding and saved payment
methods may need replacement or migration; compatibility is not promised. Stripe
remains the only authorized initial card integration. A future provider selection
and shop cutover still need the applicable payment/live-operation approvals.

## Alternatives considered
- **Square Terminal API:** comparable pattern, higher per-swipe fee (15¢), stronger pull toward Square's own ecosystem. Rejected.
- **Helcim or an independent processor with PAX/Dejavoo terminals via middleware:** potentially cheaper at volume, but weaker developer tooling and harder testing. Kept as a possible later adapter; the interface exists for that reason.
- **Stripe Terminal JS/mobile SDK (client-driven, reader on LAN):** lets a terminal talk to a reader without the hub, but puts Stripe code and connection tokens in browser clients and complicates the single-integrator model. Rejected for v1.

## Consequences
- Good: PCI scope stays minimal; one place to change processors; the sandbox and simulated reader make payments testable in CI.
- Bad: card payments need internet (readers reach Stripe's cloud). The offline card policy is ADR-0009 / Q-09.
- Payment code merges require human review (gate H-PAY).
