# PCI scope note and security controls (M6-T15)

Rewritten 2026-11-10 from the code as it is after ADR-0014 (Echelon stays) and ADR-0015
(online ordering); checked again the same night after website delivery, orders for later and
the new shop screens. This is evidence for the owner, the accountant and Echelon. It is not legal
advice and it does not claim that the shop is PCI compliant. Echelon, as the shop's processor,
decides which self-assessment the shop fills in; the owner completes it.

## Why no card data touches the POS

At the counter and on the phone, cards are charged on the shop's own Echelon terminals. Those
terminals stand alone: they are not wired to the POS, and the POS does not talk to them.
After the terminal has charged the card, the cashier presses **Credit** on the POS. The POS
then stores only that the order was paid by credit card, the amount, who pressed it and
when. For cash it stores the amount and the cash handed over. No card number, expiry date,
security code, card brand or last four digits is asked for, sent or stored.

The online ordering website takes no card payment today. A customer chooses pay at pickup,
or, for a delivery, pay the driver; the shop records Cash or Credit as for any order. A
delivery ordered online carries the address the customer typed. That is personal data, not
card data: it is kept apart from the order (row 15), erased with the customer, and swept
after the retention period.

So the POS software, the hub, the back office and the ordering website should stay outside
the card-data environment. What stays in scope for the shop: the Echelon terminals, the
network they sit on, the Echelon account, and how staff handle cards.

## Controls and where the code proves them

| # | Control | Evidence | Status |
|---|---|---|---|
| 1 | A recorded payment is a tender type and an amount, nothing about the card | `RecordTenderRequestSchema` is strict (unknown fields refused): order, amount, tender `CASH` or `CREDIT`, cash handed over (`packages/contracts/src/tender.ts:14`, `:23-31`) | In place |
| 2 | The pay screen has no card fields | Cash buttons and one **Credit** button only (`apps/pos/src/order/PaySheet.tsx:248-301`) | In place |
| 3 | Refunds of a card payment are made on the Echelon terminal; the POS only records them | "Money given back: ... a refund keyed on the card terminal" (`apps/pos/src/order/PaymentRecordSheet.tsx:42-45`); **Record a refund** takes an amount and a reason (`apps/pos/src/order/RecordRefund.tsx:11`, `:146`) | In place |
| 4 | The card settlement tab refuses anything that looks like a card number | Every text field refuses 13 to 19 digits in a row, also with spaces or dashes (`packages/contracts/src/settlement.ts:22-45`); the file import checks every line and every field first (`packages/domain/src/reports/settlement-source.ts:85-86`); tests with spaced, dashed, masked and extra-column card numbers and card column names (`packages/domain/test/settlement-source.test.ts:66-90`). The screen says "Totals only: never type a card number" (`apps/admin/src/components/SettlementTab.tsx:129-131`) | In place |
| 5 | AI call transcripts are cleaned before they are stored | The hub redacts every line before saving (`apps/api/src/routes/ai-transcripts.ts:87`, `packages/domain/src/ai/redaction.ts:1257`); the store sees only redacted lines (`packages/database/src/integrations/ai-transcripts.ts:30`); tests in `packages/domain/test/ai-redaction.test.ts`. Off by default; only the owner can switch it on (`apps/api/src/routes/ai-transcripts.ts:133-139`) | In place |
| 6 | The ordering website has no payment fields, also for delivery and later orders | The order request's payment is only `AT_PICKUP` or `TO_DRIVER`, and must match pickup or delivery (`packages/contracts/src/online-order.ts:65`, strict schema `:89-111`, `:120-125`); the delivery address is street, unit, city, state, ZIP and directions only, strict (`:77-86`); checkout asks for a time, the address for a delivery, name, mobile number and a note (`apps/ordering/src/App.tsx:973-1186`); its pages are served with `form-action 'self'` (`packages/ordering/src/app.ts:84`) | In place |
| 7 | The ordering website keeps little customer data, briefly | Closed orders, with their name, phone and typed address, are deleted 24 hours after they close (`packages/ordering/src/app.ts:170`, `:345`; `apps/cloud-api/src/pg-store.ts:229-233`) | In place |
| 8 | The hub is never reachable from the internet for online orders | The hub calls out to the ordering service; nothing calls in (ADR-0015). The address must be https (localhost only for tests) (`apps/api/src/config.ts:127-133`); redirects are never followed, so the hub key cannot be sent elsewhere (`apps/api/src/online/client.ts:27-28`) | In place; confirm the shop router has no port forwarding at install |
| 9 | Logs never carry secrets or card fields | The hub logger redacts passwords, PINs, tokens, secrets, API keys, `card`, `pan`, `cvv`, `cvc`, phones, names, emails and addresses, including `deliveryAddress`, `callerAddress`, `line1`, `postalCode` (`apps/api/src/logging.ts:11-47`, `:66`) | In place |
| 10 | Secrets do not reach the repository | Pre-commit secret scan on staged changes (`scripts/hooks/pre-commit.mjs:2`) | In place |
| 11 | The old Stripe reader code is switched off | `CARD_PAYMENTS` is `off` by default (`apps/api/src/config.ts:57`); with it off the POS shows no Reader light and offers **Pay**, not **Pay by card** (`apps/pos/src/shell/Shell.tsx:470-476`, `apps/pos/src/order/OrderActions.tsx:68`). Even when switched on it accepts only Stripe test keys (`apps/api/src/config.ts:9`, `:64-66`) | Off |
| 12 | Who may record a payment or a refund is limited | Recording needs `PAYMENT_RECORD`, refunds need `REFUND` (`apps/api/src/routes/tenders.ts:82`, `:141`, `:186`); cashiers have no `REFUND` by default (`packages/domain/src/staff/roles.ts:10-20`) | In place |
| 13 | The Echelon terminals sit on their own connection | Not software: keep them on their own network or the processor's line, as today | Owner, at install |
| 14 | Staff never key a card number into anything but the terminal | Not software: training (quick cards) and terminal tamper checks | Owner procedure |
| 15 | A typed delivery address from the website is personal data, kept apart and erasable | Kept only with the order's contact details (`ai_order_requests.caller_address`), never in the order's note, events or tickets (`packages/database/migrations/2026111015_web_order_address.ts:3-8`); erased with the customer and cleared by the retention sweep with the caller's name and phone (`packages/database/src/customers/privacy.ts:459`, `:518`, `:661-670`; default 90 days, `apps/api/src/config.ts:107`). Staff attach a saved address themselves before the order can be sent (`apps/api/src/orders/service.ts:839-840`) | In place |
| 16 | Shop screens added since (Staff, Settings, Loyalty, My shifts, the order marker) ask for no card data | The Staff tab takes a name, a role and a PIN (`apps/admin/src/components/StaffTab.tsx:353-371`); loyalty counts points from order totals only (`apps/admin/src/components/LoyaltyTab.tsx:184-216`); My shifts and the marker only read | In place |

A Credit record is the employee's word that the card was charged (ADR-0014). The check on it
is the nightly comparison in the **Card settlement** tab between the POS's Credit total and
each terminal's batch report. That is a money control, not a card-data control.

## What changes when online card payment arrives (M8-T05, not built)

Online card payment through Echelon waits for Echelon's documents (Q-57). The plan
(ADR-0014, ADR-0015) is Echelon's hosted payment page or hosted fields, so the card number is
typed into Echelon's page and never into ours. When it is built:

1. The website stays without card fields; the customer is sent to, or shown, Echelon's page.
2. The Echelon keys live only on the hosted ordering service (Replit Secrets), never on the
   hub, a terminal, in chat, email or the repository.
3. The website's content security policy is widened only for Echelon's own address.
4. The shop's self-assessment changes to one for an online merchant using a hosted page; the
   owner fills it in with the accountant and Echelon.
5. Payment code is reviewed by the person named in Q-23 before it goes live (H-PAY).
6. This note is checked again against the code and the commit is recorded here.
