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

## T02a API and persistence

`GET /v1/customers/search?phone=` accepts at least three digits, with US national
prefixes or explicit international `+` prefixes. It returns up to 20 customer
summaries with a truncation flag; it never chooses among shared-number matches.
`GET /v1/customers/:id` retrieves a full profile. Both require CUSTOMER_VIEW.
Search results omit addresses/notes; selecting a profile fetches them separately.
Reads use a repeatable-read transaction so concurrent saves cannot mix old and new
children. All queries are location-scoped.

`POST /v1/customers` takes `{ id, details }`. `PATCH /v1/customers/:id` takes
`{ expectedVersion, details }`, where details is the full aggregate, not a partial
field patch. Both require CUSTOMER_EDIT and Idempotency-Key. Cashier, manager and
owner receive these two permissions; cook and driver do not. Phone entry is
normalized on the hub before canonical validation. Supplied child IDs must belong
to this aggregate or be new; a collision rolls back the entire save.

Writes return only `{ customerId, version }`. The caller then retrieves the current
profile. A saved command's acknowledgement remains stable after later edits.
Location-row serialization protects command keys even for concurrent creates;
expected versions reject stale writes. This modest shared lock is deliberate for
counter profile edits, not bulk imports (M5-T11 needs its own reviewed importer).
Child replacement, preferences, version, audit and notification commit atomically.

HTTP replay scopes include location, device, employee and method. A durable audit
record independently binds the staff/device command key to a hash of normalized
content and its result, surviving HTTP-cache expiry. Reusing the key with different
content is rejected. Audit and `customer.changed` notifications on the existing
system topic carry IDs/version/hash, never names, phones, addresses or notes.

Request logging serializes only method and URL path, omitting query strings,
headers and bodies. Customer routes translate unexpected database errors to a safe
unavailable message without logging raw query/detail values. Customer data remains
in the authorized CRM tables, not notification or operational log payloads.

Tests cover authentication/permissions, shared-number lookup, limits/truncation,
normalization/duplicate phones, durable replay after later edits, staff-bound cache,
concurrent stale edits, atomic cross-location child collision rollback, flag/address
updates and query/body logging. The T01 timestamp type was corrected when the typed
store exposed nested Generated<Timestamp>; the SQL migration was unchanged.

## T02b1 order attachment and isolation

Order revision accepts `CustomerSelected` with a customer ID/version and optional
phone/address IDs, or null to detach. The hub checks CUSTOMER_VIEW, resolves the
profile in this location and records an immutable `CustomerAssigned` event. Clients
cannot submit that resolved event. Stale profiles conflict; foreign contacts fail.
An omitted contact selects the primary or sole entry; multiple non-primary entries
are left unselected. Private CRM notes never enter order history. The order retains
the chosen name, phone, address/instructions and flags after subsequent CRM edits.
The event and customer projection share the existing atomic order revision path;
a composite foreign key prevents attaching a customer from another location.

Repricing stays on the hub and receives the attached customer ID. Attaching VIP
does not introduce a new discount. Delivery restrictions/required fields remain
T05; this foundation does not claim an address is deliverable.

Order GET and mutation replies omit customer data for staff without CUSTOMER_VIEW.
Order HTTP replay scopes include location, employee, device and customer visibility
so a later permission change cannot replay an old private response. Shared auth
rejects staff sessions/employees from another hub location before session touch.
Order lookup and mutation reject IDs belonging to another location.

Terminal selections queued during hub loss retain the original request key and
references; they set an explicit pending marker and do not fabricate a confirmed
customer snapshot. Confirmation clears the marker. T02b2 adds the visible lookup,
pending state and inline profile editor, followed by browser tap-budget checks.

Tests cover resolved event replay/detach, immutable history, stale/foreign/forged
selections, PII-free notifications, role-filtered replies including cached actions,
cross-location sessions/orders, and queued selection confirmation. The two location
regressions were observed failing before their fixes. All fixtures are synthetic.

Retention/export/deletion policy remains M10. Real customer import remains
M5-T11/H-DATA. Marketing consent must be separately designed before any outreach;
no consent is inferred from ordering, notes or VIP status.
