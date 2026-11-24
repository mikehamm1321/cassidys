# Putting online ordering on Replit

For the owner (or whoever holds the Replit account for cassidyspizza.com). The ordering
service is the only part of the POS on the internet. It never reaches into the shop: the
shop's hub calls it. Background: ADR-0015, `docs/specifications/ONLINE_ORDERING.md`.

**Status:** the service runs, keeps its data in PostgreSQL and serves the customer pages
(menu, cart, pickup order, order status). Customers pay at pickup; online card payment
waits for Echelon (Q-57). Delivery online is not built yet.

## What you need

- The Replit account that hosts cassidyspizza.com.
- An **always-on** deployment (Replit calls it a Reserved VM, or an Autoscale deployment
  with at least one machine kept running). A deployment that goes to sleep makes the shop
  look closed online and delays orders. This has a monthly cost on Replit: your decision.
- Replit's PostgreSQL database added to that project (it sets `DATABASE_URL` by itself).

## Steps

1. **Code:** import this repository into a Replit project (or connect it from GitHub).
2. **Secrets** (Replit → Tools → Secrets). Never put these in a file:
   - `ORDERING_HUB_KEY`: a long random text, 32 characters or more. Make it with a password
     generator. The same text goes on the shop's hub (step 5).
   - `ORDERING_STATUS_SECRET`: another long random text. It keeps customers' order links
     working if you ever change the hub key.
   - `TRUST_PROXY`: `true` on Replit. Replit's own proxy stands in front of the app, and
     `true` means exactly that one proxy: the service reads the customer's address the proxy
     added last, so each customer gets their own order limit, and an address a visitor types
     into the request is not believed. Left out, every customer looks like the proxy and the
     whole town shares one limit (6 orders a minute). Do not use a larger number unless there
     really is a second proxy (a CDN) in front, and only if nothing can reach the app except
     through the proxy. Any other value stops the service at start with a message.
   - `ORDERING_AGENT_KEY` (only when the AI phone agent should place orders through this
     service, M7-T13): another long random text, 32 characters or more, **different** from
     `ORDERING_HUB_KEY` (the service will not start if they match). The same text goes into
     the phone agent's settings as its hub API key, with this deployment's address as its hub
     URL. Leave it unset and the agent's routes do not exist.
   - Optional limits for the agent, only if the hub's own differ: `AI_ORDER_CREATES_PER_MINUTE`
     (20), `AI_ORDER_QUOTES_PER_MINUTE` (120), `AI_ORDER_MAX_ITEMS` (30),
     `AI_ORDER_MAX_TOTAL_CENTS` (30000), `AI_ORDER_MAX_WAITING` (10).
3. **Run command:** `pnpm install --frozen-lockfile && pnpm --filter @cassidys/app-ordering build && pnpm --filter @cassidys/app-cloud-api start`
   with `HOST=0.0.0.0`. Replit provides `PORT`.
4. **Check:** open `https://<your-app-address>/v1/store`. It answers
   `{"accepting":false,"reason":"NO_MENU",...}` until the hub has spoken: that is correct.
5. **On the shop's hub** (`.env`, then restart the hub):
   - `ONLINE_ORDERING_URL=https://<your-app-address>`
   - `ONLINE_ORDERING_KEY=` the same text as `ORDERING_HUB_KEY`
   - `STORE_PHONE=` the number customers should call
6. **Check again:** within a few seconds `/v1/store` says `"accepting":true` with the shop's
   name, and the POS start screen and **Orders → Web orders** show the website's state.
7. **The address customers use:** point `order.cassidyspizza.com` at the deployment (Replit →
   Deployments → Domains), or link to it from the existing site's "Order online" button.

## If something is wrong

- `/v1/store` says `HUB_SILENT`: the hub is off, has no internet, or its key does not match.
  The POS shows "The hub cannot reach the ordering website".
- Stop online orders at once: on any terminal, **Orders → Web orders → Pause website
  orders**. Or stop the Replit deployment: the hub notices and nothing is lost at the shop.
- Changing the key: set the new text in both places (Replit Secret and the hub's `.env`),
  restart both. Orders already placed keep their links if `ORDERING_STATUS_SECRET` is set.

## What is stored on Replit

The published menu, and each online order with the customer's name, phone and (for
deliveries) address, until 24 hours after the order was answered or expired. No card data,
ever. Nothing else about the shop.
