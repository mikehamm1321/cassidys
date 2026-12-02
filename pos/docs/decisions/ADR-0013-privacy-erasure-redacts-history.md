# ADR-0013: Erasing a customer redacts personal data inside append-only order history

- **Status:** Accepted engineering decision (retention periods await the owner, Q-52)
- **Date:** 2026-11-09
- **Related tasks:** M10-T08

## Context

BLUEPRINT §14.3 asks for a deletion-on-request workflow, treated as if CCPA-style rights
apply. The customer's name, phone, address, delivery instructions and the order note are
copied into each order's revision snapshot (`order_revisions.snapshot`), the order's event
log (`order_events.payload`: `CustomerAssigned`, delivery resolution, fulfillment changes)
and the kitchen's event log (`production_events.payload`). Those three tables are
append-only by trigger (`forbid_mutation`, §10.2 rule 2): finalized history never changes.
Deleting the rows would destroy financial and production records (§10.2 rule 4).

## Decision

1. **Redaction, never deletion, of history.** Erasing a customer replaces the personal
   fields in their orders' history with a redacted form and deletes their profile rows
   (customer, phones, addresses, preferences). Orders, lines, money, payments and
   production records stay; `orders.customer_id` is cleared.
2. **One narrow, provable exception to append-only.** A database function
   `privacy_redact_order_json(jsonb)` computes the redacted form deterministically:
   wherever an order object appears (the value itself or its `order` key) its `customer`
   becomes `{customerId, customerVersion, name: "Erased customer", flags: []}`, its
   `delivery.location` becomes null and its `fulfillment.note` is removed. The append-only
   trigger on the three tables is replaced by one that still refuses every DELETE and every
   UPDATE, except an UPDATE where the transaction set `cassidys.privacy_redaction = 'on'`,
   every other column is unchanged, and the JSON column's new value equals
   `privacy_redact_order_json(old value)`. So no code path, even with the flag on, can
   change money, lines, statuses or anything but those personal fields, and only to the
   fixed redacted form.
3. **Erasure is refused while the customer has an order in progress** (not yet picked up,
   served, delivered, completed or cancelled), unpaid or partly paid (unless cancelled), or
   disputed: the shop still needs the details. The manager finishes or cancels it first.
4. **A record of the erasure without personal data** (`privacy_erasures`: customer id,
   when, who, reason) plus the audit log. After a backup is restored the hub re-applies
   every recorded erasure (the customer id is kept in the redacted snapshots for that).
   The register is copied outside the database too, so a restore from before the erasure
   can still re-apply it.
5. **Export** gives the owner or a manager one JSON file of everything the hub holds about a
   customer: profile, phones, addresses, flags and, per order, number, date, totals and the
   personal fields recorded with it, plus caller-ID and AI-call records with their numbers.
6. **Retention sweep** for short-lived records (caller-ID log, AI caller name and phone,
   stale geocode results, expired idempotency answers), with configurable periods whose
   defaults are in docs/security/PRIVACY.md. Dormant customer profiles are not purged
   automatically until the owner decides (Q-52; destructive data, H-DATA).

## Alternatives considered

- **Delete the customer's orders:** breaks sales, tax and payment records; refused by §10.2.
- **Crypto-shredding** (encrypt personal fields per customer, drop the key to erase): strong,
  but every snapshot reader and the existing data would change; too large now. Revisit with
  cloud sync (M8).
- **Leave history as is and delete only the profile:** the name, phone and address would stay
  readable in every past order; not an erasure.
- **Disable the triggers during erasure:** any change would then pass; the narrow trigger
  proves only the redacted form can be written.

## Consequences

- Erased orders read as "Erased customer", without phone, address, map position or order
  note; their kitchen lines and prices are unchanged. Line notes (cooking notes) are kept.
- Dumps taken before an erasure still hold the data until they age out (backups keep 288
  local and 30 off-site dumps); restoring re-applies the register.
- Device-local copies (a POS's pending save or open order in the browser) are not on the hub;
  they clear when the order or save completes.
- Printed tickets already on paper are out of scope; stored print documents for the customer's
  orders are cleared on erasure.
