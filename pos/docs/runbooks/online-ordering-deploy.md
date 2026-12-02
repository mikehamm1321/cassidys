# Putting online ordering on Replit

For the owner (or whoever holds the Replit account for cassidyspizza.com). The ordering
service is the only part of the POS on the internet. It never reaches into the shop: the
shop's hub calls it. Background: ADR-0015, `docs/specifications/ONLINE_ORDERING.md`.

**Status:** the service runs, keeps its data in PostgreSQL and serves the customer pages
(menu, cart, pickup order, order status). Customers pay at pickup; online card payment
waits for Echelon (Q-57). Delivery online is not built yet.

## What you need

- The Replit account that hosts cassidyspizza.com, on a paid plan (a free published app
  expires after 30 days).
- A **Reserved VM** deployment: $15 a month for the smallest size (0.5 vCPU, 2 GB). It never
  sleeps. A deployment that sleeps makes the shop look closed online and delays orders.
- A separate **PostgreSQL database** that is not Replit's: Render's Basic-256mb ($6 a month; the
  owner's choice, Q-145; how: "The database on Render" below). You give the service its address as one secret, `ORDERING_DATABASE_URL`. The service
  reads that name before `DATABASE_URL`, so it can never clash with a `DATABASE_URL` that Replit
  manages itself. Keep the encryption part the provider puts on the address (`sslmode=require`
  or `sslmode=verify-full`): never remove it, because without it the service connects with no
  encryption. Two reasons not to use Replit's built-in database:
  - Replit bills it per hour it is active, and it stays active for 5 minutes after every use.
    The shop's hub calls the service every few seconds, so it is active all day: about $117 a
    month at $0.16 an hour. A database billed the same way elsewhere has the same problem, so
    choose one whose price does not depend on being in use, or accept the cost (Q-145).
  - Replit's publish copies the development database's tables to production and expects an
    app not to create tables itself. This service creates its own tables when it starts.

## The database on Render (the owner's choice, 2026-12-02, Q-145)

1. Sign in at render.com (the free Hobby workspace is enough) and choose **New → Postgres**.
2. Name it `cassidys-ordering`, region **Oregon (US West)**, PostgreSQL 17 or the newest offered,
   instance type **Basic-256mb** ($6 a month), storage 1 GB (it can grow later; it cannot shrink).
3. When it says Available, open it, **Connect → External**, and copy the **External Database URL**.
   Render accepts only encrypted connections from outside, so if the address has no `?sslmode=`
   at its end, add `?sslmode=require`.
4. That address is `ORDERING_DATABASE_URL` in step 3 below. Do not create any tables: the
   service makes its own when it first starts, and its menu survives a restart from then on.
5. Do not paste the address into a chat, a file or a commit: it holds the database's password.

## Steps

1. **Code:** import this repository into a Replit project (or connect it from GitHub). The
   file `.replit` in it already holds the build and run commands, the port and the Node.js
   version. Do not type a run command by hand.
2. **Node.js 22:** in the Repl's Dependencies pane, check that Node.js 22.12 (or newer) is
   chosen. Replit's documents do not list the names it offers, so look there. If it is
   older, the deployment stops at once with the line "Online ordering needs Node.js 22.12 or
   newer" in its log.
3. **Secrets:** put these in the deployment's own secrets: **Publishing → Adjust settings →
   Production app secrets**. Secrets typed only in the workspace's Secrets tool may not reach
   the published app. Never put them in a file:
   - `ORDERING_DATABASE_URL`: the address of your PostgreSQL database, with its encryption part
     (`sslmode=...`) kept (see "What you need").
   - `ORDERING_HUB_KEY`: a long random text, 32 characters or more. Make it with a password
     generator. The same text goes on the shop's hub (step 6).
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
4. **Publish:** Publishing → choose **Reserved VM** → Publish. If Replit shows its own
   deployment type name or port, keep what `.replit` says. The build installs only what the
   service and the customer pages need and builds the pages; it does not touch the database.
   The service creates its tables the first time it starts.
5. **Check:** open `https://<your-app-address>/v1/store`. It answers
   `{"accepting":false,"reason":"NO_MENU",...}` until the hub has spoken: that is correct.
   Then open the deployment's own address (`https://<your-app-address>/`): it must show the
   order page. Look at the deployment's log: it must **not** say "Online ordering needs Node.js", and it should
   say "ordering service started" with `store` `postgres` and `pages` **above 0** (`pages` 0
   means the customer pages were not built; the address would show nothing).
6. **On the shop's hub** (`.env`, then restart the hub):
   - `ONLINE_ORDERING_URL=https://<your-app-address>`
   - `ONLINE_ORDERING_KEY=` the same text as `ORDERING_HUB_KEY`
   - `STORE_PHONE=` the number customers should call
   - `AI_ORDERS_VIA_ORDERING_SERVICE=on`: only if the AI phone agent places orders through
     this service (it needs `ORDERING_AGENT_KEY` above). Without this line the hub never
     collects the phone agent's orders from the service, and callers' orders are not taken.
     Leave it out if there is no phone agent: website orders do not need it.
7. **Check again:** within a few seconds `/v1/store` says `"accepting":true` with the shop's
   name, and the POS start screen and **Orders → Web orders** show the website's state.
8. **The address customers use:** point `order.cassidyspizza.com` at the deployment (Replit →
   Deployments → Domains), or link to it from the existing site's "Order online" button.

## After the first deploy

- **Held requests (only with the AI phone agent):** the hub keeps one request open for up
  to 20 seconds (never more than 25) to hear about phone orders. If Replit cuts long
  requests early, the hub log shows "AI phone orders: the ordering service cannot be
  reached; trying again quietly" over and over, though `/v1/store` is fine. The hub has no
  setting for the hold time, so report it to the developer, who must shorten it in the code.
  Website orders are not affected.
- **Customer addresses (`TRUST_PROXY`):** if the service cannot tell customers apart, the
  first thing to break is the price check: 60 price checks a minute per address, then orders
  (6 a minute). The symptom on a busy night: item prices fail to load ("too many requests")
  while the shop shows as open. Tell the developer.

## Before the first real customer (developer check)

Do this once, with the real deployment, before the address is given to customers. Replace
`$URL` with `https://<your-app-address>`. The limit counts a price check before it looks at
what was sent, so an empty body is enough (each answers 400 "not valid", which is fine).

1. From a laptop, send 61 price checks within a minute:

   ```sh
   for i in $(seq 1 61); do
     curl -s -o /dev/null -w '%{http_code}\n' -X POST "$URL/v1/quote" \
       -H 'content-type: application/json' -d '{}'
   done | sort | uniq -c
   ```

   Expected: 60 lines of `400` and 1 line of `429` (the 61st is refused). Right after, on a
   phone using mobile data (not the same Wi-Fi), open `$URL` and open an item: its price must
   load. That shows different addresses are told apart. If the phone is refused too, or the
   laptop is never refused, `TRUST_PROXY` needs a different value.
2. Wait a minute, then repeat step 1 but send a different made-up `X-Forwarded-For` header on
   each request (add `-H "X-Forwarded-For: 10.0.0.$i"` to the curl line). The 61st must still
   be refused (`429`): the header cannot be faked to escape the limit. If it is not refused,
   there is more than one proxy in front, and the developer must set `TRUST_PROXY` to match.

## If something is wrong

- `/v1/store` says `HUB_SILENT`: the hub is off, has no internet, or its key does not match.
  The POS shows "The hub cannot reach the ordering website".
- Stop online orders at once: on any terminal, **Orders → Web orders → Pause website
  orders**. Or stop the Replit deployment: the hub notices and nothing is lost at the shop.
- Changing the key: set the new text in both places (Replit production secret and the hub's `.env`),
  restart both (publish again after a secret changes). Orders already placed keep their links if `ORDERING_STATUS_SECRET` is set.

## What is stored where

**On Replit:** only the service itself (the program and the customer pages). It keeps no data
of its own there.

**In the database:** the published menu, and each online order with the customer's name,
phone and (for deliveries) address, until 24 hours after the order was answered or expired.
No card data, ever. Nothing else about the shop.
