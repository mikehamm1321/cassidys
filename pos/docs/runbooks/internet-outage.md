# Runbook: the internet is down (the shop's network and the hub are up) (M10-T09)

The POS is built to run the shop without the internet (BLUEPRINT §5): the hub, terminals,
printers, kitchen screens and drivers all talk over the shop's own network. Checked against the
code on 2026-11-10.

## Keeps working

Taking and changing orders, prices and totals, sending to the kitchen, printing, the kitchen
screens, the order board, dispatch and the driver app, delivery zones by postal code, the time
clock, reports, and the hub's 5-minute local backups.

**Address suggestions and the map stop** (they come from Mapbox over the internet). Type the
address by hand and work from the lists on the delivery step and the dispatch board, which
always show everything the map shows.

**Recording payments keeps working.** Cards are charged on the shop's own Echelon terminals, not
through the POS; the POS only records **Cash** or **Credit** (ADR-0014), and that needs no
internet. The **Internet** light turns red and reads "Offline: ordering and the kitchen keep
working". The hub checks the internet every 30 seconds; the light turns green a moment after it
is back.

## Stops

- **The Echelon card terminals**, if they use the shop's internet. Follow the terminal's own
  instructions, or take cash. Press **Credit** on the POS only for a card the terminal really
  charged.
- **Website orders.** The hub checks in with the website every 5 seconds. When the website has
  not heard from the hub for about a minute, it stops taking orders and tells customers "We
  cannot reach the shop right now, so we are not taking online orders. Please call" followed
  by the shop's phone number ("Please call the shop." until a phone number is set for the
  shop). A customer whose order was sent but not yet taken by the shop sees "We
  cannot reach the shop right now. Still trying." If the shop does not take it within 5 minutes,
  it is dropped and the customer sees "The shop did not pick up this order. Nothing was
  ordered." Nothing reaches the kitchen twice. Expect phone calls instead.
  One more case, after a long outage: an order the hub had already taken but never answered
  shows "The shop has not confirmed this order. We cannot tell whether it is being made."
  with the same request to call. Look for it under **Web orders** when the hub is back.
- **Alerts to the owner's phone** wait until the internet is back. The outside heartbeat service
  will tell the owner the hub is down: that is the internet, not the hub.
- **The off-site backup copy** (once a place for it is chosen: Q-19, cloud services) catches up
  later; local backups continue.

## What to do

1. Check the router and the internet provider's modem; restart them if needed.
2. Keep taking orders as usual. Take phone orders for customers who could not order online.
3. When the light is green again the website opens for orders by itself, unless someone paused
   it (**Resume website orders** under **Open orders** → **Web orders**). Check **Web orders** on
   the order board for orders that came in.

## When the hub itself is down

Terminals keep what is rung in and send it when the hub is back, but cannot look up or save a
customer meanwhile (hub-failure.md). The website treats it the same as an internet outage: within
about a minute it stops taking orders and asks customers to call.

## Known gaps

- AI phone orders, caller ID and map lookups do not depend on this yet: they are not connected to
  outside services. When they are, their outage behaviour goes here.
