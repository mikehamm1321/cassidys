# AI phone ordering: hub integration (M7)

Status: M7-T01 implemented 2026-11-09. The rest of M7 is design until built. Read with
BLUEPRINT §11.2 and §11.4, ADR-0004 (the hub is the only pricer) and Q-12 (the phone
agent's stack; defaults: Claude + LiveKit + Twilio, orders still written to SelbySoft
XML until cutover).

## Cart rules added by the M10 audit

- The same topping on the same part of a pizza is listed once: a second entry is
  refused as `INVALID_ACTION` naming the topping (more of it is Extra or Double; two of a
  side is the quantity). Risk R-04.
- At Send, an item or option 86'd on the menu published since the order was started is
  refused (422 `ITEM_UNAVAILABLE`, naming it), although the order keeps its prices. Risk
  R-03.

- An allergy in an AI order's notes (allergy, gluten, peanut, nuts, shellfish, EpiPen…)
  shows a warning quoting the note to everyone checking the order before it is sent.
  Risk R-07.

- Limits per agent key (risk R-13, owner policy Q-46; settings `AI_ORDER_CREATES_PER_MINUTE`
  20, `AI_ORDER_QUOTES_PER_MINUTE` 120, `AI_ORDER_MAX_TOTAL_CENTS` 30000,
  `AI_ORDER_MAX_ITEMS` 30). Over the pace: 429 `AI_RATE_LIMITED` with `Retry-After`; a
  retry of an order already made is still answered. Over the size (at quote or create):
  422 `AI_ORDER_TOO_LARGE` ("transfer the caller to staff"); nothing is stored, so a
  smaller order may follow under the same call id.

## How the agent reaches the hub

Decided 2026-11-16 (ADR-0018): through the hosted ordering service, which serves these same
routes to the agent and hands each order to the hub when the hub asks, as it does for online
orders. Both sides are built: "Through the ordering service" and "The hub's side", below.
Switched off until `AI_ORDERS_VIA_ORDERING_SERVICE=on`. Everything below is hub-local; the relay answers the same contract.

## Through the ordering service (M7-T13)

Built 2026-11-16 (ADR-0018; contract `packages/contracts/src/ai-relay.ts`). The hosted ordering
service (`packages/ordering/src/ai`, run by `apps/cloud-api`) answers the agent's four routes
with the hub's paths, bodies and error codes, priced by the same pure functions
(`buildAiMenu`, `price`, `clarifyForAgent`, `storeStatus`) on the menu the hub pushed. The agent
changes its base URL and key only. A test replays the phone repository's recorded hub answers
(menu schema and its ETag, status, every quote, clarification and refusal) against the
service and gets the same bodies.

**Key.** `X-Api-Key` with the service's own agent key (`ORDERING_AGENT_KEY`; never the hub's
key). Missing: 401 `INTEGRATION_KEY_REQUIRED`; wrong: 401 `INTEGRATION_KEY_INVALID`. After 10
failed checks from one address (an IPv6 /64) in a minute: 429 `TOO_MANY_REQUESTS` with
`Retry-After`. The right key always passes, so failures from the agent's own address (shared
outbound addresses, or every client behind one proxy when `TRUST_PROXY` is unset) cannot lock
the agent out; set `TRUST_PROXY` where the service is hosted so the limit is per caller. Unlike the hub's, the menu schema needs the key
(the service is on the internet) and is sent `Cache-Control: private, no-cache`.

**Same answers as the hub**, with these additions:

| Answer | When |
|---|---|
| status `NOT_READY` (`acceptingOrders: false`, `retryAfterSeconds: 60`) | no menu, the hub silent for 60 s, or the hub's heartbeat says it is not accepting (the storefront's rule); `timeZone` is `UTC` while there is no menu |
| 503 `AI_STORE_OFFLINE` (retryable) | quote or create while the hub is silent or paused, more than 10 phone orders waiting, or the hub answered `HUB_CANNOT_TAKE_IT`; nothing stored |
| 503 `MENU_NOT_PUBLISHED` | quote or create before any menu (as the hub) |
| 409 `AI_ORDER_NOT_PLACED` | the hub did not claim the order within the wait; it is withdrawn and can never be claimed: nothing was placed, for certain |
| 504 `AI_ORDER_UNCONFIRMED` (retryable) | the hub claimed it and has not answered within the wait; it may be on the POS. Hand the caller to staff, or ask again with the same id and body: that waits again and answers the hub's result |
| 409 `AI_ORDER_PRICE_CHANGED` | the hub priced it differently (its menu moved on); the message says so; quote again |
| 501 `AI_NOT_AVAILABLE_HERE` | revise, cancel and transcript: not through the service yet (ADR-0018 item 7); the agent locks an order once it is submitted |

**Create.** The hub's checks in the hub's order (`Idempotency-Key` equal to `externalOrderId`,
strict body, pickup only, size, the note that must fit "AI phone order for <name> · <note>" in
500, the price). A cart that cannot be priced is 422 `ORDER_NOT_PRICEABLE` with `errors` and
`clarifications` and stores nothing. Otherwise the order is kept (RECEIVED, with its quoted
total and menu version), a held hub request is woken, and the create waits up to 8 seconds
(`AI_RELAY_CREATE_WAIT_MS`) for the hub: `PLACED` answers 201 with the hub's own order
exactly; `REFUSED` answers what the hub's route would (422, 400 for `AI_NOTE_TOO_LONG`, 409
for `PRICE_CHANGED`, 503 for `HUB_CANNOT_TAKE_IT`), with the hub's `details`.

**One call id, one order.** Per (agent key, `externalOrderId`): the same body while the order
waits or is claimed joins the wait (never a second order; two copies arriving together store
one); once placed it answers the stored order again (201, `Idempotent-Replayed: true`, free of
the rate limit); a different body while it waits, is claimed or placed is 422
`IDEMPOTENCY_KEY_REUSED`. After a withdrawal or a refusal the same id may be sent again: a new
try with a new order id (the hub never saw the old one, or refused it). A refused request that
stored nothing (validation, size, note, price) stores nothing to replay: the next request under
that id is judged afresh. The hub's limits apply per key (20 creates and 120 quotes a minute,
429 `AI_RATE_LIMITED` with `Retry-After`).

**The hub's side.** The hub keeps `GET /v1/hub/ai-orders?hold=25` open (the service holds at
most 4 at once, answers at once when an order waits, lets go when the hub hangs up or the
service stops), claims each order before it creates it, and posts its result. Order ids are
UUIDs (version 8 layout) the hub creates its order with, so a retry never makes two.

**Exactly once.** The end of the wait and a claim are one atomic step each on the order's
status (RECEIVED -> WITHDRAWN or RECEIVED -> CLAIMED), so a claim racing the timeout ends as
exactly one: a withdrawn order answers the claim 409 `AI_ORDER_WITHDRAWN`. One service
instance wakes the waiting create the moment the result arrives; with several instances on
one PostgreSQL database the waiting create also reads its order every 150 ms, and a held hub
request looks for new orders every 250 ms.

**Caller details.** Name and phone are kept with the order only until it is placed, refused or
withdrawn plus the service's keeping time for closed orders (24 hours), then the row goes with
the service's sweep (every hub heartbeat and every 10 minutes). An order left RECEIVED by a
restart is withdrawn; one claimed and never answered is closed after 12 hours (it stays
CLAIMED: nobody knows whether the hub made it) and forgotten a day later. Logs carry ids,
codes and timings only: never the key, the caller, the note or the cart.

## Menu schema (M7-T01)

`GET /v1/integrations/ai/menu-schema` returns the published menu as the agent reads it
(contract `AiMenuSchemaSchema`, `packages/contracts/src/ai.ts`; builder `buildAiMenu`,
`packages/pricing/src/ai-menu.ts`).

- **Contents:** item names, category, kind, sizes with prices, choice groups
  (minSelect, maxSelect, default options), options with the actions and portions a
  caller may ask for, included toppings on specialty pizzas, availability, the allowed
  split styles, and plain rules the agent follows.
- **Scope:** items for the AI_PHONE channel only. Inactive items, categories and
  options are left out. Out-of-stock items stay listed with `available: false`, so the
  agent can say they are out.
- **Choices:** REMOVE is offered only where the choice keeps its minimum without that
  option. SUBSTITUTE is offered on topping choices only, with the included toppings it
  may replace (`replacesOptionIds`, honouring the substitution tier policy).
- **Amounts** (`optionActions`, ai-menu.ts): LIGHT and ON_SIDE, and EXTRA and DOUBLE where
  the option `allowsExtra`, are offered only where an amount means something: options of a
  toppings choice, or an option marked `allowsExtra` in a choice that takes more than one
  pick (the Pizza Sandwich's toppings). A single-pick choice (crust, sauce, cheese,
  flavour, wing style, dressing, a sandwich's cheese or side) offers ADD only, plus REMOVE
  where the option is a default or included topping that may come off: "light pan crust"
  and "Coke on the side" are not offered, although the hub accepts them.
- **Portions** (`goesOnParts`): parts of a pizza only for a topping on a pizza that comes
  in a size that can be split; every other option, and every option of an item that is not
  a pizza, lists `["WHOLE"]`. A size sold whole only (a Personal) cannot be marked per size
  in the v1 contract, so a rule tells the agent to send WHOLE on a size with
  `splittable: false`. Another rule: a topping goes on the whole pizza or on its parts,
  never both; more on one part is EXTRA on that part (the hub accepts both forms and
  prices them alike today; owner question pending).
- **Agreement with the hub:** every action and portion the schema offers passes the
  hub's own validator: a test compares the line's errors with and without each offered
  selection, on the Cassidy's menu, on a strict variant with mixed tiers and on a variant
  with `allowsExtra` on every option, so an order built from the schema is never refused
  for an option the schema offered. The agreement runs one way: offered implies accepted,
  and the schema may offer less than the hub accepts.
- **Prices:** for reading back only. The agent gets totals from the hub's quote before
  confirming with the caller.
- **Caching:** the response carries an ETag (`"ai-menu-v1-<menu version id>-<checksum>"`,
  so a republished menu always gets a new tag); with `If-None-Match` (strong, weak, a
  list or `*`) the hub answers 304 while the menu is unchanged.
- **Access:** open on the shop network, like `GET /v1/menu`. It holds published menu
  data only. Creating, changing and cancelling orders (M7-T03) need a scoped
  integration API key.
- **Aliases** come from the menu (M7-T02, below).

## Aliases (M7-T02)

Other names callers use ("pep", "roni") live on each menu item and option, so they
are versioned and published with the menu. The owner edits them in the admin menu
editor, under an item's description and in the toppings table's "Other names" column.

- **Comparison:** names and aliases compare after `normalizeSpokenName` (contracts):
  accents and apostrophes dropped, "&" read as "and", case and punctuation ignored,
  spaces collapsed.
- **Uniqueness:** an alias may name only one item (menu-wide) and, for options, only one
  option among those an item offers; the same topping name on a pizza and a sandwich is
  two options and may share an alias. The menu refuses an alias that is empty once
  normalized, repeats the entry's own name or another of its aliases, contains a comma,
  or names another entry in scope. Inactive entries do not reserve names.
- **Lookup:** `lookupSpokenName(menu, text, 'item' | 'option', { channel?, itemId? })`
  (pricing) tries names, then aliases, then joined words ("breadsticks" for "bread
  sticks"), then, only when none of those matched, number words one to twelve for the
  digits in a name, plurals (a trailing s or es) and "litre" for "liter": first word for
  word ("two liters" = "2 Liter Soda"), then as some of an entry's words ("wings" names
  both Buffalo Wings items, so it is ambiguous). It returns the one match, or `ambiguous`
  with the competing names when a phrase names more than one entry in scope, or none with
  close suggestions. It never guesses; pass the item being ordered to scope options.
- **Not matched:** other languages. The menu has no Spanish names yet ("champiñones",
  "piña", "grande" find nothing); the owner adds them as aliases in the menu editor.

## Integration API keys (M7-T03a)

Integrations call their hub routes with an API key in the `X-Api-Key` header. A staff
session or device token is never accepted on these routes, and a key is never accepted
on staff routes.

- **Format:** `cpk_` plus 32 random bytes (base64url). The pre-commit secret scan
  refuses anything that looks like one.
- **Storage:** the hub keeps only a SHA-256 hash and the first 10 characters for the
  owner to tell keys apart. Rows are never deleted and the database refuses any change except revoking once and
  recording use, so a revoked key never comes back.
  Use is recorded at most once a minute.
- **Scope and place:** each key has one scope (`ai-orders` or `web-orders`) and
  belongs to one location. A missing key is `401 INTEGRATION_KEY_REQUIRED`; an unknown,
  other-location or revoked key gets the same `401 INTEGRATION_KEY_INVALID`; a key used
  outside its scope is `403 INTEGRATION_SCOPE_DENIED`.
- **Commands (on the hub):**

  ```bash
  pnpm hub:key create ai-orders "Phone agent"
  pnpm hub:key list
  pnpm hub:key revoke <id>
  ```

  `create` prints the key once. Put it straight into the agent's secret settings, never
  in code, chat or a ticket. Never paste a key into a terminal command (shells and pnpm echo
  it); if that happens, revoke the key and create a new one.
- **Routes:** every integration route must name its scope (`any` only for whoami).
- **Check:** `GET /v1/integrations/whoami` answers the key's name, scope and prefix.
- **Before exposing the hub beyond the shop network:** add per-IP limits on failed key
  checks. Per-key limits on order creation already exist (see "Limits per agent key").

## AI order routes: design (M7-T03b, before code)

Routes under `/v1/integrations/ai-orders`, all `auth: { mode: 'integration', scope:
'ai-orders' }`. The agent never sends prices; the hub prices with the published menu.

- **Quote:** `POST /quote` with the cart and fulfillment. Answers the hub quote, or
  structured errors with suggestions (item and option names resolved through the menu
  and `lookupSpokenName`, scoped to the item). Nothing is stored.
- **Create:** `POST /` with `externalOrderId` (the agent's call id), caller name and
  phone, fulfillment, cart and an optional note. Idempotent on (key, externalOrderId):
  the same id answers the same order; a different body under the same id is a 409.
  Channel AI_PHONE; actor is the integration key (id and name), never a staff member.
- **Revise and cancel:** `POST /:orderId/revise` with the revision the agent last saw,
  and `POST /:orderId/cancel` with a reason. Only orders this key created, and only
  before staff accepted them.

**Kitchen safety (until M7-T05):** an AI order never reaches the kitchen on its own. It
is created as a priced draft on the hub and appears to staff as "AI order waiting";
a person opens it, checks it with the caller's details and sends it, exactly like a
counter order. M7-T05 adds the review queue screen and a NEEDS_REVIEW status; whether
confident orders may skip the staff tap is an owner decision (Q-41), default: never.

**Not here:** payment (pay at pickup or door; hosted payment links are M7-T07), store
hours and closed answers (M7-T08), customer matching (M7-T06).

### Built in M7-T03b1 (quote and create)

- **Cart:** at least one line; no manual discount and no coupon codes (a discount is a
  staff decision, coupons wait for Q-05); unknown fields such as a price are refused at
  the cart, line and option level.
- **Pickup only** for now (`422 AI_FULFILLMENT_NOT_SUPPORTED`); delivery comes with
  address and customer matching (M7-T06).
- **Idempotency:** send `externalOrderId` as the `Idempotency-Key` (`400
  AI_ORDER_ID_MISMATCH` otherwise). Within 24 hours a retry replays the first answer and a
  changed body is `422 IDEMPOTENCY_KEY_REUSED`. After that, the order id derived from the
  key and the call id (a UUID version 8, not the usual version 7) still names the same
  order: the same request answers it as it stands, a different one is `409
  AI_ORDER_CHANGED`.
- **Caller details** go to `ai_order_requests` (order, key, call id, request hash,
  caller name and phone), never into order events or kitchen tickets; the ticket note
  reads "AI phone order for <name>" plus the agent's note, refused over 500 characters
  rather than cut.
- **Status in answers:** WAITING_FOR_STAFF while a draft, SENT once staff sent it,
  CANCELLED.
- **Staff side:** the order is an AI_PHONE draft in the POS board's Drafts tab. A
  visible AI queue or badge is a hard dependency of M7-T05 before any live use.

### Built in M7-T03b2 (revise and cancel)

- **Line ids:** the hub gives every AI line an id (`ai-1`, `ai-2`, …), shown on the
  quote lines. A revise sends the whole new cart: lines that keep their id are changed
  only if their content changed, lines without an id are new, and lines left out are
  removed.
- **Revise** (`POST /:orderId/revise`) and **cancel** (`POST /:orderId/cancel`) need the
  revision the agent last saw and work only on the key's own order while it is a draft
  nobody else has touched: another key's order is `404`; a sent order is `409
  AI_ORDER_SENT`; a cancelled one `409 AI_ORDER_CANCELLED`; once staff changed anything
  on it, `409 AI_ORDER_IN_REVIEW` (what a person checked is never overwritten).
- **Fulfillment from the agent:** type, time and note only (no delivery zone or table).
- **Cancel reason:** at most 184 characters; the hub stores it as "AI phone agent: …".
- **Idempotency:** create, revise and cancel each have their own namespace (revise and
  cancel per order), so one never replays or blocks another.

- **For M7-T05:** the review screen must show the agent's later revisions to a staff
  member who has the draft open but has not changed it yet ("in review" starts with the
  first staff change).

### Built in M7-T05 (review queue on the POS)

- **No new status.** "Waiting for a check" is exactly an AI_PHONE order in DRAFT, so the
  queue reads that instead of adding NEEDS_REVIEW to the fulfillment state machine (one
  more state would need its own transitions and gain nothing while every AI order waits
  for a person, Q-41).
- **Banner:** the POS start screen (order type) shows "N AI phone order(s) waiting for a
  check" with **Open AI orders**. It checks again on every live order event and every 15
  seconds as a safety net, and keeps the last count if the hub does not answer. AI drafts
  from earlier days still count: an unhandled call is never hidden; staff discard it.
- **Board:** an **AI orders** tab lists AI phone drafts; their rows read "AI phone". The
  Drafts tab still shows them too. Both the banner and the tab ask the hub for
  `GET /v1/orders?status=DRAFT&channel=AI_PHONE`, so the hub filters before its row
  limit and busy counter drafts never push an AI order out. Leaving an order opened from
  the board returns to the tab it came from.
- **Caller details:** opening the draft shows a card on the ticket with the caller's name
  and phone and "Check the items and time with the caller, then send it to the kitchen."
  They come from `GET /v1/orders/:orderId/ai-request` (permission CUSTOMER_VIEW, this
  location only; integration keys get 401, staff without customer access 403). Staff
  without customer access see the ticket without the card, and the terminal does not
  ask. The phone never prints and never appears on the board; the caller's first name is
  on the ticket note ("AI phone order for Dana") by design. Once sent, the card reads
  "Sent to the kitchen after a staff check."
- **Agent revisions:** AI routes write through the same order store as the POS, so every
  revise or cancel goes out on the live order feed; a terminal with the draft open reloads
  it when nothing of its own is waiting to send. If a send races a revision, the hub
  refuses the stale revision and the ticket reloads with "This order changed on another
  terminal", so nothing unchecked reaches the kitchen.

### Built in M7-T04 (clarifications)

When a cart cannot be priced, the hub explains every problem so the agent can ask the
caller instead of guessing. A failed quote carries `clarifications` next to `errors`;
create and revise answer `422 ORDER_NOT_PRICEABLE` with both in `error.details`. There is
one clarification per error, in the same order:

| Field | Meaning |
|---|---|
| `code`, `message`, `path`, `lineId` | The hub error; `path` points into the cart the agent sent |
| `ask` | A question to read to the caller, in menu names (never ids) |
| `options` | Up to six `{ id, name }` choices that fit that line: in stock, sold by phone, offered in that size |
| `fix` | `replace`: put the chosen id at `path` (item, size, option, portion or action) · `add`: add `{ modifierId }` to the line or section at `path` · `keep`: keep at most `keep` of these options · `none`: nothing to pick; ask and change the order with the caller |

- **Unknown names:** an id the menu does not know is read as words ("bread_sticks" =
  "bread sticks") and matched to names and aliases first, then to close names; an item
  scopes its own options ("no sauce" on wings is the wing option).
- **Out of stock or not sold by phone:** up to three items from the same category; an
  option offers close options from the same choice, or the whole choice when it is small.
- **Sizes, portions, amounts and swaps:** the item's sizes; the parts of the pizza the
  option may go on (only the whole pizza inside a split section or on a size sold whole);
  the amounts the AI menu offers for that option; for a swap, the toppings it may replace
  under the tier rule.
- **Saying what is true:** one option that fits is said as a statement and a yes or no
  ("The Strawberry Pizza only comes in Large. Would you like a Large?"), never as "What
  size: Large?". Taking off what the item does not come with says so and offers to add it
  ("The Combination doesn't come with Pineapple, so there is nothing to take off. Would you
  like to add it?"). A part of an item that is not a pizza uses the item's word ("Coke
  can't go on part of a 2 Liter Soda."), fixed to WHOLE. Splitting a size sold whole names
  the size and the larger sizes that split ("A Personal pizza can't be split. Would you
  like it whole, or a larger size (Small, Medium, Large or Extra Large)?"); nothing to pick,
  since the clarification's `path` is the error's (the sections), where no size fits.
- **Choices:** a missing required choice offers its options (`add`); too many offers the
  ones chosen (`keep`).
- **Every option is checked by the hub's own validator** before it is offered: put into
  the cart as `fix` says, it must leave nothing wrong where it went (that option, or the
  item, size, sections, combo and options of the line it replaces) and break no choice
  rule on that line. A choice still to make is allowed, since it is the next question (a
  2 liter soda still needs a flavor).
- **Retry under the same id:** a refused cart stores nothing, so the corrected create
  goes out under the same call id (and a corrected revise under the same key) instead of
  being refused as a reused key.
- **Revise** explains against the order's own menu version, as the hub prices it.
- **Error catalog** (packages/pricing/test/clarify.test.ts): every pricing error code has
  a cart that triggers it, or the reason an AI cart cannot reach it (coupons, delivery,
  quantity below 1); every offered option, put back into the cart, clears its error.

### Built in M7-T08 (store status)

`GET /v1/integrations/ai-orders/status` (the agent's key) tells the agent at the start of a
call whether the shop takes phone orders now. The AI menu's rules say to ask it.

| Field | Meaning |
|---|---|
| `status` | OPEN while orders are taken; CLOSED outside the hours **or past tonight's last-order time**; NOT_READY when no menu is published (with `retryAfterSeconds`) |
| `acceptingOrders` | True only when OPEN |
| `closesAt` | While open, when the hours end ("HH:MM", after midnight for late nights). Never the last-order time (the contract says "when today's hours end"); that is in `message` only |
| `opensAt` | While not open, the next opening by the hours at which orders are taken `{ day, time, inDays }`. Absent when the menu has no hours (no opening time is known) |
| `message` | What to read to the caller (sentences below) |
| `now`, `timeZone` | The hub's clock and the shop's time zone |

**What the status takes into account** (`storeStatus(hours, at, timeZone, options?)` in
`packages/pricing`): the hours (`isStoreOpen`) and, since the 2026-11-14 last-order rule,
the menu's `lastOrder` for the channel and order type asked about (`options.lastOrder`,
`options.fulfillmentType` default PICKUP, `options.channel` default AI_PHONE). It uses the
engine's own `refusesAfterLastOrder` and `pastLastOrder`, so the counter and staff phone are
never limited, a time before 04:00 belongs to the night before (00:30 after a 21:50 limit is
still stopped; 04:00 takes orders again), and a limit written after midnight (01:00) allows
00:30. Called with three arguments it knows only the hours (as before). Rule held, and
tested at every 10 minutes of a week (and across both daylight-saving changes) on menus with
hours and last orders, last orders only (the real menu), hours only and neither: for every
channel and order type, the status is open exactly when the real `price` takes a one-item
order without `STORE_CLOSED`; the next time it gives is the next moment `price` takes one.

| Case | Sentence |
|---|---|
| Open, closing time and an earlier last-order time | "We're open until 10:00 PM. We take orders until 9:50 PM." |
| Open, a delivery limit earlier (delivery asked) | "We're open until 10:00 PM. We take delivery orders until 9:00 PM." |
| Open, last-order time only (the real menu before Q-27 was answered on 2026-11-23; today it has closing times, the first row) | "We're open. We take orders until 9:50 PM." |
| Open, closing time only (or the limit is after closing) | "We're open until 10:00 PM." |
| Open, neither | "We're open." |
| Past last orders, next opening known | "We've stopped taking orders for tonight. We open tomorrow at 11:00 AM." |
| Past last orders, no hours | "We've stopped taking orders for tonight. Please call back tomorrow." |
| Past last orders inside hours that run through 04:00 | "We've stopped taking orders for tonight. We take orders again today at 4:00 AM." (no `opensAt`: it is not an opening) |
| Closed by the hours (unchanged) | "We're closed right now. We open tomorrow at 11:00 AM." / "We're closed right now." |

Delivery uses "delivery orders" in both stopped and open sentences. Closed by the hours wins
over past last orders when both are true.

- **Closed carts:** a quote or order refused with `STORE_CLOSED` gets a clarification whose
  `ask` is the same sentence, from the same hours, last-order times, channel (AI_PHONE) and
  order type (`ClarifyTime.fulfillmentType`; when not given, pickup, then delivery). It is
  never "We're open."; if no reading at that moment is closed, the engine's own sentence is read.
- **The website is separate:** the storefront's `accepting` flag (`GET /v1/store`) is the
  hub's pause switch and heartbeat, not the time of day; its quotes ignore last-order times
  on purpose so tomorrow's order can be built tonight, and the order route refuses an order
  for now past the limit (`AFTER_LAST_ORDER`). The ordering page warns before checkout
  ("We stop taking orders at 9:50 pm") and offers later times. Not changed here.
- **Store offline:** any answer means the hub is up. No answer means the store is
  offline, and the agent tells the caller. Pausing online and phone ordering when the
  hub goes silent is the cloud relay's job (M8-T02, BLUEPRINT §5), after ADR-0008.
- **Not here:** a staff switch to pause phone orders on a busy night; that is a scope
  question for the owner if wanted.

### Built in M7-T06 (customer matching by caller phone)

When the agent creates an order, the hub looks up the caller's phone (normalized to E.164)
among this shop's customers and attaches a customer **only** when:

1. exactly one customer has that phone, and
2. the first name the caller gave (two letters or more) is a whole word of that
   customer's name ("Dana" fits "Dana Smith"; "Dan" does not).

A phone alone never attaches (another household member may be calling); two customers
with the same phone never attach. The attach happens in the same write that creates the
order, version-locked like a staff selection. The hub never creates or edits customer
records for the agent, and the agent's answers never contain customer data.

Staff see the outcome on the AI caller card (`customerMatch` on
`GET /v1/orders/:orderId/ai-request`, CUSTOMER_VIEW): "Customer on file: … (attached)",
"Possible customer on file: … Not attached" (check the name, then use Add customer), or
"Several customers have this phone". Delivery for AI orders still waits for address
handling; this match is for pickup history and the customer record.

- **Best-effort:** if the matched record changes or cannot be read while the order is
  written, the order is placed without a customer (staff then see the possible match).
- **Limits:** the phone is what the agent reports, not verified caller ID, so the name
  check matters. Names outside plain Latin letters (after removing accents) never match,
  which fails safe: nothing is attached and staff decide.

### Built in M7-T10 (test-call harness)

`apps/api/test/ai-call-harness-pg.test.ts` plays 110 scripted phone calls
(`apps/api/test/ai-calls/scenarios.ts`) against the hub's AI routes on Cassidy's real menu
fixture, with its own test database. Each scenario is what the caller said, the calls a
well-behaved agent makes (quote, create, revise, cancel) and how the call must end:

| Group | Calls | Must end with |
|---|---|---|
| Common: 8 pizzas × 5 sizes, some doubled | 40 | the kitchen ticket and the owner's price |
| Build-your-own toppings, extra/light, no/sub, pan, sauce | 15 | the ticket; price where it is the price list |
| Halves, thirds, quarters, half toppings | 12 | the ticket; the dearest section prices it |
| Sides, salads, sandwiches, drinks | 11 | the ticket and price |
| Mixed orders | 6 | every line on the ticket, the summed price |
| Changes mid-call (size, add, remove, quantity, swap, cancel) | 8 | the revised ticket, or a refusal after cancel |
| Ambiguous or impossible (unknown item, typo, missing flavour, size not sold…) | 10 | a clarification with the right option to offer |
| Coupons, delivery, table service, discounts, prices from the agent | 8 | a refusal and nothing stored |

Expected tickets are written out by hand in the kitchen's own words (`Large Hawaiian: NO
HAM, SUB Bacon`, `Large Cheese Pizza: Pepperoni (LEFT)`), never derived from the pricing
engine, so the harness checks the engine rather than repeating it. For every placed order
it also checks the order is still a draft waiting for staff (never sent by itself), and
that a quote of the stored cart gives the same total the caller was read.

**Scoring.** A call is correct when it ends exactly as written. A *silent wrong
finalization* is an order the hub accepted that differs from what the caller asked
(ticket, subtotal, total, or a status past draft), or any order stored where the call
should have stopped. The suite fails on any wrong call (the deterministic hub target is
100%) and separately asserts the Blueprint bar (≥95% correct, none silent-wrong). Each run
prints one summary line: `[M7-T10] 110/110 correct, 0 silent wrong`.

**Proved by planted bugs** (scripts/dev/mutate.mjs): a revision that keeps removed lines
or ignores changes, a coupon slipped into an AI order, a removed topping printed without
NO, a substitution without its NO row, a half topping printed as whole, a split priced by
the first section, delivery accepted, and no clarification for an unknown item: all nine
were caught. One scenario was strengthened on the way (both halves had the same price, so
"dearest half" was not tested; it is now half Hawaiian, half BBQ).

**Limits.** These are the hub's half of a call: what the phone agent hears and how it
turns speech into a cart is tested in the agent's own repository (M7-T09) and in
supervised live calls before unattended use.

## The hub's side (M7-T13)

ADR-0018: the phone agent talks to the hosted ordering service, which holds each phone order
until the hub takes it (contract `packages/contracts/src/ai-relay.ts`). The hub always calls
out; nothing new listens at the shop.

**Switched on** by `AI_ORDERS_VIA_ORDERING_SERVICE=on` together with the web-order settings
`ONLINE_ORDERING_URL` and `ONLINE_ORDERING_KEY` (same service, same key). Off by default: a
hub with no phone agent behind the service does nothing new. `ONLINE_ORDERING=paused` pauses
web orders only. `GET /v1/health` is unchanged.

The heartbeat therefore carries two words: `accepting` (the website) and `phoneOrders` (said
only by a hub with this switched on). A hub with `ONLINE_ORDERING=paused` and phone orders on
says `accepting: false, phoneOrders: true`: the website takes nothing and the agent is answered
normally. A manager's pause (`PUT /v1/online-ordering`) and a closed business day stop both;
whether staff get a separate switch for phone orders is the owner's call (Q-86 neighbour, see
"scope question" above). Towards the agent, a `STORE_CLOSED` or `ITEM_UNAVAILABLE` refusal is
answered as the hub's own route answers it: 422 `ORDER_NOT_PRICEABLE` with the same message
and `details`; the finer code stays in the service's record. Both were found by the end-to-end
test (`apps/api/test/ai-relay-e2e-pg.test.ts`), which runs the real ordering app against the
real hub.

**Two hub processes.** The hub writes the order and then the record of the call as two
writes. A hub process that starts in between (it takes over and looks for unanswered orders
at once) leaves a relayed draft with no record alone for 60 seconds
(`AI_RELAY_UNRECORDED_GRACE_MS`); only after that is it a draft a dead process left behind,
taken back and answered REFUSED. The process that made an order reads it again before it
answers PLACED. Found by the independent review of 2026-11-16 and pinned in
`apps/api/test/ai-intake-two-hubs.test.ts`.

**The loop** (`apps/api/src/online/ai-intake.ts`) keeps one request open:
`GET /v1/hub/ai-orders?hold=20` (the hub gives up after 25 s). For each order listed:

1. **Claim** (`POST …/:id/claim`, no body). `409 AI_ORDER_WITHDRAWN` (the agent's wait ran
   out first), `409 AI_ORDER_SETTLED` (a result is already stored) or `404`: nothing is made
   and nothing is answered. A claim whose reply was lost is asked again within seconds
   (claiming twice is fine), for up to 10 minutes.
2. **Make it** with `createAiOrder` (`apps/api/src/orders/ai-create.ts`), the same function
   the hub's own `POST /v1/integrations/ai-orders` uses: pickup only, the agent's size limits
   (Q-46), the note rule, priced by the hub with its own latest menu, an AI_PHONE **draft that
   waits for a person** (Q-41), customer matching (M7-T06), the caller in `ai_order_requests`.
   The order id is the ordering service's id, so it exists once; a second make with the same
   id answers the stored order (the same request) or is refused (a different one).
3. **Compare** the hub's total with `quotedTotalCents`, the total the caller was read. Equal:
   `PLACED` with exactly what the hub's route would answer (`AiOrderResponse`, whose
   `orderId` is the relay's id and `externalOrderId` the agent's, as the service checks:
   `422 AI_RESULT_MISMATCH` otherwise). Different: the
   draft is **cancelled first**, at the revision just made ("AI phone order taken back: the
   shop's total $X is not the $Y the caller was read", on its history), then `REFUSED
   PRICE_CHANGED` naming both totals. Staff never see it waiting.
4. **Answer** (`POST …/:id/result`), well inside `AI_RELAY_CREATE_WAIT_MS` (8 s): claim and
   result each give up after 2 s, nothing on this path sleeps. Measured locally with
   PostgreSQL: about 20 ms from the order appearing at the service to the result arriving
   (worst seen 130 ms).

| What happened | Result |
|---|---|
| Made, the hub's total is the quoted one | `PLACED` |
| The hub's total differs | draft taken back, `PRICE_CHANGED` |
| A cart the hub cannot price | `ORDER_NOT_PRICEABLE`, `details { errors, clarifications }` exactly as the route's 422 |
| Every pricing problem is the store's hours / an 86'd item or option | `STORE_CLOSED` (the clarification's words: "We're closed right now. We open tomorrow at 11:00 AM.") / `ITEM_UNAVAILABLE`, with the same `details` |
| Too large, not pickup, note too long | `AI_ORDER_TOO_LARGE` (with `details { items, totalCents }`), `AI_FULFILLMENT_NOT_SUPPORTED`, `AI_NOTE_TOO_LONG` |
| Anything else the hub's AI route refuses (a time already past) | `AI_FULFILLMENT_NOT_SUPPORTED` with the route's words |
| Business day closed, database away, the id taken by another order, anything unexpected | `HUB_CANNOT_TAKE_IT` with a plain message the agent can pass on ("Sorry, the shop can't take this order by phone right now, so nothing was placed…"); the agent hears it as 503 `AI_STORE_OFFLINE`. Never an internal error text |

`details` carry only what the hub's route would put there (`errors` and `clarifications`, or
`items` and `totalCents` for a size refusal): the service passes them to the agent.

**Exactly once.**
- A result whose reply was lost is sent again (1 s, 2 s, 5 s, then every 10 s) until the
  service answers; the service takes the same result twice. A result answered `409
  AI_ORDER_SETTLED` (a different one is stored), any other 409 or 404, or `422
  AI_RESULT_MISMATCH` is never sent again (one log line). A result that arrives after the
  agent's 8 s wait is still sent: the agent heard 504 `AI_ORDER_UNCONFIRMED` and is answered
  on its retry.
- If the database went away while the order was being written, the hub does not guess: it
  answers nothing until it can read the database again, then answers from what is there (the
  agent meanwhile hears "could not be confirmed", 504 `AI_ORDER_UNCONFIRMED`).
- **After a restart** an order the service still lists as RECEIVED is taken normally. The pull
  lists only RECEIVED orders, so for an order the hub made but whose answer may not have
  arrived, the durable note is the order itself (written by `integration:ai-relay`) and its
  `ai_order_requests` row (the agent's call id and the quoted total). Whenever a hub process
  starts taking phone orders it answers again every relayed order of the last 12 hours from
  what the database holds: an untouched draft at the quoted price `PLACED`; one at another
  price is taken back and `PRICE_CHANGED`; one it took back earlier the same refusal again;
  one a person has (sent, cancelled or changed) `PLACED` as it stands. A draft whose request
  row is missing (a crash between the two writes) is taken back and refused
  `HUB_CANNOT_TAKE_IT`. No table was added.
- A crash between the claim and the make leaves the order CLAIMED at the service and nothing
  on the hub: the agent heard "could not be confirmed" and nothing is on the POS.

**One process, quiet failures.** Only the hub process holding the `ai-relay` lease
(`hub_leases`, the newest process takes it over at start, as for the outbox pump) holds the
pull; another one looks again every 5 seconds. The loop backs off 1 s, 2 s, 5 s, then every
10 s while the service cannot be reached, and an empty answer quicker than a second waits out
the second (never a spin; the service answers a fifth held pull at once, empty). It logs one line when it starts failing, one when it is back, one
when another process takes over: never one per attempt. The hub's shutdown aborts the held
request at once and leaves no timer. The loop has its own client, lease and errors: web-order
intake, ordering, printing and the kitchen neither wait on it nor affect it.

**What staff see.** Exactly an AI phone order: the AI orders banner and tab
(`GET /v1/orders?status=DRAFT&channel=AI_PHONE`), the ticket note "AI phone order for Dana",
the caller card (`GET /v1/orders/:id/ai-request`) with name, phone and the customer match.
Differences from an order made through the hub's route: the order history shows the device
`integration:ai-relay` (not `integration:<key id>`); `ai_order_requests` has no key (as a web
order) and keeps the quoted total, which the caller card's answer then includes
(`quotedTotalCents`; the POS shows it only for web orders); a taken-back draft is CANCELLED
with the reason above.

**The agent's order lookup.** `GET /v1/integrations/ai-orders/:orderId` (scope `ai-orders`)
answers the key's own order as it stands now: `AiOrderResponse` with status
WAITING_FOR_STAFF, SENT or CANCELLED, the current revision and quote. Another key's order, a
relayed or web order, or an unknown id: 404. It is on the hub only; the ordering service does
not offer it in this step.

**Tests.** `apps/api/test/ai-intake.test.ts` (loop, back-off on a fake clock, lease, refusal
mapping, HTTP client), `ai-intake-pg.test.ts` and `ai-intake-restart-pg.test.ts` (a fake
ordering service over HTTP with switches to drop replies, withdraw, be slow or down; restart,
two processes, shutdown), and `ai-relay-harness-pg.test.ts`: the M7-T10 calls with every
create through the relay, judged by the same rules (`test/ai-calls/judge.ts`). Calls with a
revise or cancel, and calls of quotes only, are skipped by rule and counted:
`[M7-T13] 101/101 correct, 0 silent wrong (13 skipped: 8 revise or cancel, 5 quote only)`.
Planted bugs caught: create before claim, PLACED when the totals differ, the draft left
waiting after PRICE_CHANGED, the relay skipping the size limit.
