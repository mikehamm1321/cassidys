# Runbook: the internet is down (the shop's network and the hub are up) (M10-T09)

The POS is built to run the shop without the internet (BLUEPRINT §5): the hub, terminals,
printers, kitchen screens and drivers all talk over the shop's own network.

## Keeps working

Taking and changing orders, prices and totals, sending to the kitchen, printing, the kitchen
screens, the order board, dispatch and the driver app, delivery zones by postal code, the time
clock, reports, and the hub's 5-minute local backups.

## Stops

- **Card payments.** The reader and the card company are reached over the internet; nothing is
  queued to charge later. The Reader light may say "Card reader status unavailable"; the card
  screen may stay on "Starting the card reader…". **Take cash**, and tell the counter.
- **Alerts to the owner's phone** wait until the internet is back. The outside heartbeat service
  will tell the owner the hub is down: that is the internet, not the hub.
- **The off-site backup copy** (once installed, Q-19) catches up later; local backups continue.

## What to do

1. Check the router and the internet provider's modem; restart them if needed.
2. Cash only until cards work again: the Reader light turning green tells you.
3. A card payment that was in progress when the internet dropped: **do not charge again and do not
   take cash**; the card screen says "do not take cash" until the hub knows the outcome. The hub
   checks again every few seconds with the same request, so the payment completes or cancels
   once by itself when the internet returns. A manager sees it in **Card payments** (the Reader
   light) if it needs attention (card-payment-exceptions.md).

## Known gaps (not built yet)

- **The Internet light never changes** (it shows unknown) and there is no "cards unavailable"
  banner yet; staff learn it from the card screen. Planned next (BLUEPRINT §5.2, ADR-0009).
- **Cash at the counter is not recorded** in the POS yet (M6, Q-40): cash orders stay unpaid in the
  system; keep the paper ticket.
- AI phone orders, caller ID and map lookups do not depend on this yet: they are not connected to
  outside services. When they are, their outage behaviour goes here.
