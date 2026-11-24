# Customer order history and repeat — M5-T04

T04a shipped a046c1c (2026-11-08): history and a read-only preview. T04b1 implements
confirmed repeat events and durable terminal intent in9f8f4f7. T04b2 adds the
comparison screen and live browser acceptance recorded in M5-T04-verification.md.
No source order, customer, payment or kitchen job changes during preview.

## History

`GET /v1/customers/:id/orders` requires CUSTOMER_VIEW and a customer in the hub's
location. Shared phone numbers never merge histories. Submitted orders appear,
including clearly marked cancellations; drafts do not. The bounded response contains
order IDs/revisions, display numbers, dates, fulfillment status/type, item summaries
and integer-cent totals. It contains no customer notes, contact details or address.

Default page size is20, maximum50. The nextCursor contains createdAt and id; pass
both as beforeCreatedAt/beforeId on the next request. Sorting and cursor comparison
use the relational order creation timestamp and ID, descending. Cursor timestamps
retain PostgreSQL microseconds; do not parse/reformat them in the client. Snapshot
creation time can differ and must never be used as the cursor sort key. A null cursor
means there were no more matching rows when that page was read. Each page reads
current projections; this is not a frozen multi-page export.

## Repeat preview

`POST /v1/orders/:id/repeat-preview` takes `{ expectedRevision, sourceOrderId }`.
Staff need CUSTOMER_VIEW and ORDER_EDIT. The target must be an empty draft, without
existing discounts or declined complimentary choices, with the same attached
customer as the source. The source must be submitted, non-cancelled and contain
items. Foreign-location IDs and a different customer's source are not exposed.

The hub prepares fresh line IDs, preserving item/variant, quantity, modifiers,
split sections and line notes. Old coupons, manual approvals, combo membership and
declined free-item choices do not carry forward; notices make this explicit.
Customer/contact selection, order type and promised/scheduled time come from the
new draft. Previous payment status and kitchen state never carry over.

The existing pricing engine calculates against the latest published menu, current
hub time and target fulfillment context. The reply contains the previous quote,
current quote or structured pricing errors, per-line post-discount/pre-tax price
differences and total difference in integer cents. Removed/unavailable selections
remain visible and block repeat; they are never silently dropped or substituted.
New tax, fees and free items are computed under existing menu configuration (free items are counted, and since 2026-11-24 shown on the driver's receipt only).
This does not establish a new real pricing policy.

The preview hash binds source/target IDs and revisions, latest menu, prepared cart
and current quote. Confirmation rebuilds this preparation and validates the request
against it before writing an event. A preview alone is not authority to reuse an
old price. Hub access is required for preview; normal local cart entry still works
when the hub is unavailable. The preview endpoint writes nothing and is not placed
in the state-change replay cache.

## Evidence and remaining work

Isolated PostgreSQL/API tests cover permissions, customer/location boundaries,
shared phones, bounded pages, cancellations, timestamp ties and differing
projection/snapshot timestamps including microseconds; new prices and removed
discounts; split-pizza/note preservation; unchanged source and target; unavailable
modifiers; and stale/nonempty/wrong-customer targets. The cursor defect was
reproduced before correction. Independent review approved the corrected T04a.

## Confirmation and recovery (T04b1)

Confirm with one PreviousOrderRepeated event through the existing revise endpoint,
expectedRevision and Idempotency-Key. The event contains sourceOrderId,
sourceRevision, menuVersionId, previewHash and prepared cart. It cannot be mixed
with other events in the same request. The hub requires normal edit/CRM permissions,
rebuilds the preview, checks every field and rejects forged or stale intent with
REPEAT_PREVIEW_CHANGED. A changed target revision is the normal order conflict.
Prices in the stored snapshot come exclusively from that rebuilt hub quote.

The empty draft adopts the reviewed latest menu version; subsequent ordinary edits
stay pinned to that version as before. The event replaces its empty cart while
preserving selected customer/contact, fulfillment, DRAFT and UNPAID state. The source
is unchanged. Concurrent confirmations have one winner under the existing revision
lock; identical-key retries replay the same result without adding another event.

The terminal persists the repeat request/key and pending cart/revision together in
one IndexedDB transaction before attempting transmission. If storage fails, it
sends nothing. A reload restores both the meal and next expected revision, so a
later offline edit queues behind the repeat. An uncertain answer leaves that intent in the
normal durable outbox; the local cart can show the selections with pending pricing,
and replay uses the same body/key. A definite refusal removes the immediate pending
request and a changed preview asks for fresh review. A refusal during later outbox
drain follows existing stuck-order recovery; no dependent submit is sent past it.
Acknowledgement/removal also saves the hub-confirmed local order atomically when
the saved order ID/expected revision still match. A delayed reply cannot overwrite
a different open order or later queued changes. The drainer persists a matching
final hub snapshot before notifying the UI, closing the corresponding reload gap.
The first sender owns its persisted entry until that attempt completes; background
replay skips that order meanwhile. This prevents a late network failure from
resurrecting pending state after a concurrent acknowledgement. Ownership is only
in memory, so a reload can immediately recover the persisted request.

T04b2 shows history from the attached customer, with canceled orders labelled and
opaque cursor pagination. Repeat requires an empty confirmed draft. The comparison
shows previous/current totals, discounts, fees, tax, line differences, notes and
hub notices; structured unavailable-selection errors block confirmation. Confirm
uses the existing order client. Stale target/session replies are ignored; rejected
confirmations require a new preview. Explicit Edge/hub acceptance proves reload and
same-key retry after a real lost reply. No automatic submit, fire or payment follows.
