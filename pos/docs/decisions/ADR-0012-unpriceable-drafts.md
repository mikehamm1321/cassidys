# ADR-0012: Unpriceable drafts retain failed hub quotes

- **Status:** Accepted engineering decision
- **Date:** 2026-11-08
- **Related tasks:** M5-T05b2

## Context

An order currently needs a successful quote before its draft can be saved. Delivery
requires an address and zone, but the cashier selects those after starting the
draft. Supplying a fake zone, zero fee or pickup total would misrepresent the price
and violate the hub's pricing authority. The meal and customer intent still need
durable events while those details are incomplete.

## Decision

An order snapshot carries the hub's existing QuoteResult: either the successful
itemized price or explicit pricing errors. Failed quotes are allowed only before
submission, including cancellation of a never-submitted draft. Submission requires
a fresh successful hub quote; accepted/production/payment records cannot use a
failed quote. The first implementation permits saving unpriceable delivery drafts,
while preserving existing refusal behavior for other fulfillment types.

Unpriceable current-order money columns are NULL, not zero. A database constraint
allows this only for unnumbered DRAFT/CANCELLED rows, with all price columns absent
together. Priced line/adjustment projections are empty in that state; the complete
cart remains in revision snapshots and events. Existing records and values remain
unchanged. Reports must exclude drafts as before and must not coalesce unknown
draft prices into sales. The pricing engine's normal quote/error rules stay intact.

The POS renders the hub's pricing problem, hides monetary totals and blocks sending
a known unpriceable order. It still permits edits needed to resolve the problem.
Offline intent remains in the existing durable outbox. Receipt/production code
must reject unpriceable orders rather than printing misleading money or omissions.

## Consequences

Snapshot consumers must explicitly handle failed quotes; a priced subtype is
available where a successful quote has been checked. No client calculates money.
Delivery integration still must resolve address/zone on the hub and validate again
at submission. This changes incomplete-draft representation, not real fee/tax policy,
payment integration, or the owner's human gates.
