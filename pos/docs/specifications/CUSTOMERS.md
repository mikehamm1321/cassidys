# Customer records — M5

## T01 foundation

The hub has four CRM tables: customers (name, notes, optimistic version and times),
customer_contacts (canonical phones with labels), customer_addresses (multiple
delivery addresses and instructions), and customer_preferences (VIP/no-delivery).
All children use a composite location/customer foreign key. IDs are UUIDs, suitable
for later terminal commands. There is no customer-auth, payment, token or marketing
storage in this task. No customer records are seeded or imported.

A phone is a lookup clue, not a customer identity. Households can share numbers;
the lookup must return possible matches for staff selection. A customer cannot have
the same canonical phone twice. At most one phone and one address can be primary;
neither is required for a minimal walk-in record. Addresses are not geocoded or
validated for actual delivery here; M5-T03/T05 handle that. VIP does not authorize a
discount and NO_DELIVERY is stored data until enforced by the delivery workflow.

Contracts bound names/labels/notes and reject unknown fields, duplicate entries,
multiple primaries and malformed canonical phone syntax. The future write service
must also run domain phone normalization before persisting; structural regexes alone
are not numbering-plan validation. Raw phone entry is never used as the lookup key.

`normalizeCustomerPhone` uses pinned `libphonenumber-js` 1.13.15 offline metadata,
strict whole-input parsing, and possible-length checking. The helper defaults to
US for national entry and accepts an explicit country argument; international `+`
numbers preserve their calling code. Seven-digit local numbers, prose, vanity
letters, combined numbers and extensions are rejected instead of silently dropping
information. Errors never echo input. Normalization does not verify ownership,
reachability or current number assignment. Possible-length checking avoids rejecting
newly allocated ranges solely because digit-pattern metadata has aged.

Source for these API choices: [upstream parsing and validation documentation](https://github.com/catamphetamine/libphonenumber-js#parsephonenumberstring-defaultcountry-options).
This is the only new dependency and performs no network calls.

## Next: T02 API and lookup

T01 supplies only tested contracts/domain/schema; it exposes no unauthenticated
customer endpoint and does not attach a customer to an order. T02 must add:

- Staff authorization and location scoping for reads and writes, with safe logs
  that omit phone query strings and customer/address bodies.
- Transactional aggregate writes with expected versions, durable idempotency,
  audit/outbox events and no PII in event notifications.
- Phone-first lookup with explicit selection for shared numbers; create/edit
  inline; customer/address attachment as an order event, preserving the selected
  order snapshot if the profile changes later.
- Synthetic integration/browser tests, including replay, stale edits, permission
  rejection and the returning-customer tap budget.

Retention/export/deletion policy remains M10. Real customer import remains
M5-T11/H-DATA. Marketing consent must be separately designed before any outreach;
no consent is inferred from ordering, notes or VIP status.
