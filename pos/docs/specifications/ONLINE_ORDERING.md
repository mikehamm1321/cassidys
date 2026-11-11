# Online ordering

How a customer's order on the shop's own website reaches the kitchen (M8, ADR-0015). Built so
far: the ordering service (`apps/cloud-api`) with an in-memory store. Not built yet: the hub's
side (menu push, heartbeat, order pull), the PostgreSQL store, the storefront, card payment.

## The parts

- **Ordering service** (`apps/cloud-api`): the only part on the internet. Keeps the published
  menu, prices carts with `@cassidys/pricing`, holds each order until the hub has answered.
- **Hub**: always calls out. It pushes the menu and a heartbeat, pulls orders, creates them
  as hub orders and reports the answer. Nothing calls into the shop.
- **Storefront** (`apps/ordering`): the customer's pages; talks only to the ordering service.

## Routes of the ordering service

| Route | Who | What |
|---|---|---|
| `PUT /v1/hub/menu` | hub | published menu, shop name, phone, time zone; an older version is refused (409) |
| `POST /v1/hub/heartbeat` | hub | `{ accepting, delivery }`; also forgets orders closed more than 24 hours ago |
| `GET /v1/hub/orders` | hub | orders to take (`RECEIVED`) then orders it holds (`CLAIMED`), each oldest first, 50 of each |
| `POST /v1/hub/orders/:id/claim` | hub | "I am taking this one"; refused when expired or answered |
| `POST /v1/hub/orders/:id/result` | hub | `ACCEPTED` (hub order id, number, the hub's total) or `REFUSED` (a reason the customer reads) |
| `GET /v1/store` | customer | name, phone, `accepting`, why not (`NO_MENU`, `HUB_SILENT`, `PAUSED`), `delivery` |
| `GET /v1/menu` | customer | the menu without coupon codes, policies and notes |
| `POST /v1/quote` | customer | `{ cart, fulfillmentType, deliveryZoneId? }` priced as a WEB order, now, in the shop's zone |
| `POST /v1/orders` | customer | places a guest order (header `idempotency-key`) |
| `GET /v1/orders/:id` | customer | the order's status (header `x-order-token`) |

The hub presents `Authorization: Bearer <hub key>` (32 characters or more, compared in constant
time). Customers present nothing but, for a status, the secret their order answered with.

## Rules

- **The shop decides when it is open.** No menu yet, no heartbeat for 60 seconds, or
  `accepting: false`: no quotes and no orders, and the storefront says to call. Delivery
  orders are taken only while the hub says `delivery: true`.
- **The customer never sets the price.** The cart is the staff cart without staff-only fields
  (a manual discount is refused, not ignored), with bounded sizes (40 lines, quantity 20, 40
  modifiers a line, 3 coupon codes). The channel, the time and the shop are the service's.
- **The total the customer saw is the total they agreed to.** `expectedTotalCents` must
  equal the service's own total or the order is refused with `PRICE_CHANGED` and the new
  total. The hub prices again when it creates the order; for an order paid at pickup or to
  the driver the hub's total is final and is what the status page then shows.
- **One press, one order.** The same idempotency key and body answers the stored order
  (same id, same status secret) whatever the shop's state is by then; the same key with
  another body is refused (422).
- **Taken in five minutes or not at all.** An order the hub has not claimed five minutes
  after it was received is `EXPIRED` for good and can never be claimed. A claimed order does
  not expire: the hub has it and will answer. The hub claims before it creates its own order.
- **One answer.** An answer needs a claim first; the same answer again is accepted (a lost
  reply); a different one never replaces it; an answered order cannot be claimed again.
- **Limits.** Per address (an IPv6 address counts as its /64): 6 new orders and 60 quotes a
  minute, checked before any pricing work; a repeat of a stored press is free. At most 40
  orders may wait for the shop; beyond that customers are asked to call.
- **Customer data** is one order's worth (name, phone, optional email, the delivery address)
  and is forgotten 24 hours after the order is answered or expired. The status view carries
  none of it.
- **Paying:** `AT_PICKUP` for a pickup, `TO_DRIVER` for a delivery. The hub records Cash or
  Credit when the money arrives, as for any order. Online card payment is M8-T05 (Q-57).

## What the place it runs must provide (Q-58)

- HTTPS only, with a proxy that does not log the `Authorization` or `x-order-token` headers.
- `trustProxy` set to that proxy's own address, so limits see the customer's address.
- The hub key and (optionally) a separate status secret as secrets of the host, never in the
  repository. Changing the hub key without a separate status secret ends open status links.

## Left for the next slices

The hub's intake (it must also check that a delivery address is inside the zone the customer
picked), the PostgreSQL store (expiry and claim are each one statement there), ordering
ahead (`scheduledAt`, priced at that time), accounts, messages, card payment.
