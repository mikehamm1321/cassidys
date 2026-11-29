# Online ordering

How a customer's order on the shop's own website reaches the kitchen (M8, ADR-0015). Built so
far: the ordering service (`packages/ordering`, run by `apps/cloud-api`) with an in-memory
store, and the hub's side (`apps/api/src/online`). Not built yet: the POS view of web orders,
the PostgreSQL store, a runnable service, the storefront, card payment.

## The parts

- **Ordering service** (`packages/ordering`): the only part on the internet. Keeps the published
  menu, prices carts with `@cassidys/pricing`, holds each order until the hub has answered.
- **Hub**: always calls out. It pushes the menu and a heartbeat, pulls orders, creates them
  as hub orders and reports the answer. Nothing calls into the shop.
- **Storefront** (`apps/ordering`): the customer's pages; talks only to the ordering service.

## Routes of the ordering service

| Route | Who | What |
|---|---|---|
| `PUT /v1/hub/menu` | hub | published menu, shop name, phone, time zone; an older version is refused (409) |
| `POST /v1/hub/heartbeat` | hub | `{ accepting, delivery, texts }` (`delivery` and `texts` default to false); answers the menu version the service holds; also forgets orders closed more than 24 hours ago |
| `GET /v1/hub/orders` | hub | orders to take (`RECEIVED`) then orders it holds (`CLAIMED`), each oldest first, 50 of each |
| `POST /v1/hub/orders/:id/claim` | hub | "I am taking this one"; refused when expired or answered |
| `POST /v1/hub/orders/:id/result` | hub | `ACCEPTED` (hub order id, number, the hub's total) or `REFUSED` (a reason the customer reads) |
| `GET /v1/store` | customer | name, phone, `accepting`, why not (`NO_MENU`, `HUB_SILENT`, `PAUSED`), `delivery`, `texts`, `menuVersionId` |
| `GET /v1/menu` | customer | the menu without coupon codes, policies and notes |
| `POST /v1/quote` | customer | `{ cart, fulfillmentType, deliveryZoneId? }` priced as a WEB order, now, in the shop's zone |
| `POST /v1/orders` | customer | places a guest order (header `idempotency-key`) |
| `GET /v1/orders/:id` | customer | the order's status (header `x-order-token`) |
| `GET /v1/hub/ai-orders?hold=N` | hub | AI phone orders waiting (`RECEIVED`), oldest first, at most 20; with no order, held up to `N` seconds (0 to 25) and answered as soon as one arrives (M7-T13) |
| `POST /v1/hub/ai-orders/:id/claim` | hub | "I am creating this one": `{ claimed: true }` (again is fine); 409 `AI_ORDER_WITHDRAWN` when the agent stopped waiting (create nothing); 409 `AI_ORDER_SETTLED` once answered |
| `POST /v1/hub/ai-orders/:id/result` | hub | after a claim, `PLACED` (the hub's AI order answer) or `REFUSED` (code, message, details); the same again is fine, another is 409 `AI_ORDER_SETTLED` |
| `GET /v1/integrations/ai/menu-schema` | AI agent | the hub's AI menu schema, same ETag and 304 (M7-T13) |
| `GET /v1/integrations/ai-orders/status` | AI agent | OPEN, CLOSED or NOT_READY, as the hub answers it |
| `POST /v1/integrations/ai-orders/quote` | AI agent | the hub's AI quote |
| `POST /v1/integrations/ai-orders` | AI agent | the hub's AI create; waits up to 8 seconds for the hub's answer |
| `POST /v1/integrations/ai-orders/:id/{revise,cancel,transcript}` | AI agent | 501 `AI_NOT_AVAILABLE_HERE`: not through the service yet |

The hub presents `Authorization: Bearer <hub key>` (32 characters or more, compared in constant
time). Customers present nothing but, for a status, the secret their order answered with.

The AI phone agent (M7-T13, ADR-0018; details in `AI_ORDERS.md`, "Through the ordering
service") presents its own key as `X-Api-Key` (`ORDERING_AGENT_KEY`, 32 characters or more,
never the hub key: the service refuses to start if they are equal). Without that setting the
agent's routes do not exist (404); the hub's three AI routes always answer (nothing ever
waits). An address with 10 failed agent-key checks in a minute is refused (429) before any
key is compared. The hub routes for AI orders take the hub key as the others do.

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
  after it was received is `EXPIRED` for good and can never be claimed. A claimed order
  the hub has not answered 12 hours after the claim (`CLAIMED_STALE_HOURS`; the hub was
  switched off, replaced or restored) is closed too, so its personal data is forgotten on
  the usual 24 hours instead of staying for ever (wave 24). The customer's page then says
  the shop has not confirmed the order and to call; a late claim or answer from the hub
  gets 409 `ORDER_CLOSED_UNANSWERED` and changes nothing. The hub claims before it creates
  its own order.
- **One order waiting per phone number**, and request limits per IPv6 /48 as well as /64,
  so a handful of addresses cannot fill the shop-wide waiting limit (wave 24).
- **One answer.** An answer needs a claim first; the same answer again is accepted (a lost
  reply); a different one never replaces it; an answered order cannot be claimed again.
- **Limits.** Per address (an IPv6 address counts as its /64): 6 new orders and 60 quotes a
  minute, checked before any pricing work; a repeat of a stored press is free (it is the
  same order, never counted twice and never turned away by the limits below).
- **At most 40 orders may wait for the shop** (N-11). "Waiting" means the shop has not
  answered yet: orders the hub has not picked up, and orders the hub has picked up and put
  on the POS for a person to look at. (Before N-11 only the first kind counted, and the hub
  picks every order up within seconds, so the limit never really applied.) An order stops
  counting as soon as the shop answers it (accepted or refused), or when it runs out of
  time (not picked up in five minutes, or picked up and never answered in 12 hours), so
  the limit can never stay shut. Beyond 40 the website answers 503 `SHOP_BUSY` and the
  customer reads "The shop has a lot of online orders waiting. Please try again in a few
  minutes, or call."
- **The hub has its own lock on the same number** (N-11, `ONLINE_ORDERING_MAX_OPEN_DRAFTS`,
  default 40). Before it puts a web order on the POS, the hub counts the web orders it put
  there itself that still wait for a person (not sent to the kitchen, not cancelled, and
  put there in the last 20 minutes: the hub hands every one back by then, so an older one
  is already in a person's hands, or stuck on a closed day, and must not keep the lock
  shut). Orders taken at the counter, on the phone or by the AI agent, and web orders a
  person started, never count. At 40 the order is refused, nothing is put on the POS, and
  the customer's page says "The shop could not take this order. Please call the shop."
  (the words the hub already uses; an older website reads them as any refusal). Nobody is
  texted for it.
- **The website must run as one copy for now** (review finding S-6): the per-address limits
  above are kept in the memory of one running process, so a second copy of the website
  service would give every address twice the limit. Run exactly one until they are moved
  to the database.
- **Customer data** is one order's worth (name, phone, optional email, the delivery address)
  and is forgotten 24 hours after the order is answered or expired. The status view carries
  none of it.
- **Paying:** `AT_PICKUP` for a pickup, `TO_DRIVER` for a delivery. The hub records Cash or
  Credit when the money arrives, as for any order. Online card payment is M8-T05 (Q-57).

## The hub's side (M8-T02)

Switched on by `ONLINE_ORDERING_URL` (https, or http for this PC only) and
`ONLINE_ORDERING_KEY` together; `ONLINE_ORDERING=paused` keeps in touch but takes nothing;
`STORE_PHONE` is the number customers are told to call. Every 5 seconds
(`ONLINE_ORDERING_POLL_MS`) one pass:

1. **Heartbeat:** accepting unless paused or today's business day is closed; delivery is
   `false` until the hub can check an address against its zone.
2. **Menu:** sent whenever the service does not hold the current published version (also
   after the service lost it). A menu that cannot be sent does not hold up the orders.
3. **Each order the service lists**, each on its own (a row the hub cannot read is skipped):
   - **Claim, then create.** The hub order has the online order's id (so it exists once),
     channel `WEB`, pickup, the customer's cart with line ids, and waits as a **draft for a
     person**, like an AI phone order (Q-41). Its note is written by the hub: "WEB ORDER ·
     NOT PAID: pays at pickup · quoted $9.57 · for Pat · note: ..."; the customer's own words
     come only after "for" and "note:", on one line.
   - **The phone number never goes into the order.** Name and phone are kept beside it in
     `ai_order_requests` (no integration key), where the customer export, erasure and the
     retention sweep already look (M10-T08; migration 2026111007).
   - **Accepted** is reported once a person sent the order: the hub's number and total.
   - **Refused**, in words for the customer, when: staff cancelled it; the hub cannot make it;
     the hub could not price it or prices it higher than the customer agreed to (the draft
     is taken back first); the day is closed; 40 web orders already wait for a person
     (`ONLINE_ORDERING_MAX_OPEN_DRAFTS`, see Limits: nothing is created); nobody touched the draft for 10 minutes; or 20
     minutes passed, whatever its state. The draft is always cancelled before the customer
     is told "no", at the revision the hub read, so a person sending it at that moment wins.
   - Deadlines run on the hub's clock from when the hub first had the order.
4. A restart resumes from the service's list of claimed orders; a lost answer is given again.

## On the POS (M8-T02b)

Only on a hub that takes online orders (`onlineOrdering` in `GET /v1/health`):

- **Start screen:** "N web orders are waiting to be accepted" with **Open web orders**; and a
  warning line when the website is paused or the hub has lost touch with it.
- **Orders → Web orders:** the drafts that wait for a person, the website's state, and
  **Pause website orders** / **Resume website orders**.
- **The order itself** opens like any draft. A card shows "Web order · NOT PAID", the
  customer's name and phone (staff with customer access only; never printed) and what the
  buttons mean: **Send to kitchen** accepts it (the website tells the customer), **Discard**
  cancels it (the website tells them to call). It is paid at pickup with **Pay**.
- **The switch:** `GET /v1/online-ordering` (`configured`, `paused`, `lastReachedAt`) for any
  signed-in employee; `PUT { paused }` for whoever takes orders (ORDER_EDIT), on the audit
  log (`ONLINE_ORDERING_PAUSED` / `_RESUMED`). It is kept with the location, so it survives a
  hub restart, and reaches the website with the next heartbeat.

Not handled yet: delivery; a sound when a web order arrives; the alert only shows on the
start screen (as for AI phone orders).

## The storefront (M8-T03b, `apps/ordering`)

The customer's pages, built for a phone. One page app that talks only to the ordering
service it is served from (`/v1/...`, same address); it holds no key and computes no price.

- **Menu:** the sections and items that can be ordered online; a sold-out item is shown and
  cannot be picked. When the shop is not taking online orders the page says so and gives
  the shop's phone number.
- **An item:** size, what it comes with (each can be taken off), each group of choices with
  the group's own limits, halves where the size, the group and the topping allow, quantity,
  a note. The price on the button is the service's quote for exactly that choice.
- **Cart:** lines in the menu's own words, totals from the quote, a coupon code, name and
  phone, a note. Pickup only for now.
- **Placing:** one press is one key. The press (key, order, name and number) is kept on the
  phone before it is sent and until the shop answers. If the reply is lost, the order and
  the details lock and the only button is **Send again**, which sends the very same press;
  this holds through a reload. Only the shop's own answer ends a press: an order, or a
  refusal in its own words (4xx, or its own 503). A timeout (15 s), an error from something
  in between, or silence does not. A press older than 30 minutes is dropped. If the price
  changed, the shop is asked again and the customer sees the new total before pressing.
- **Never a price from before:** a price is shown only when it is the shop's answer for
  exactly the choice on screen.
- **What the phone kept is checked** when the page opens; anything unreadable is dropped.
- **After:** the page shows the order waiting, then accepted with its number and what to
  pay at pickup, or not accepted with the shop's phone number. The cart and the open order
  are remembered on the phone only.

The ordering service serves the built pages itself (`apps/ordering/dist`, read into memory
at start; `STOREFRONT_DIR` to point elsewhere). Pages carry a content security policy that
allows only the site's own files and its own service and forbids framing; every answer
carries `nosniff` and `no-referrer`; every `/v1` answer is `no-store` (an order's status is
shown to whoever holds its token in a header, so no cache in between may keep it). A request
can never name a file on disk.

## Delivery ordered on the website (M8-T06a)

Off until a manager switches it on (**Take website delivery**, on the Web orders view of
the order board; audited). It is offered only while it is on **and** the published menu has
an active delivery area: the hub says so with every heartbeat.

- **On the website:** Pickup or Delivery. For a delivery the customer chooses their area
  when there is more than one (it sets the fee), types the address, and sees the total with
  the fee. They pay the driver. No price is shown for a delivery until the area is known.
- **An anonymous visitor never writes to the shop's customer records.** The hub drafts the
  order as a DELIVERY with nobody attached. Such a draft cannot be sent: the hub refuses
  until a person attaches the customer and a saved address, and it then checks the delivery
  area and prices the fee itself, as for any delivery.
- **The typed address is personal data.** It is kept with the order's contact
  (`ai_order_requests.caller_address`), never in the order's note, events or tickets, so
  erasing a customer and the retention sweep take it. Staff see it on the web order card.
- **Before a draft is made** the hub checks what a pickup already checks on its draft: a
  cart it cannot make is handed back at once, and so is one that already costs more than
  the customer agreed to before any fee.
- **The customer's choice stays.** Nobody can turn a web delivery into a pickup or the
  reverse (`WEB_ORDER_TYPE_FIXED`): cancel it (the website tells the customer to call) and
  take it by phone.
- **A different total:** when the shop's total is above what the website quoted (another
  area's fee), the card says so in words ("quoted $X, now $Y: call the customer before
  sending"). The customer's page then shows what the shop charged. This is a warning to a
  person, not a block: decided by the lead, the owner can ask for a block.
- **Deadlines** are the same as for a pickup: handed back at 10 minutes if nobody touched
  it, at 20 at the latest.

Not handled yet: the hub filling in the customer and address for staff.

## Ordering for a later time (M8-T06b)

The cart asks "When do you want it?": as soon as possible, or a quarter hour from half an
hour from now while the shop is open, today or tomorrow, shown in the shop's own time
wherever the phone is. With no hours on the menu only the next eight hours are offered.

- The service checks the time again: at least 20 minutes ahead, at most 48 hours, and the
  shop open then by the menu's hours (`SCHEDULE_TOO_SOON`, `SCHEDULE_TOO_FAR`,
  `SCHEDULE_CLOSED`). The hub checks once more and hands back an order whose time has passed.
- The order is priced when it is placed, as an order taken ahead at the counter is.
- Staff still accept it within the usual ten minutes; the draft carries the time, and the
  customer's page says what it is for.
- The chosen time is part of the kept press: locked and sent again unchanged.

Found while building this, and fixed in the engine (`packages/pricing`): with hours that run
past midnight (Saturday 11:00 to 01:00), the first hour of **that same day** (Saturday 00:30)
counted as open. The small hours of a day belong to the day before only.

## Sold out at the shop, sold out on the website (M8-T08)

An item marked out of stock in the menu editor and published is a new menu version. The hub
sends it to the website on its next pass (seconds), once. The website says which menu it has
(`menuVersionId` on `GET /v1/store`); an open page asks every 30 seconds and reads the menu
again when that changes, so it stops offering the item ("Sold out today"). In between, and
for an item already in a cart, the price check refuses it with the shop's own words.

Not built: a one-tap "sold out" button on the POS. Today it is the menu editor's
"Out of stock (86'd today)" switch followed by Publish.

## A text when the shop accepts the order (M8-T07b)

Off until the owner finishes the owner's steps. The Twilio provider is built (Q-65, chosen 2026-11-11;
`apps/api/src/messages/twilio-provider.ts`). The Twilio account, the carrier registration, the
secrets on the hub and the shop's switch are the owner's steps
(`docs/runbooks/order-texts-setup.md`). Tested against a stub and a fake provider. Privacy rules:
`docs/security/PRIVACY.md`, "Order texts".

- **The hub says whether it can text** with every heartbeat (`texts`): the shop's switch
  `locations.settings.customerMessages.enabled` is on, a provider is configured, and the
  shop's name fits in a text. A switch it cannot read means no. `GET /v1/store` passes it on
  (only while the shop takes orders), and the page shows "Text me when the shop accepts my
  order" under the phone number only then. The box starts empty.
- **The tick travels with the order** as `textOptIn: true` (absent when not ticked) and is
  part of the kept press: locked, and sent again unchanged. The service drops a tick the
  shop cannot honour (a page open since before texts were switched off, or an older hub,
  which would refuse an order with a field it does not know).
- **A text only for what a person at the shop decided.** Anyone can type any number on the
  website, so the hub queues a text only for an outcome a person caused, once the service
  has taken that answer: "order #41 is in" when staff sent the order to the kitchen (a
  pickup, a delivery or an order for later, with the time the hub holds, in the shop's zone,
  and what to pay), or "sorry, we could not take your order" with the shop's number when a
  staff member cancelled it (the order's cancel event carries an employee; the intake's own
  hand-back carries none). Nothing is texted for a refusal the hub decides by itself (not
  confirmed in time, a price that changed, not available, delivery off, closed, a time that
  passed), for an order that never became a hub draft, for an order id that belongs to
  someone else at the hub, or when the service no longer wanted the answer. The words come
  from the hub's order, not from what was asked.
- **At most 3 texts a day to one number** (per location, any 24 hours, every queued row
  counts): a fourth is skipped as `PHONE_DAILY_LIMIT`. The count and the insert run under a
  per-number advisory lock in one transaction, so enqueues at once cannot pass the limit.
- **A text can never cost an order.** Queueing happens after the answer and its failure is
  logged in the hub's own words (no number) and nothing else. If the reply to the answer is
  lost on the way back, the hub gives the answer again on the next pass and queues the text
  then; if the hub stops between the answer and the queue, that one text is lost (never
  queued); the order page still shows the answer.
- **Never sent twice.** **One hub process sends** (lease `customer-messages`, the newest hub
  wins, as for the pump); a lease it cannot read means it waits. A send is tried again only
  when the provider plainly says it was busy. A send with no full answer (Twilio's 15-second
  deadline for the whole request, the sender's own 20-second give-up, or a hub that stopped
  mid-send, whose row is found still sending two minutes later) is marked failed with an
  unknown-outcome code and dropped. A text expires unsent after 15 minutes.
- **Providers:** `CUSTOMER_MESSAGES_PROVIDER=none` (default), `fake` (sends nothing anywhere;
  refused on a production hub) or `twilio` (needs `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`,
  `TWILIO_API_KEY_SECRET` and exactly one of `TWILIO_FROM` and `TWILIO_MESSAGING_SERVICE_SID`;
  the hub refuses to start without them). A production hub has Twilio or nothing
  (`apps/api/src/messages/provider.ts`). A send Twilio does not fully answer is not tried
  again.
- **Putting it out:** the ordering service first (it accepts a heartbeat without `texts`), then
  the hub. A hub that cannot text never sends the field, so a hub ahead of its service still
  works; only switching texts on needs both. **Going back** to a hub from before order texts:
  switch texts off first and let open orders finish, because that hub refuses an order that
  carries a tick (it would expire after five minutes and the customer would be told to call).
  The hosted store gains its `texts` column by itself at start (`migrateOrdering`).

To try it on this PC: start the hub with `CUSTOMER_MESSAGES_PROVIDER=fake`, switch
`customerMessages.enabled` on for the location, and the box appears on the storefront within
a heartbeat.

## Running it on this PC

`pnpm --filter @cassidys/app-cloud-api start` with `ORDERING_HUB_KEY` set runs the service on
port 4100 (in memory; build the pages first with
`pnpm --filter @cassidys/app-ordering build` and they are at http://localhost:4100/); the hub joins it with `ONLINE_ORDERING_URL=http://localhost:4100` and
the same key in `ONLINE_ORDERING_KEY`.

Settings for the AI phone agent (M7-T13, all optional; read once at start, a wrong value stops
the service naming the setting, never its value):

| Setting | Default | What |
|---|---|---|
| `ORDERING_AGENT_KEY` | unset | the agent's own secret (32+ characters, never the hub key); unset: no agent routes |
| `AI_ORDER_CREATES_PER_MINUTE` | 20 | creates the agent may make in a minute (as the hub's setting) |
| `AI_ORDER_QUOTES_PER_MINUTE` | 120 | quotes in a minute (as the hub's setting) |
| `AI_ORDER_MAX_ITEMS` | 30 | the largest phone order by items (keep equal to the hub's) |
| `AI_ORDER_MAX_TOTAL_CENTS` | 30000 | ... and by total (keep equal to the hub's) |
| `AI_ORDER_MAX_WAITING` | 10 | phone orders waiting for the hub at once; beyond it 503 `AI_STORE_OFFLINE` |

## What the place it runs must provide (Q-58)

- HTTPS only, with a proxy that does not log the `Authorization`, `x-order-token` or
  `X-Api-Key` (the AI agent's key) headers.
- `trustProxy` set so limits see the customer's address: `true` when exactly one proxy stands
  in front (Replit, the deploy runbook), otherwise that proxy's own address. The runbook's
  developer check before the first customer proves it (the 60-a-minute quote limit refuses a
  laptop's 61st quote while a phone still gets prices, and a faked `X-Forwarded-For` does not
  escape it).
- The hub key and (optionally) a separate status secret as secrets of the host, never in the
  repository. Changing the hub key without a separate status secret ends open status links.

## Left for the next slices

A switch for texts on the Settings tab (the provider exists; until the switch is there the
setting `customerMessages.enabled` is changed by whoever looks after the hub; the Twilio
account and registration are the owner's steps), accounts, card payment (Q-57), the hub pre-filling the customer and address
on a web delivery, a one-tap sold-out button on the POS.
