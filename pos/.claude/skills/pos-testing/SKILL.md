---
name: pos-testing
description: >-
  Testing rules for Cassidy's POS: test-first for money and order logic,
  hardware fakes (printer, Stripe simulated reader), offline and multi-terminal
  scenarios, and the Friday-rush simulation that must pass before any real
  customer transaction. Use whenever writing features, fixing bugs, adding
  tests, preparing a release, or deciding whether something is safe to deploy
  to the shop.
---

# Testing Cassidy's POS

There is no vendor support line. A bug found mid-rush costs real money, so
tests are part of every change, not a follow-up.

## Hard rules

- **Test first for money and order logic.** Pricing, tax, discounts, splits,
  tips and refunds get a failing unit test before the code. Every bug fix
  starts with a test that reproduces it.
- **No real hardware or real money in automated tests.** Use:
  - `FakePrinter` (local TCP listener that records bytes) — see escpos-printer.
  - Stripe **sandbox** keys and a **simulated reader** — see
    pci-terminal-isolation.
  - A fake clock for promised times, shifts and end-of-day.
- Tests run with one command (`npm test`) and must pass before a commit.

## Test layers

1. **Unit**: price/tax/split module, ticket formatter (byte snapshots),
   order event reducer, modifier min/max validation.
2. **Integration**: hub + two simulated terminals + kitchen display +
   `FakePrinter` + simulated reader, all in-process or on localhost.
3. **End-to-end**: Playwright drives the terminal UI in a browser through a
   full order: build a half-and-half pizza, send to kitchen, pay by card, print
   receipt, close.

## Required scenarios

- Hub unreachable while ringing up; terminal reload mid-order.
- Internet down, LAN up: orders and printing continue; cards switch to the
  agreed offline policy.
- Two terminals edit the same check at once.
- Printer offline / out of paper, then recovers: ticket prints once, no dupes.
- Card approved, declined, customer cancels, reader offline, timeout
  mid-payment (no double charge).
- Split check, partial refund, void after send, manager-PIN gates.
- End-of-day report totals reconcile with the sum of orders and payments.

## Friday-rush simulation (release gate)

Before a release is installed at the shop, run the rush script: at least
**150 mixed orders in 60 simulated minutes** across 3 terminals (pickup,
delivery, dine-in, modifications, voids, splits), with the internet cut for 10
minutes in the middle. It passes only if: no order or event is lost, no
ticket prints twice, every card payment is recorded once, and the end-of-day
report balances to the cent.

## Before going live

- Run a parallel day: staff ring up orders on the old system and the new one
  side by side, then compare the end-of-day totals.
- Run the Stripe go-live checklist (linked in stripe-best-practices) and switch
  keys only on the hub.
