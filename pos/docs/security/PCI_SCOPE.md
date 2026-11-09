# PCI scope note and security controls checklist (M6-T15)

Drafted 2026-11-09 overnight from the code as shipped through M6-T05e (7892e35). This
is an engineering note for the owner and the H-PAY review, not legal or compliance
advice. Stripe decides the shop's self-assessment type (SAQ) in the Stripe Dashboard;
the owner completes it each year.

## Scope in one paragraph

Card data never enters Cassidy's POS. Customers tap, insert or swipe only on the
Stripe Terminal reader, which talks to Stripe over the internet. The hub tells Stripe
what to charge and reads back the result. Terminals (POS, KDS, admin, driver) never
talk to Stripe and never hold a key. The hub stores only Stripe's reference for each
payment and the amounts. So the POS software should stay outside the card-data
environment. What remains in scope for the shop: the readers themselves, the payment
network they sit on, the Stripe account and its keys, and staff procedures.

## Controls checklist

| # | Control | Evidence in the code | Status |
|---|---|---|---|
| 1 | No field anywhere accepts a card number, expiry or security code | Search of all apps and packages finds no such input; card sheet shows only the hub's amount and status (`apps/pos/src/order/CardPaymentSheet.tsx`) | In place |
| 2 | Only the reader handles cards; phone orders pay on the reader at pickup or door | Hub drives the reader server-side (`packages/payments/src/stripe-transport.ts`); no manual-entry flow exists | In place |
| 3 | Stripe keys live only on the hub, never in terminal code, the repository or logs | Keys come from hub environment (`apps/api/src/config.ts`); no Stripe import in any terminal app; boundary lint and 19 boundary probes block it; pre-commit secret scan (`scripts/hooks/pre-commit.mjs`) | In place |
| 4 | Restricted keys only, test keys only until go-live | Config refuses anything but `rk_test_`/`rkcs_test_` keys; the Stripe client refuses secret and live keys | In place (sandbox) |
| 5 | Key permissions are the minimum needed | Owner selected PaymentIntents write, Refunds write, Terminal Readers write, Terminal Locations read (`docs/runbooks/stripe-sandbox-setup.md`); refunds are not built yet | Review at go-live |
| 6 | Store only what is needed from Stripe | Payments keep the PaymentIntent id, account and amounts (`payments.provider_ref`); no card brand, last 4 or other card detail is stored | In place |
| 7 | Logs never carry secrets or card fields | Hub logger redacts authorization, device tokens, cookies, PINs, tokens, secrets, API keys and any `card`, `pan`, `cvv`, `cvc` field (`apps/api/src/logging.ts`); Stripe errors are mapped to short codes before logging or answering | In place |
| 8 | A payment is marked paid only from Stripe's confirmed result, never from a screen | Captures are booked once through the verified inbox and ledger; the POS shows "Paid." only when the hub reports the capture booked | In place |
| 9 | No double charge after timeouts, crashes or retries | Every operation is saved with its idempotency key before it is sent; retries reuse the original key; uncertain results stay pending for reconciliation (`packages/database/src/accounting/payment-operations.ts`) | In place |
| 10 | Who may take a card payment is limited | `CARD_COLLECT` permission (cashier, manager, owner by default; Q-39) on every card route | In place |
| 11 | Payment code changes are reviewed before merge | Independent review on every payment slice, recorded in PROGRESS; owner review gate H-PAY | In place (process) |
| 12 | Readers on a separate payment network | Not software; recommended payment SSID/VLAN with internet access only (BLUEPRINT §12.2) | Owner, at install |
| 13 | Hub not reachable from the internet | Hub listens on the shop network only; outbound-only sync (BLUEPRINT §14.5) | Verify at install (M10) |
| 14 | Reader tamper checks and staff training | Not software: inspect readers for tampering, keep them in sight, never key a card number anywhere | Owner procedure |

## Before live card payments (H-PAY go-live)

1. Create live restricted keys with the permissions in item 5 only, one per location;
   store them on the hub only.
2. Complete Stripe's self-assessment in the Dashboard with the accountant.
3. Put the readers on the payment network and confirm the hub is not exposed.
4. Defence in depth (recommended, small): also redact the config key name
   (`STRIPE_RESTRICTED_KEY`) in the hub logger, in case a future change logs config.
5. Re-run this checklist against the code at go-live and record the commit.
