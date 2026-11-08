# Customer order history and repeat — M5-T04

T04a (2026-11-08) provides history and a read-only preview. T04b adds confirmed
repeat events, terminal recovery, the comparison screen and live browser acceptance.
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
New tax, fees and complimentary items are computed under existing menu configuration.
This does not establish a new real pricing policy.

The preview hash binds source/target IDs and revisions, latest menu, prepared cart
and current quote. T04b must rebuild this preparation and validate confirmation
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
reproduced before correction. Independent review is required before T04a ships.

T04b remains unfinished: confirm through order events with an idempotency key,
validate the latest preview at confirmation, show before/after prices and blockers,
and prove retry/reload behavior plus the actual screen against one clean dev hub.
