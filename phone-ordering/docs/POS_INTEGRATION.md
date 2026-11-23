# Cassidy's POS integration: working reference

Written 2026-11-16 from a full read of `mikehamm1321/cassidys-pos` at commit `e84ea54`
(branch `claude/optimistic-wright-thoqal`), updated 2026-11-19. This is the reference for the
hub adapter in this repo (the POS calls that task **M7-T09**). The POS repo is the authority:
when this file and the POS disagree, the POS wins, so re-check the files in §13 before
relying on a detail that matters.

**2026-11-23:** checked against POS `integration/2026-11` (`94090ee`) with a local hub and relay
(`scripts/dev_stack.sh`): the contract is unchanged except sold-out toppings (Q-80), now handled
(quote warnings reach the model and the read-back). With the hub stopped, the relay answers
`NOT_READY` / `AI_STORE_OFFLINE` 60 s after the hub's last heartbeat. See §9 rows 15 and 16.

**Status 2026-11-19:** steps P0 to P6 of §11 are built and tested (`POS_MODE=hub`, code in
`app/hub/`). Hub mode is the only mode. The relay (§2, POS task M7-T13) is built in the POS
repository and was run by hand with this backend: a scripted call went agent → ordering
service → hub and arrived as an AI phone draft at the quoted total; with the hub stopped the
caller was told nothing was placed. Not live: the relay is not deployed, no call with a real
model has been run in hub mode, and P7 remains.

## 1. Who owns what

The POS hub has a finished, tested API for a phone agent (POS tasks M7-T01 to T08, T10, T11
are done). This repo uses it as follows:

| Concern | Where it lives | Owner of truth |
|---|---|---|
| Menu, ids, aliases, 86 | `GET /v1/integrations/ai/menu-schema` | POS hub |
| Menu rules (sizes, required choices, splits) | hub quote + `clarifications` | POS hub |
| Prices, tax, free ranch | hub quote (`totalCents`, `complimentary`) | POS hub |
| Store hours / open now | `GET /v1/integrations/ai-orders/status` | POS hub |
| Staff check of each order | POS **AI orders** tab and start-screen banner | POS |
| Order record, kitchen ticket | hub order (channel `AI_PHONE`, a draft until staff send it) | POS hub |
| Telephony, voice, LLM, prompt, playbook | `app/voice/`, `app/agent/`, `app/hub/prompts.py`, `config/order_playbook_hub.md` | this repo |
| Call session, consent replay, kill switch, AI modes, transfer to a person | `app/service.py`, `app/orders/state.py` | this repo |
| Call monitoring, metrics, audit, "check the POS" list | dashboard | this repo |

Three POS rules this repo must never break:

1. **The hub is the only pricer** (POS ADR-0004). Never send a price, never read a caller a
   total that did not come from a hub quote. All hub money is **integer cents**.
2. **An AI order never reaches the kitchen by itself** (POS Q-41, default "always wait").
   It is a priced draft; a person opens it, checks it and sends it. The caller keeps
   hearing "sent to the team for confirmation".
3. **No card data**, ever, in a tool, a note or a transcript. Phone orders pay at pickup.

## 2. How the agent reaches the hub

The hub is a PC inside the shop. It listens on `127.0.0.1:4000` by default and POS
ADR-0015 says it is never reachable from the internet: the hub always calls out. This
repo's backend runs on Vercel and the worker on LiveKit Cloud.

**Decided 2026-11-16 (owner): a relay on the POS's hosted ordering service.** The ordering
service (`packages/ordering` in the POS repo) already holds the published menu and prices
with the same engine, and the hub pulls web orders from it. It now also answers the AI routes;
the hub claims AI orders as it claims web orders. Recorded in the POS repository as ADR-0018
and task M7-T13; built 2026-11-16, not deployed. A tunnel to the hub was rejected (ADR-0015:
it would put the shop's system of record on the internet).

The adapter takes `HUB_BASE_URL` and `HUB_API_KEY` and speaks the contract in §4. The relay
and a local development hub (`http://localhost:4000`) differ only in configuration.

## 3. Ids and vocabulary (tool fields → hub)

Hub ids are lowercase `^[a-z][a-z0-9_]{0,63}$` (`app/hub/models.py`, `HUB_ID`). **Never
hard-code the lists below in code**; read them from the menu schema. They are here so a cart
can be read and tests can be written.

| Tool field (`app/hub/tools.py`) | Hub | Notes |
|---|---|---|
| `item_id` | `itemId` | build-your-own is `pizza_cheese` |
| `size_id` | `variantId` | pizzas: `personal` `small` `medium` `large` `xlarge`; single-size items: `regular`; garlic twists: `small` `large` |
| pan crust | modifier `crust_pan` | pan is a crust choice, not a size |
| `options[].option_id` | `modifiers[].modifierId` | |
| `options[]` with `action: "REMOVE"` | `modifiers[]` with `action: "REMOVE"` | per-section removal is possible (inside a section's `modifiers`) |
| `section_items` | `sections { style, parts[] }` | every portion of the style needs a part; see §4.3 |
| `HALF.1` `HALF.2` | `LEFT` `RIGHT` | style `HALVES` |
| `THIRD.1..3` | `T1` `T2` `T3` | style `THIRDS` |
| `QUARTER.1..4` | `Q1` `Q2` `Q3` `Q4` | style `QUARTERS` |
| `instructions` (≤140) | line `note` (≤200) | |
| `order_instructions` | `fulfillment.note` | the hub prefixes "AI phone order for <name> · "; the whole must fit 500 or the call is refused (`AI_NOTE_TOO_LONG`), never cut |
| `no_ranch` | `cart.declinedComplimentary: ["ranch"]` | the hub computes the free ranch |
| `requested_time` `ASAP` / `HH:MM` | `scheduledAt` absent / ISO-8601 with offset | shop zone comes from the status answer (`timeZone`, `now`) |
| `customer.first_name`, `phone` | `caller.name` (≤60), `caller.phone` | see §7 for why the first name must be exact |
| tender | not sent | pay at pickup |
| `order_type` `PICKUP` | `fulfillment.type: "PICKUP"` | `DINE_IN` and `DELIVERY` are refused today (§9) |
| amounts | integer cents | convert only to speak (`app/hub/runtime.py` `money()`) |

Actions: `ADD` (default) `REMOVE` `LIGHT` `EXTRA` `DOUBLE` `SUBSTITUTE` `ON_SIDE`. Each
option in the schema lists the `actions` and `portions` it allows; send only those.

### Menu ids as of 2026-11-16 (POS fixture `packages/testing/src/menu/cassidys-menu.ts`)

- **Pizzas** (`kind: PIZZA`, choices `crust`, `sauce`, `cheese`, `toppings`):
  `pizza_cheese`, `pizza_combination`, `pizza_vegetarian_combo`, `pizza_all_meat`,
  `pizza_italian_delight`, `pizza_chicken_delight`, `pizza_veggie_delight`,
  `pizza_pesto_lovers`, `pizza_bacon_supreme`, `pizza_mexican_combo`, `pizza_bbq`,
  `pizza_hawaiian`, `pizza_strawberry` (large only), `pizza_pesto_chicken` (also needs
  `pc_bacon` or `pc_no_bacon`). Personal cannot be split.
- **Toppings:** `salami` `pepperoni` `sausage` `linguica` `ham` `bacon` `chorizo` `chicken`
  `mushroom` `bell_pepper` `garlic` `anchovies` `zucchini` `artichoke_hearts` `jalapeno`
  `black_olives` `pineapple` `tomatoes` `white_onion` `red_onion` `seasoning`;
  `strawberries` and `cream_cheese` are large only.
- **Crust:** `crust_regular` (default) `crust_pan`. **Sauce** (max 1): `light_sauce`
  `extra_sauce` `no_sauce` `pesto_sauce` `creamy_sauce` `bbq_sauce`. **Cheese** (max 1):
  `extra_cheese` `light_cheese` `no_cheese`.
- **Appetizers:** `wings_5`, `wings_10` (choice `wing_style`: `wings_regular` default,
  `wings_no_sauce`, `wings_sauce_on_side`), `garlic_bread` (optional `bread_add_cheese`),
  `garlic_twists` (`small`/`large`), `breadsticks`.
- **Salad:** `salad` (required dressing: `ranch_dressing` `thousand_island`
  `italian_dressing` `blue_cheese` `no_dressing`).
- **Sandwiches:** `sandwich_pastrami` `sandwich_salami` `sandwich_ham` `sandwich_turkey`
  `sandwich_combo` (required cheese `sw_american`/`sw_swiss`/`sw_no_cheese`; required side
  `side_chips`/`side_salad`; dressing **only** with `side_salad`; extras `sw_extra_cheese`
  `sw_onion` `sw_red_onion` `sw_jalapeno` `sw_add_*`; comes with `sw_lettuce` `sw_tomato`
  `sw_mayo` `sw_mustard`, removable). `sandwich_pizza` (up to three toppings).
- **Drinks:** `soda_16oz` (flavor `coke` `diet_coke` `sprite`), `soda_2l` (those plus
  `root_beer` `orange`), `fountain_soda` (dine in).
- **Sides:** `sd_ranch` `sd_chips` `sd_jalapenos` `sd_bbq_sauce` `sd_anchovies`.
- **Not on the hub menu** (so the agent cannot sell them): heart-shaped pizza, slices,
  fries, fried mushrooms, bottled water, coffee, milk, beer, wine, merchandise, salad bar.
- **Lunch specials and coupons exist on the hub but not for `AI_PHONE`** (§9).
- Prices as of 2026-11-16 (cents): cheese 719/1159/1679/2189/2669, topping
  95/180/250/310/370, specialty 1099/1879/2679/3429/4149, tax 9.75%. The hub menu's
  `menuStatus` is still `placeholder`: the schema's last rule then says not to promise
  prices. The agent calls every total an "estimate" while it is.

## 4. The hub contract

Base path `/v1`. Source of truth: POS `packages/contracts/src/ai.ts`,
`ai-transcript.ts`, `cart.ts`, `quote.ts`; routes in `apps/api/src/routes/ai-orders.ts`.
Every body is strict: **an unknown field (a price, a discount, a coupon) is a 400**.

### 4.1 Auth and errors

- Header `X-Api-Key: cpk_…`, scope `ai-orders`, bound to one location. Created on the hub
  with `pnpm hub:key create ai-orders "Phone agent"`; printed once. It goes straight into
  the host's secret store (Vercel env). Never in code, chat, a ticket or a terminal
  command. The POS pre-commit scan refuses anything shaped like one; do the same here.
- `GET /v1/integrations/whoami` answers the key's name, scope and prefix: use it as the
  startup check.
- Errors: `{ "error": { code, message, details?, path?, retryable, requestId } }`. Log
  `requestId`, never the key or the caller's phone.
- `401 INTEGRATION_KEY_REQUIRED` / `INTEGRATION_KEY_INVALID`, `403 INTEGRATION_SCOPE_DENIED`.

### 4.2 Routes

| Call | Purpose | Notes |
|---|---|---|
| `GET /integrations/ai/menu-schema` | The menu as the agent reads it | Open on the shop network (no key). ETag `"ai-menu-v1-<version>-<checksum>"`; send `If-None-Match`, expect 304. Cache in the backend, not per call. |
| `GET /integrations/ai-orders/status` | Is the shop taking phone orders now | `status` `OPEN`/`CLOSED`/`NOT_READY`, `acceptingOrders`, `message` (read it to the caller), `closesAt`, `opensAt`, `now`, `timeZone`, `retryAfterSeconds`. No answer at all = store offline. |
| `POST /integrations/ai-orders/quote` | Price a cart; stores nothing | Body `{ fulfillment, cart }`. **200 either way**: `ok: true` with totals and `menuVersionId`, or `ok: false` with `errors` and `clarifications`. |
| `POST /integrations/ai-orders` | Create the order | Body `{ externalOrderId, caller, fulfillment, cart }`. Header `Idempotency-Key` **equal to** `externalOrderId` (else `400 AI_ORDER_ID_MISMATCH`). 201 new; a retry within 24 hours replays that same 201. |
| `POST /integrations/ai-orders/:orderId/revise` | Replace the cart | Body `{ expectedRevision, fulfillment, cart }`; needs its own `Idempotency-Key`. Whole new cart: lines keeping their `lineId` (`ai-1`, `ai-2`… from the quote lines) are changed, lines without one are new, missing lines are removed. |
| `POST /integrations/ai-orders/:orderId/cancel` | Caller changed their mind | Body `{ expectedRevision, reason }` (reason ≤184 chars); own `Idempotency-Key`. |
| `POST /integrations/ai-orders/:orderId/transcript` | Redacted transcript after the call | Off by default: `403 AI_TRANSCRIPTS_OFF` is normal, not an error to retry. One per order. ≤1,000 lines, ≤40,000 chars, speakers `CALLER`/`AGENT`. |

Order answer (create, revise, cancel): `{ orderId, externalOrderId, revision, status,
menuVersionId, quote }` with `status` `WAITING_FOR_STAFF` | `SENT` | `CANCELLED`.

`externalOrderId`: `^[A-Za-z0-9._:-]{1,80}$`, unique per key. Use the call session id. One
call that places two orders needs two ids (suffix `-2`).

### 4.3 Cart shape

```json
{
  "fulfillment": { "type": "PICKUP", "scheduledAt": "2026-11-20T18:30:00-08:00", "note": "call on arrival" },
  "cart": {
    "declinedComplimentary": [],
    "lines": [
      { "itemId": "pizza_combination", "variantId": "large", "quantity": 1,
        "modifiers": [
          { "modifierId": "black_olives", "action": "REMOVE" },
          { "modifierId": "pepperoni", "action": "EXTRA", "portion": "RIGHT" },
          { "modifierId": "crust_pan" }
        ],
        "note": "well done" },
      { "itemId": "pizza_cheese", "variantId": "large",
        "sections": { "style": "HALVES", "parts": [
          { "portion": "LEFT",  "itemId": "pizza_hawaiian", "modifiers": [] },
          { "portion": "RIGHT", "itemId": "pizza_bbq", "modifiers": [ { "modifierId": "mushroom" } ] }
        ] } },
      { "itemId": "soda_2l", "variantId": "regular", "modifiers": [ { "modifierId": "root_beer" } ] }
    ]
  }
}
```

- Line: `lineId?` (≤64), `itemId`, `variantId`, `quantity` 1–99, `modifiers[]`,
  `sections?`, `note?` (≤200). No `combo` for AI orders.
- Modifier: `modifierId`, `action` (default `ADD`), `portion` (default `WHOLE`),
  `replacesModifierId` (with `SUBSTITUTE`, one of the option's `replacesOptionIds`),
  `quantity` 1–9.
- Split pizza: one part per portion of the style (2, 3 or 4), all in the line's size.
  Inside a part, a topping's portion is `WHOLE` (it means "this section"). Line-level
  `modifiers` on a split pizza cover the whole pizza. A section with no entry in
  `section_items` uses the line's `item_id`; `app/hub/cart.py` expands it into an explicit part.
- A topping on part of an **unsplit** pizza is a line modifier with `portion: "LEFT"`.
- The same topping on the same part is listed once (`EXTRA`/`DOUBLE` for more).
- Choosing any option in a choice replaces that choice's defaults. A choice with
  `requiresOptionIds` is asked only when the line has one of those options.
- Split pricing is the hub's: the dearest section prices the pizza (same rule the owner
  gave this repo). Do not recompute it.

### 4.4 A successful quote

`ok: true`, `menuVersionId`, `lines[]` (`lineId`, `itemName`, `variantName`, `quantity`,
`unitCents`, `extendedCents`, `kitchen { name, modifiers[{label, portion, action}], note }`),
`subtotalCents`, `discountCents`, `feeCents`, `taxCents`, `totalCents`, `explanation[]`
(plain sentences, good for read-back), `complimentary[]` (`label`, `quantity`, `declined`,
`reasons[]`: the free ranch), `warnings[]`.

### 4.5 Clarifications (a quote the hub cannot price)

One per error, same order: `{ code, message, path, lineId, ask, fix, keep?, options[≤6]{id,name} }`.

| `fix` | What to do with the caller's pick |
|---|---|
| `replace` | put the chosen `id` at `path` (item, size, option, portion or action) |
| `add` | add `{ modifierId: id }` to the line or section at `path` |
| `keep` | keep at most `keep` of the listed options at `path` |
| `none` | nothing to pick: read `ask`, change the order with the caller |

`ask` is a ready question in menu names. Every offered option has already passed the hub
validator. Return `ask` and the option **names** to the LLM; keep the ids in the tool
layer. Never guess: when the hub says ambiguous, ask.

Pricing error codes: `MENU_EMPTY` `ITEM_UNKNOWN` `ITEM_UNAVAILABLE` `ITEM_NOT_ON_CHANNEL`
`VARIANT_UNKNOWN` `MODIFIER_UNKNOWN` `MODIFIER_NOT_ALLOWED` `MODIFIER_UNAVAILABLE`
`REQUIRED_GROUP_MISSING` `GROUP_NOT_APPLICABLE` `MAX_SELECTIONS_EXCEEDED` `INVALID_PORTION`
`INVALID_ACTION` `SECTIONS_INVALID` `STORE_CLOSED` `QUANTITY_INVALID` (plus coupon, combo
and delivery codes an AI cart cannot reach).

### 4.6 Status codes to handle

| Answer | Meaning | What the agent does |
|---|---|---|
| 201 / 200 with `WAITING_FOR_STAFF` | The order is with the shop | "Sent to the team for confirmation." Only now. |
| quote `ok: false`; `422 ORDER_NOT_PRICEABLE` on create/revise (`error.details` has `errors` + `clarifications`) | Cart needs a fix; nothing stored | Ask the caller; retry under the **same** call id |
| `422 ITEM_UNAVAILABLE` at send time | 86'd since the call started | Tell the caller, offer something else |
| `422 AI_ORDER_TOO_LARGE` | Over 30 items or $300 (POS Q-46) | Transfer to a person; nothing stored |
| `422 AI_FULFILLMENT_NOT_SUPPORTED` | Not pickup | Transfer, or offer carryout (§9) |
| `429 AI_RATE_LIMITED` + `Retry-After` | Over 20 creates or 120 quotes a minute **per key, all calls together** | Wait and retry; never drop the order |
| `400 AI_NOTE_TOO_LONG`, `400 AI_ORDER_ID_MISMATCH`, `400 VALIDATION_FAILED` (unknown field, bad phone, empty cart) | Adapter bug | Fix the code; transfer the caller |
| `422 IDEMPOTENCY_KEY_REUSED`, `409 AI_ORDER_CHANGED` | Same id, different body | Adapter bug or a second order in one call: use a new id |
| `409 IDEMPOTENCY_IN_PROGRESS` (retryable) | First attempt still running | Retry shortly with the same key |
| `409 ORDER_REVISION_CONFLICT` on revise/cancel | `expectedRevision` is stale | Adapter bug, or staff changed it: treat as below |
| `409 AI_ORDER_SENT` / `AI_ORDER_IN_REVIEW` / `AI_ORDER_CANCELLED` on revise/cancel | Staff already have it | "The team has your order; I'll connect you" → transfer |
| `404` on revise/cancel | Not this key's order | Adapter bug |
| `503 ORDERS_UNAVAILABLE` / `MENU_NOT_PUBLISHED` (retryable); status `NOT_READY` | Hub starting up | Retry briefly, then fail closed |
| Timeout / no answer | Store offline | Retry create with the **same** `Idempotency-Key` (safe); then fail closed: transfer |

Idempotency facts: within 24 hours a retry replays the first answer. After that the order
id (derived from key + call id) still names the same order. A refused cart stores nothing.

## 5. How a call maps onto the hub

The 13 tool names and the consent flow are the agent's; the hub stands behind them.

| Moment | Tool | Hub work |
|---|---|---|
| Call starts | `POST /api/sessions` | `GET status`. Not accepting → read `message`, take no order. No answer → existing fail-closed transfer. |
| Caller names things | `find_menu_candidates`, `get_valid_options` | Answer from the cached menu schema (names + `aliases`, per-item choices, `available`). Compare names the hub's way: drop accents and apostrophes, "&" = "and", ignore case and punctuation, collapse spaces. |
| Build the order | `add_item`, `update_item`, `remove_item` | Change the local draft, then `quote`. Turn `clarifications` into the tool result (`ask` + option names). Mind the 120 quotes a minute shared by every live call: one quote per change, no polling. |
| Details | `set_customer`, `set_fulfillment` | Local. Phone and name read-back stay as they are. |
| Read-back | `validate_order` | `quote`; build `replay_text` from the quote's line names, kitchen modifiers, `complimentary` and `totalCents`. Hash the cart, caller, fulfillment, `totalCents` and `menuVersionId` into `replay_token`. |
| Price question | `get_price_quote` | The last hub quote. Say only its numbers. |
| Caller says yes | `submit_for_review` | Replay token and consent check, then `POST /integrations/ai-orders`. Store `orderId`, `revision`. If the total differs from the one read back (menu republished mid-call), do not confirm: re-read and ask again. |
| After submitting | locked (`scenarios/hub/36_locked_after_submit.yaml`) | Later phase: `revise` / `cancel` while `WAITING_FOR_STAFF`. |
| Hang-up before yes | `abandoned` | Nothing is sent to the hub. The hub has no "abandoned"; it stays a record here. |
| Call ends | `end_session` | `POST …/transcript` only if this repo keeps transcripts (`STORE_TRANSCRIPTS`, off; California notice not approved). |
| `submit_to_pos` | always disabled | Stays disabled: there is no path that skips the staff tap. |
| `get_order_status` | `customer_message()` | `WAITING_FOR_STAFF` → "sent to the team for confirmation". Never "confirmed" from this side. |

Local state machine: `draft` → `customer_confirmed` → **`pending_review` = created on the
hub (`WAITING_FOR_STAFF`)**. Side exits: `pos_uncertain` (the hub may hold it; staff check),
`abandoned`, `transferred`. The hub's own `SENT` / `CANCELLED` can be shown on the dashboard
once there is a route to read it back (§9, gap 12).

Checks to keep here (the hub does not do them): the typed tools and `extra="forbid"`,
consent token, text and byte limits, prompt-injection handling, per-session rate limit,
kill switch, AI modes, transfer loop guard. No local menu or price rules: a second copy
could disagree with the hub.

Shadow and test callers (`SHADOW`, simulations, `AI_MODE=test_only`) must **not** create
orders on the live hub: point them at a development hub, or stop before create.

### What happens when the create goes wrong (built; reviewed 2026-11-16)

| At submit | The caller hears | Local order | Why |
|---|---|---|---|
| Hub unreachable **before** the create (quote, status) | "can't place the order", transfer | stays a draft, then `abandoned` | Nothing was sent: that is known |
| The create gets **no answer** (timeout, 5xx, still "in progress") | "I wasn't able to confirm that the shop received your order", transfer | `pos_uncertain`, locked, `hub.status = UNKNOWN`, `hub.external_id` kept | The hub may hold it. Never "nothing was placed", never "sent". Staff look for it on the POS |
| The create answers, but the order is not what was read back (other total, not waiting for staff, unreadable) | same, transfer | `pos_uncertain`, locked, hub order id kept, `mismatch` | The hub has an order the caller did not agree to |
| The hub refuses (cannot price, too large) | fix it with the caller, or transfer | stays a draft | The hub stored nothing; the same call id may be used again |
| Shop closed since the call began | the hub's own message | stays a draft | Status is asked again just before the create |

After a create was attempted the order is locked, so the same call id never goes out again
with a different cart (the hub would refuse it as a reused key and keep the old cart).

A pickup time that has already passed is refused when the caller gives it; it is never moved
to tomorrow. Each hub request waits at most about 8 seconds (two tries of 4 seconds); a
submit makes three requests, so the slowest successful submit is bounded by that, and a dead
hub is noticed on the first.

### Through the relay (POS task M7-T13, built 2026-11-16)

The hosted ordering service answers the hub's own AI routes to the agent, so only
`HUB_BASE_URL` and `HUB_API_KEY` change (the key is the ordering service's agent key, not a
hub `cpk_` key). The menu schema needs the key there. Revise, cancel and transcript are not
offered through it yet (501). Three answers exist only there, and the adapter handles each:

| Answer | Meaning | The caller hears | Local order |
|---|---|---|---|
| `409 AI_ORDER_NOT_PLACED` | The shop's hub did not take the order in time and it was withdrawn | "can't place the order", transfer | stays a draft (nothing was placed: certain) |
| `503 AI_STORE_OFFLINE` | The hub is silent or phone orders are paused; nothing stored (quote and create) | same | stays a draft |
| `504 AI_ORDER_UNCONFIRMED` | The hub claimed the order and has not answered yet | "wasn't able to confirm", transfer | `pos_uncertain`, locked |
| `409 AI_ORDER_PRICE_CHANGED` | The hub's own price differs from the one read back | a new read-back | stays a draft |

A create waits on the ordering service for the hub (up to 8 seconds), so it has its own
limit, `HUB_CREATE_TIMEOUT_SECONDS` (default 10); the quick calls keep `HUB_TIMEOUT_SECONDS`.
With its one retry a submit can take about 20 seconds, so:

- the voice worker waits 25 seconds for `submit_for_review` only
  (`app/voice/backend_client.py`, `SLOW_TOOL_TIMEOUT_SECONDS`); every other tool keeps 8;
- **before hosting:** the backend's host must allow a request that long. Check the function
  time limit on Vercel for the plan in use and set it to 30 seconds or more; a shorter limit
  cuts the submit off while the order may already be at the shop.

Other things to know about the relay:

- A sold-out item or a closed shop at create is answered exactly as the hub's own route does
  (422 `ORDER_NOT_PRICEABLE` with clarifications); there is no separate code to handle.
- Phone orders do not follow the website's on/off setting: a hub with `ONLINE_ORDERING=paused`
  and `AI_ORDERS_VIA_ORDERING_SERVICE=on` still takes them. A manager's pause and a closed
  business day stop both, and the status then says `NOT_READY`.
- The status now follows the last-order times: "We're open. We take orders until 9:50 PM.",
  and from then until 4 am `CLOSED` with "We've stopped taking orders for tonight. …".

## 6. Configuration

```
POS_MODE=hub                 # the only mode
HUB_BASE_URL=                # http://localhost:4000 in dev; the relay URL when hosted
HUB_API_KEY=                 # cpk_… (or the relay's agent key), secret store only
HUB_TIMEOUT_SECONDS=4        # a caller is waiting; keep it short
HUB_CREATE_TIMEOUT_SECONDS=10  # a create through the ordering service waits there for the hub
HUB_TEST_ORDERS=false        # true only against a development hub
```

`pos_mode` can only be switched to `hub` once the URL and key are set. With `HUB_TEST_ORDERS`
off, a test, shadow or simulated call goes through the whole flow (hub quotes included) but
stops before the create: nothing reaches the shop.

Hub mode is the only order path in this repo. Until P7 passes and the owner switches the
shop over, keep `AI_MODE=test_only` on any backend that points at a hub.

## 7. What staff see on the POS

- Start screen: "N AI phone order(s) waiting for a check" → **Open AI orders**; an **AI
  orders** tab on the board. The POS re-checks on every order event and every 15 seconds.
- The ticket note reads "AI phone order for Dana · <agent note>". The caller's phone is
  shown on a private card only, never printed.
- **Customer matching:** the hub attaches a customer only when exactly one customer has
  the phone **and** the first name the caller gave is a whole word of that customer's
  name. So send the first name as spoken ("Dana", not "D" or "Dana S."), and the phone the
  caller confirmed. The agent's answer never contains customer data, and the agent must
  not claim to recognise a caller.
- An allergy word in a note (allergy, gluten, peanut, nuts, shellfish…) shows staff a
  warning: put allergies in the note in plain words.
- Once staff change anything, the agent can no longer revise or cancel.
- Back office **AI calls** tab compares what the agent wrote with what staff sent
  (`ACCEPTED_UNCHANGED`, `ACCEPTED_CHANGED`, `REJECTED`, `CANCELLED_BY_CALLER`). That is
  the accuracy measure for go-live; it replaces "staff edits per order" here.

## 8. Running a hub locally to build against

In a checkout of `cassidys-pos` (Node, pnpm, PostgreSQL; full steps in its
`docs/runbooks/try-it.md`):

```bash
pnpm install
```

```bash
pnpm db:migrate
```

```bash
pnpm --filter @cassidys/app-api dev
```

```bash
pnpm hub:key create ai-orders "Test agent"
```

The hub is then on `http://localhost:4000` (`/v1/health` answers `"status":"ok"`, the POS
screen is at `/pos/`). Revoke the test key afterwards (`pnpm hub:key list`, `pnpm hub:key
revoke <id>`). The development menu has no hours, so the status is always `OPEN` there.

Tests in this repo need no hub: real answers are recorded as JSON in `tests/fixtures/hub/`
(menu schema, quotes, each clarification kind, each error in §4.6) and served by a fake hub.
Re-record them against a development hub after the POS contract changes:

```bash
HUB_BASE_URL=http://localhost:4000 HUB_API_KEY=... .venv/bin/python scripts/record_hub_fixtures.py
```

The hub needs Node 26 or newer.

## 9. Gaps: what the hub cannot do yet

Each is a POS-repo change or an owner decision. Do not work around them here.

| # | Gap | Effect on the agent now | Belongs to |
|---|---|---|---|
| 1 | Reachability (§2): the relay is built, not deployed | Cannot go live | POS (deploy M7-T13) |
| 2 | **Dine in** is refused (`AI_FULFILLMENT_NOT_SUPPORTED`) | The greeting offers carryout only; dine in gets carryout or a person | POS (small), if the owner wants dine in by phone |
| 3 | **Delivery** is refused (address handling not built for AI) | Offer carryout or a person | POS M7-T06 remainder |
| 4 | Lunch specials are `COUNTER`/`PHONE` only; coupons and discounts are refused for AI | Cannot sell a lunch special at its price; transfer if asked | owner (channel list), POS Q-05 |
| 5 | No "pause phone orders" switch on the POS (Q-42) | This repo's kill switch is the only pause | owner |
| 6 | Store hours are placeholders (Q-27) | Status reads hours aloud once they exist; `OPEN` always until then | owner |
| 7 | Menu `placeholder` status | Prices stay "estimates" | owner (Q-26…Q-30) |
| 8 | Pay-by-link for phone orders (M7-T07) | Pay at pickup only | blocked on Echelon (Q-57) |
| 9 | Per-IP limits on failed key checks | Required before the hub or relay is exposed | POS |
| 10 | Caller-ID screen pop (M5-T06c) | Optional extra: the phone stack could feed the hub's incoming-call inbox; today that route exists only outside production | POS, Q-12 |
| 11 | Hub limits (30 items, $300) vs this repo's (10 per line, 15 lines) | Keep the stricter of each; transfer above | — |
| 12 | No route for the agent to read an order's status later | The dashboard cannot show "sent to the kitchen" | POS (small: `GET /integrations/ai-orders/:id`) |
| 13 | The AI menu lists LIGHT and ON_SIDE for every option (crusts, soda flavours); no alias is filled in, so Spanish words find nothing | The agent must translate itself; odd questions such as "Coke goes on the whole pizza" | POS menu data and `buildAiMenu` |
| 14 | Some hub questions do not help the caller: a personal pizza "can't be split" (does not say a larger size can), a one-choice question for a size, removing a topping that is not on the pizza | The agent may ask a confusing question | POS `clarifyForAgent` |
| 15 | The relay notices a silent hub only 60 s after its last heartbeat (POS local-first rule; `packages/ordering` `hubSilentAfterMs`, tested in `ai-guard.test.ts`) | Inside those 60 s a call is taken as usual and the submit waits 8 s, then the caller is told nothing was placed and transferred. After them, a new call hears "We can't take phone orders right now. Please call back in a few minutes." (checked 2026-11-23) | — (owner: whether a hub outage should transfer callers to staff instead of "call back") |
| 16 | A sold-out topping left off a specialty pizza (Q-80) does not lower the price | The agent tells the caller (quote warnings, read-back) but the total is unchanged | owner (pricing) |

POS question **Q-12** ("current agent stack and repo location") is still marked open in
the POS repo. The answer is this repo: Claude + LiveKit Cloud + Twilio, backend on Vercel
with Neon, orders sent to the hub through the relay (`POS_MODE=hub`).

## 10. Decisions needed from the owner

1. Dine in by phone: enable it on the hub, or keep carryout only (today's greeting).
2. The exact greeting wording (`hub_greeting`, a draft until approved).
3. Whether call transcripts are kept (needs the California notice first).
4. Lunch specials and any coupon by phone.
5. When to switch: AI orders into the new POS only at or after the POS cutover, or in the
   POS shadow period too.

Decided: the route to the hub is the relay (§2, 2026-11-16).

## 11. Build plan for this repo

Each step ends with `bash scripts/check.sh` green. Test first; never loosen a scenario to pass.

| # | Step | Done when |
|---|---|---|
| P0 | Fixtures recorded from a development hub (`scripts/record_hub_fixtures.py` → `tests/fixtures/hub/`), fake hub (`tests/hub_fake.py`) | **Done** |
| P1 | `app/hub/client.py`: typed client, ETag menu cache, retry rules of §4.6, masked logging | **Done** (52 tests) |
| P2 | `app/hub/menu.py`: schema → lookups and the menu card for the prompt | **Done** (33 tests) |
| P3 | `app/hub/cart.py`: draft → hub cart, read-back and token from the quote, clarifications as questions | **Done** (53 tests, carts equal to the recorded requests) |
| P4 | `app/hub/runtime.py`, `app/hub/tools.py` and hooks in `app/service.py`: the call flow in hub mode | **Done** (25 tests; six planted bugs caught; one full call run against a real development hub: the order arrived as an `AI_PHONE` draft) |
| P5 | Prompt and scripted calls: `config/order_playbook_hub.md` (carryout only, choices as options, questions asked back), a carryout greeting (`hub_greeting`, a draft until the owner approves the wording), and 51 scripted hub calls in `scenarios/hub/` replayed from recordings of a real hub (`scenarios/hub/README.md` says how to re-record) | **Built**, in `scripts/check.sh`. The scenarios found two backend faults, both fixed. **Not done:** a call with a real model or real speech in hub mode (no model or LiveKit keys where this was built): run `scenarios/livekit/core.yaml` and a few live text calls before any real caller |
| P6 | Dashboard: hub orders show the POS's lines and total and one plain state (on the POS; may or may not be on the POS; differs from the read-back; test call; hung up); menu and price screens point to the POS back office | **Built**, looked at in a browser at tablet and phone size. Known limit: an order stays "on the POS, waiting" after staff send it, because the hub offers the agent no way to read an order's status back (a POS gap) |
| P7 | Staging: hosted agent → relay or development hub, test key, test calls; the POS shows the banner and the ticket | POS go-live checklist "AI phone orders" items; POS M7-T09 can be ticked |
| P8 | Later: revise/cancel after submit, transcripts, delivery, dine in, as §9 closes | — |

Acceptance bar (POS M7 exit): correct tickets for common and complex orders, ambiguous
requests never silently finalized, supervised live calls before unattended use. The hub's
own harness scores ≥95% correct and **zero** silent wrong orders; hold the agent to the
same on real speech.

When P7 passes, update the POS repo too: tick M7-T09 in `docs/PROGRESS.md`, answer Q-12 in
`docs/OPEN_QUESTIONS.md`.

## 12. Things that are easy to get wrong

- Reading a total from anywhere but the last hub quote, even "just for the read-back".
- Sending `price`, `discount`, `couponCodes`, `tender`, `deliveryZoneId` or `tableNumber`:
  strict schemas refuse the whole request.
- A different `Idempotency-Key` on a retry of create: makes the retry fail
  (`AI_ORDER_ID_MISMATCH`) instead of replaying.
- Treating a quote's HTTP 200 as success without checking `ok`.
- Telling the caller the order is placed before a 200/201 with `WAITING_FOR_STAFF`.
- Cutting a long note to fit. The hub refuses long notes on purpose (a cut could drop an
  allergy); ask the caller to shorten, or transfer.
- Hard-coding menu ids or prices. The owner edits the menu in the POS admin; the schema's
  ETag changes and the agent must follow.
- Using the quote budget carelessly: 120 a minute is shared by all concurrent calls.
- Putting the phone number in a note: it would print on a kitchen ticket. A note with 7 or more
  digits in a row (spaces, dashes, dots, slashes, parentheses ignored) is refused with
  `note_has_number` (`app/orders/checks.py`); a first name with a digit with `invalid_name`.
- Simulated callers creating orders on the shop's hub.

## 13. Where to look in the POS repo

| Need | File |
|---|---|
| The AI integration spec (read first) | `docs/specifications/AI_ORDERS.md` |
| Request and answer schemas | `packages/contracts/src/ai.ts`, `ai-transcript.ts`, `cart.ts`, `quote.ts`, `menu.ts` |
| Route behaviour and error codes | `apps/api/src/routes/ai-orders.ts`, `ai-transcripts.ts`, `apps/api/src/idempotency/plugin.ts` |
| Menu schema builder and the agent rules it emits | `packages/pricing/src/ai-menu.ts` |
| Name matching, clarifications, store status | `packages/pricing/src/spoken-names.ts`, `clarify.ts`, `store-status.ts` |
| 110 scripted calls with hand-written tickets | `apps/api/test/ai-calls/scenarios.ts` |
| The real menu and ids | `packages/testing/src/menu/cassidys-menu.ts` |
| How online orders cross to the hub (model for the relay) | `docs/decisions/ADR-0015-online-ordering-service.md`, `docs/specifications/ONLINE_ORDERING.md`, `packages/ordering/src/app.ts`, `apps/api/src/online/intake.ts` |
| Owner decisions | `docs/OPEN_QUESTIONS.md` Q-12, Q-27, Q-41, Q-42, Q-46, Q-63 |
| Task state | `docs/PROGRESS.md` (M7 block), `docs/GO_LIVE_CHECKLIST.md` ("AI phone orders") |
| Caller-ID inbox | `docs/specifications/CALLER_ID.md` |
| Domain rules in short | `.agents/skills/pizza-pos-domain`, `local-first-pos`, `pos-testing` |
