# The delivery map and address suggestions: setup and use

For the owner (setup) and for managers and cashiers (use). The design and the reasons are in
[ADR-0016](../decisions/ADR-0016-mapbox-address-lookup-and-map.md); the open choices are
Q-68 in [the open questions](../OPEN_QUESTIONS.md).

## What it does

- **Suggestions.** When a cashier types a street in a customer's address, a short list of
  matching addresses near the shop appears. Picking one fills street, city, state and ZIP.
- **A map on the delivery step.** The shop, the delivery area and a pin for the address.
- **A map on the dispatch board.** Open deliveries as pins, and a driver's stops in order.
- **A map in the back office to draw the delivery area** (Editor → Delivery;
  [ADR-0017](../decisions/ADR-0017-drawn-delivery-area.md)). The steps are in
  [the manager guide](manager-guide.md), "Drawing the delivery area".

The map is a picture of what the list beside it already says. If the map cannot be shown,
the list is all you need.

## Setup (owner, once)

All of this is in the hub computer's `.env` file (the file next to the software on the hub,
never in an email or a chat). Restart the hub after changing it.

1. `MAPBOX_TOKEN=` followed by the token from the Mapbox account's **Tokens** page. A token
   that starts with `pk.` (a public token) is enough for everything here. **Done on
   2026-11-12.**
2. Tell the POS where the shop is, if not done yet: back office → **Settings** → **Delivery
   route suggestions** → the shop's position, or a delivery circle on the menu. The map
   centres on it and suggestions favour addresses near it.
3. **Done on this PC on 2026-11-12 (owner approved); add the same line on the shop hub.**
   Costs money: `MAPBOX_STORED_LOOKUPS=on` so deliveries appear as pins on the
   dispatch map and the delivery radius is checked by position. Needs a payment card on the
   Mapbox account; $5.00 per 1,000 new addresses, each address paid once (Q-68 item 1).
4. Optional: if the token is ever replaced by a secret one (starts with `sk.`), the map needs
   its own public token as `MAPBOX_PUBLIC_TOKEN=pk...`. The hub never gives a secret token to
   a terminal; the map simply stays off until a public one is set.

### The hub warns you when delivery cannot work

Your delivery area is a circle (or a drawn shape, or has a "we do not deliver here" pocket).
The hub can only tell whether an address is inside it once it knows where the address is,
and for that it needs the token and step 3. If either is missing, **every delivery order is
refused**. So each time the hub starts it checks, and if it finds the problem:

- the back office **Support** tab shows a warning, "A check on the hub is failing", that
  begins "Delivery orders will be refused" and says which line is missing;
- the same sentence is written to the hub's log.

Add the missing line, restart the hub, and the warning clears by itself at that start.

A second warning, in the log only: "The Mapbox key the hub uses for paid stored lookups
(MAPBOX_TOKEN) is also the key sent to screens for the map". It means the one `pk.` token
does both jobs, so anyone who opens the POS map could copy it and run paid lookups on the
shop's card. The fix is two tokens in the Mapbox account: a secret `sk.` token as
`MAPBOX_TOKEN`, and a public token restricted to the shop's addresses as
`MAPBOX_PUBLIC_TOKEN` (step 4). The hub never writes a token itself in the log.

To switch everything off: remove the `MAPBOX_TOKEN` line and restart the hub. The POS goes
back to typed addresses and lists, and the back office shows the delivery shapes as lists of
corners.

### The back office map

Nothing more to set up: the same token draws it. Things to know:

- It needs the internet on the PC where the back office is open, and the hub restarted
  after the token was added. Without either, the Delivery section says "Map not available"
  and the shapes are edited as lists of corners.
- If the Mapbox token is restricted to web addresses (Q-68), the address the back office is
  opened at must be on that list too, as well as the POS address.
- Each time the Delivery section is opened counts as one map start with Mapbox (50,000 a
  month are free).
- If a "we do not deliver here" shape is in use, every delivery address needs a stored
  position (step 3 above), also in areas that were set up by ZIP.
- The POS and dispatch maps show the delivery shapes but not yet the pockets cut out of
  them. The answer the POS gives for an address is right either way.

## Using it (cashiers and managers)

- **Typing an address.** Type the house number and the start of the street, pause, and pick
  from the list with a tap, or with the arrow keys and Enter. Escape closes the list. You can
  always ignore the list and type the whole address: nothing requires a suggestion.
- **No list appears.** The internet or the map service is away, or the address is new. Type
  the address by hand and carry on. The order is not affected.
- **"Map not available. The list below has everything."** The same cause. Take the order or
  send the driver from the list exactly as before.
- **A delivery is "Not on the map".** The hub has no stored position for that address (stored
  positions are off, or the address could not be placed exactly). The order is still a
  normal delivery: read the address from its row.
- **The pin looks wrong.** The pin is a guide. The printed address on the ticket is what the
  driver follows. Fix the address in the customer's file if it is mistyped.

## When the internet is down

Nothing about taking, sending, printing or dispatching an order needs the map. Suggestions
and map pictures stop; addresses are typed by hand; delivery areas by ZIP keep working; the
positions the hub already stored keep working for route suggestions.

## What leaves the shop

Street addresses only, to Mapbox: see "Addresses sent to Mapbox" in
[the privacy notes](../security/PRIVACY.md). Never a name, a phone number or an order.
