# Customer privacy: what the hub keeps, for how long, export and erasure (M10-T08)

BLUEPRINT §14.3: collect little, keep it only as long as needed, and answer a customer who
asks for their data or asks to be forgotten, as if CCPA-style rights apply. Whether they
legally apply to Cassidy's is for the owner's accountant or attorney (Q-52); this note
records the controls, not legal advice. Design: ADR-0013.

## Where customer data lives (hub)

| Data | Where | Linked by | Erase does | Retention default |
|---|---|---|---|---|
| Name, private notes | `customers` | id | delete | kept until erased (owner, Q-52) |
| Phones | `customer_contacts` | customer_id | delete | with the profile |
| Addresses, delivery instructions | `customer_addresses` | customer_id | delete | with the profile |
| VIP / no-delivery flags | `customer_preferences` | customer_id | delete | with the profile |
| Name, phone, address, map position, order note, item notes, as used on an order | `order_revisions.snapshot`, `order_events.payload`, `production_events.payload` (append-only), `delivery_run_stops.resolved_snapshot` | order → customer id | redact (ADR-0013) | kept with the order: sales records are kept indefinitely (owner, Q-52) |
| A web or AI customer's typed name and note in the order note ("WEB ORDER · NOT PAID… · quoted $x · for <name> · note: <typed>", "AI phone order for <name> · <agent note>") and their item notes | the same history tables, plus `order_lines`, `production_items.kitchen`, `print_jobs.document` | order → `ai_order_requests` | removed with the order's other personal data | removed by the sweep with the caller's details (90 days, once the order is closed); the shop's own words stay |
| Item notes, current copy | `order_lines.note` and `.kitchen`, `production_items.kitchen` | order | removed | as above for web and AI orders |
| Link from an order | `orders.customer_id` | customer id | cleared | — |
| Stored ticket copies (order note, item notes; AI caller first name) | `print_jobs.document` | ticket → order | replaced by a "cleared" stub | the sweep clears them for web and AI orders too |
| AI or web caller name, phone and typed delivery address (the phone stored as +1…) | `ai_order_requests` | order, phone | cleared; their AI and web orders without a customer are redacted too | 90 days, then cleared together with the typed text above; kept while the order is still open |
| AI call transcripts (already redacted) | `ai_transcripts` | order → `ai_order_requests` | deleted with the caller's details | 30 days by default (setting, at most 90); deleted with the caller's details |
| Order texts: the number a web customer gave and the text itself (the order's number, the amount, the shop's name and phone; never a name, an address or what was ordered) | `customer_messages` | phone, order | number and text cleared; one not sent yet is never sent | 30 days, then deleted |
| Caller-ID log | `incoming_calls.caller` | phone | deleted (matching phones) | 90 days |
| Map lookups for an address | `geocode_cache` | hash of the address | deleted (the profile's addresses) | stale lookups deleted once no customer has the address (a stale one is the offline fallback) |
| Answers kept for safe retries | `idempotency_keys.response_body` | order | the ones naming the customer deleted | deleted after expiry (24 h) |
| Audit trail | `audit_logs` | customer id only (no names or numbers) | kept | kept |
| Backups | `backups/*.dump`, off-site copies | — | re-applied after a restore (`privacy_erasures`) | 288 local, 30 off-site |
| Hub logs | log files | — | — | customer, caller, phone, address, note, notes and instructions keys are redacted before writing |

Not on the hub: a terminal's unsent customer save or open order (browser storage) until it
is sent; paper tickets.

Not covered by erasure (free text staff type): reasons for a delivery failure, a reprint or a
cancellation. Item notes are removed with the rest of the customer's orders (2026111020). An AI
or web order's note keeps the caller's name and typed note until the retention sweep or the
customer's erasure, whichever comes first. A ticket still waiting to print keeps its copy
(erasure is refused and the sweep waits while the order is open, so this is rare).

## Export (owner or manager)

Admin → Customers → the customer → **Download their data**: one JSON file with the profile, phones,
addresses and flags, every order linked to them (number, business date, status, total and
the personal fields recorded on it, including the order note and item notes), caller-ID and
AI-call records with their numbers and a web customer's typed address, the redacted AI call
transcripts kept for them, loyalty, and order texts. Transcripts and order texts are matched
exactly as erasure matches them: on the customer's own orders or to their numbers.
Logged in the audit trail (who, when; not the content).

## Erase (owner or manager)

Admin → Customers → the customer → **Erase customer**, with a reason. Refused while any order
they appear on is in progress, unpaid or disputed (those orders are locked while it runs). An
order that changed customer keeps the other customer's details; only what carries this customer
is redacted. Then, in one transaction: their orders' history
reads "Erased customer" without phone, address, map position, order note or item notes (lines,
prices, payments and kitchen records otherwise unchanged); the profile, phones, addresses and flags are
deleted; matching caller-ID and AI-call details and their map lookups go; stored ticket
copies are cleared; the erasure is recorded without personal data (`privacy_erasures`, the
audit log, and a copy outside the database). After a restore the hub re-applies the
recorded erasures.

## Addresses sent to Mapbox (ADR-0016, wave 12)

Mapbox is a company outside the shop. It is used only when the hub's `.env` holds a Mapbox
token; without one nothing below happens.

| What is sent | When | By | Kept by the hub |
|---|---|---|---|
| The street text a cashier has typed so far (4 to 200 characters), the shop's own position and "US" | while typing in the street box, after a pause, at most 60 times a minute per terminal | the hub (`POST /v1/address-suggestions`); a terminal never asks Mapbox itself | nothing: no row, no replay record, no log line; the answer is shown and dropped |
| A saved address: street, city, state, ZIP, "US" (never the unit) | once per distinct address, when a delivery is checked or the address is located, **only if** `MAPBOX_STORED_LOOKUPS=on` (off by default, Q-68) | the hub, as a permanent lookup (the only kind Mapbox allows to be stored) | the position, in `geocode_cache` under a hash of the address and with the order's delivery record (rows above) |
| Map pictures for the area on screen, and Mapbox's own count of map use (no customer data) | while a POS screen shows the map | the terminal's browser, with the shop's public map token | nothing |

Never sent: a customer's name, phone, notes, delivery instructions, order contents or any
internal id. The browser asks Mapbox only for map pictures of an area; the pins are drawn on
the terminal from what the hub already holds and are not sent. Like any website, Mapbox sees
the internet address the requests come from. How long Mapbox keeps requests is governed by
its privacy policy and the owner's account; this document gives no number of days. Erasing a
customer removes their positions from the hub as before; it cannot reach into Mapbox.

## Order texts (M8-T07, M8-T07b)

A web customer may tick "Text me when the shop accepts or cancels my order" for one order. Rules, all
enforced on the hub (the online intake and `CustomerMessages.enqueue`), whatever the website
sent:

- **Only by the customer's own tick, for that order.** The box is never ticked for them and is
  shown only while the shop can send a text. No tick, no row. There is no list to opt in to and
  nothing is ever sent about anything but that order (no marketing, no reminders).
- **Only while the shop has texts switched on** (`locations.settings.customerMessages.enabled`,
  off by default) **and a provider is configured.** The owner chose Twilio (Q-65,
  2026-11-11) and the hub's Twilio provider is built (`apps/api/src/messages/twilio-provider.ts`).
  But nothing is sent until the owner has done all of this: opened a Twilio account, registered
  the shop for US business texting, put the Twilio settings in the hub's own `.env`
  (`CUSTOMER_MESSAGES_PROVIDER=twilio` and the `TWILIO_*` lines), and switched order texts on
  for the shop. A production hub with no provider setting has none, so it queues and sends
  nothing. The steps are in `docs/runbooks/order-texts-setup.md`. Texts cost money (H-SPEND).
- **Only for what a person at the shop decided.** Anyone can type any number on the website,
  so a text goes out only after a person at the shop accepted the order (sent it to the
  kitchen) or cancelled it. Nothing is texted for a refusal the hub makes by itself (not
  confirmed in time, a price that changed, an item not available, delivery off, the shop
  closed) or for an order that never reached the shop's screen.
- **At most 3 texts a day to one number:** in any 24 hours, per shop, counting every text
  queued to that number, sent or not. A fourth is not queued (`PHONE_DAILY_LIMIT`).
- **Only to a US number in +1 form** (the form is checked, not whether it is a mobile; a
  landline simply does not receive it), one text per order and kind, dropped if it could
  not be sent within 15 minutes.
- **After the answer.** The text is queued only once the ordering service has taken the shop's
  answer, so it never says what the customer's page does not. If the hub stops between
  giving the website its answer and queueing the text, that text is lost (never queued); the
  order page still shows the answer.
- The number is never logged: the intake and the sender log ids, kinds, counts and error codes.
- The ordering service keeps the tick with the order (deleted with it, 24 hours after the
  order closed) and only while the hub says it can text; otherwise it drops the tick.
- The website keeps the tick on the phone only inside a press the shop has not answered yet,
  with the name and number already kept there, and removes it with them.

### What Twilio receives, what the hub keeps

Twilio is a company outside the shop. Once texts are on, it receives, for each text:

- the customer's phone number, and
- the text itself: plain words, no links, at most 160 characters. It holds the shop's name,
  the order's number, the amount and what to pay and where (at pickup or to the driver), a
  time for an order for later, and the shop's phone number in the "could not take your
  order" text. Never a name, an address or what was ordered
  (`packages/domain/src/messages/index.ts`).

Nothing else is sent: no customer name, no order id, no repeat-guard key. Twilio's answer is
read only for its message id and a numeric error code. Its error text is thrown away, because it can
quote the number. The key secret and the number are never logged.

Twilio's own retention of message content is governed by the owner's Twilio account settings.
The hub does not control it and cannot erase anything there. The owner should check those
settings in the Twilio console. This document gives no number of days for Twilio.

What the hub keeps (table above, `customer_messages`):

- The row holds the number, the text, its status and Twilio's message id or a short error code.
- **30 days after it was queued** the retention sweep deletes the row, whatever became of it
  (`CUSTOMER_MESSAGE_RETENTION_DAYS`).
- **Erasing a customer** clears the number and the text of every row to their numbers or on
  their orders. One not sent yet is never sent (marked failed, code `ERASED`). The row stays,
  without personal data, so the order is not texted twice. Erased texts do not come back from
  Twilio's side either way: see above.
- The customer's data export lists their texts, with number and text: those to their numbers
  and those on their own orders (the same rows erasure clears).

**A text is never sent twice.** If Twilio does not give a full answer within 15 seconds (a
timeout, a dropped connection, or an answer that stops halfway), nobody knows whether it
took the text, so the hub does not try again and records `TWILIO_TIMEOUT_OUTCOME_UNKNOWN` or
`TWILIO_NETWORK_OUTCOME_UNKNOWN`. The same holds when the hub's own 20-second limit on a send
runs out, and when the hub stops in the middle of a send: the unfinished row is marked failed
with `OUTCOME_UNKNOWN` two minutes later and is never sent. The customer may get no text;
their order page still shows the answer. Only texts Twilio plainly refused for a busy moment
(rate limit, server error) are tried again, up to the 15 minutes.

## Retention sweep

The hub runs the sweep daily (and on demand: `pnpm privacy:sweep`). Periods are settings,
defaults above; changing them is the owner's call (Q-52). The sweep never changes an order's
lines, prices, status or payments, nor anything financial.

When it clears an AI or web caller's details, it removes what that customer typed into the
order in the same transaction, the way erasure does (the append-only guard accepts exactly
this second redacted form, `privacy_redact_typed_text_json`): the order note keeps only the
shop's own words ("WEB ORDER · NOT PAID: pays at pickup · quoted $12.34", or "AI phone
order"; any other note on such an order goes), every item note goes, and stored ticket copies
are cleared. An order still open (in progress, unpaid or disputed, as erasure counts it) is
left with its caller's details until a later run finds it closed: clearing the details first
would leave the typed text where neither erasure nor the sweep could find it again.

Staff planning notes (staff data, not customer data, so not part of customer export or
erasure): the free-text note on a planned shift (`planned_shifts.note`) and on a time-off
entry (`employee_unavailability.note`, which may hold a health reason) is cleared 90 days
after the shift or the time off ended, in the shop's local time (`planningNoteRetentionDays`).
The rows stay as the schedule's history; weekly unavailability never ends, so it keeps its
note. The plan's change log (`shift_plan_edits`, append-only) still holds a copy of each note
in its before and after records; the sweep does not touch it.

**Shift plan change log.** `shift_plan_edits` is append-only and kept for good. It records who changed which shift or time off and when, and that a note was there (`[note]`), never the note's words.
