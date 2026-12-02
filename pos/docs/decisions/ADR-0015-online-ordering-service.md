# ADR-0015: Online ordering runs on a hosted ordering service that the hub pulls from

- **Status:** Accepted (lead decision under Q-60; the hosting provider is still ADR-0008 and Q-58)
- **Date:** 2026-11-10
- **Related tasks:** M8-T01 to T08, M6-T04d, M7-T07; owner questions Q-57, Q-58

## Context

Customers must be able to order from Cassidy's own site before go-live (Q-56). The hub is a
PC inside the shop: it must never be reachable from the internet, and the shop must keep
working when the internet is down. The same pricing engine has to price an online cart and a
counter cart, or totals will differ.

## Decision

1. **A separate ordering service** (`apps/cloud-api`, Fastify, its own PostgreSQL) is the only
   thing on the internet. It serves the storefront (`apps/ordering`), keeps a copy of the
   published menu, prices carts with `@cassidys/pricing` (the same package and version the hub
   runs), and stores each online order until the hub has taken it.
2. **The hub always calls out; nothing calls in.** `services/sync` on the hub pushes the
   published menu, the store's open/paused state and 86'd items up, sends a heartbeat, and
   pulls new online orders down. No inbound port is opened at the shop.
3. **An online order becomes a hub order exactly once.** The ordering service gives every
   order an id and a version; the hub creates its order with that id as the idempotency key
   (channel `ONLINE`), re-prices it with its own engine and menu version, and reports back
   "accepted" with the hub order number, or "refused" with the reason. The ordering service
   only then tells the customer the shop has the order.
4. **If the hub is silent, ordering pauses.** With no heartbeat for 60 seconds the storefront
   shows "not taking online orders right now" with the phone number, and accepts nothing it
   cannot deliver.
5. **Money:** guest checkout offers "pay at pickup" and "pay the driver" from the first
   version (the hub records Cash or Credit as for any order). Online card payment is added
   behind `PaymentProvider` through Echelon's hosted page or fields when Q-57 arrives
   (M8-T05). No card data touches either service.
6. **Customer data** on the ordering service is the minimum for one order (name, phone,
   address for delivery, optional email), kept only until the hub has it plus a short
   support window; accounts and saved addresses (M8-T04) come later under PRIVACY.md.
7. **On this PC** the ordering service and storefront run beside the hub against a second
   local database, with the sync service talking to `http://localhost`. Moving it to a host
   is configuration, a domain and a bill (Q-58, H-SPEND), not a rewrite.

## Alternatives considered

- **Expose the hub** through a tunnel or port forward: one less service, but it puts the
  shop's only system of record on the internet and ties ordering to the shop's connection.
- **Push from the cloud to the hub** (webhooks): needs an inbound path or a held-open
  connection; pulling on a short interval is simpler and survives restarts on either side.
- **A third-party ordering site:** monthly fees and a second menu to keep in step, the thing
  this project exists to avoid.

## Consequences

- The published menu document and the pricing package must stay serialisable and free of hub
  internals (they already are).
- There are two databases to migrate and back up. The ordering service's is small and can be
  rebuilt from the hub (menu) plus its own short-lived orders.
- Order status for the customer (M8-T07) is whatever the hub last reported; it can lag by
  one sync interval.
- A price can change between the customer's quote and the hub's acceptance (menu published in
  between). The hub's price wins for pay-at-pickup orders and the customer is told the final
  total; for prepaid orders (M8-T05) a mismatch is refused and refunded, never silently
  charged differently.
