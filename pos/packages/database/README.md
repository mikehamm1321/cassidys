# @cassidys/database

Kysely types, SQL migrations, seed data and fixtures for the hub PostgreSQL

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Production schema (M4-T01)

Migration `2026110701_production` adds group H. Printers keep command profiles
separate from delivery transports (TCP or Windows RAW queue). Printers and stations
default disabled; the migration seeds no addresses, devices or shop routing.
Q-08/Q-16 remain open. Routing targets item/category IDs in published menu JSON,
or ALL; menu existence and routing precedence are validated by M4-T06's service.

Production tickets pin an immutable order revision and station. Their item snapshots
have no foreign key to the mutable current order lines, so removing a sent line
cannot erase what the kitchen received. KDS changes use sequenced, append-only
production events with per-ticket command keys; version checks belong in M4-T09.
Location-scoped foreign keys reject cross-location printer, order and ticket links.

Print jobs persist the document, destination, attempt count, availability and lease
fields. A unique location/job key deduplicates enqueue; deliberate reprints use a
new key, reference the old job and require a reason. Actor fields support the later
service audit. The spooler is M4-T04, not part of this migration.

`SENT` means transport completion, not verified paper. `UNKNOWN` represents an
ambiguous write/crash that needs reconciliation; raw TCP cannot guarantee exactly-once
physical printing. Do not blindly retry UNKNOWN jobs. Retry policy, lease recovery,
state transitions, payload validation and staff reprint authorization belong to the
spooler/API tasks. Schema constraints alone do not implement those services.

Tests use an isolated PostgreSQL database and cover the seven tables, invalid
configuration/routing, scope isolation, revision and event integrity, job deduplication,
reprint reasons and persistence across connections. No printer hardware is contacted.

`PrintJobStore` (M4-T04a) enqueues inside an optional caller transaction, deduplicates
location/job keys and rejects conflicting content. It locks the printer before
claiming work, preserves queued-job order over retries and rejects late attempt
completion. Expired SENDING leases become UNKNOWN, never a blind resend. The hardware
service owns encoding, transport, retry limits and attention hooks.
# Atomic kitchen routing (M4-T06)

`OrderStore` participates in production routing inside the same locked revision
transaction. Fire creates one ticket per matching enabled station; overlapping
ITEM/CATEGORY/ALL rules are a union, deduplicated per station. Category lookup uses
the order's pinned menu. Rule priority orders evaluation; it does not suppress other
stations. No real station, printer or policy is automatically seeded (Q-08/Q-16).

With no enabled stations and no previous production, development ordering remains
available. Once configured, every line must have a destination and every paper
station must have a printer; missing configuration rolls back the entire revision.
The API returns `KITCHEN_ROUTING_INCOMPLETE`. KDS-only stations create no print job.
The configured enabled backup is selected if the primary is disabled; if both are
disabled, the job remains durable on the configured primary for staff attention.

Each ticket has a full price-free kitchen snapshot in its initial production event.
Later edits compare with the last snapshot for that station and persist changed
items plus a MODIFIED document; removed lines still reach their previous station.
Notes come from the hub snapshot. Free items go to no station (owner, 2026-11-24): a
delivery's print on the driver's receipt, under the line that earned each. Prices and
lifecycle-only changes do not reprint. Cancellation notifies all previous stations
even after a routing rule is disabled. Production and print keys are
`orderId/stationId/revision`; concurrency and HTTP idempotency cannot duplicate them.

`PrintJobStore.rerouteToBackup` moves only QUEUED work to an enabled configured
backup, retains job identity, rewraps the existing document for its columns, and
records actor, reason and request key in append-only audit. It serializes against
worker claims. SENDING, UNKNOWN and SENT cannot be moved this way. The manager
API/UI exposes authorized reasoned reroute/retry/reprint actions (T08).

# Print manager (M4-T08a)

`PrintManagerStore` supplies location-scoped queue snapshots and transactional
test/retry/reprint actions. The hub requires PRINT_MANAGE (owner and manager defaults),
an idempotency key and a reason. Durable audit replay survives the HTTP cache's expiry.
Only QUEUED/FAILED jobs can retry; only SENT/UNKNOWN jobs can create a new labeled
reprint. Original uncertain outcomes remain intact. Every action records the actor,
device and reason. No printer I/O happens inside the API or database transaction.

GET /v1/printing returns up to 200 jobs, prioritizing UNKNOWN/FAILED before active
and completed jobs. M4-T12 persists hardware observations with a 60-second freshness
limit; unsupported, unobserved and stale readings never imply physical readiness.
SENT means transport acceptance, not confirmed paper output.
The UI must retain the action key after a lost response. Hardware addresses and
printer configuration are not writable through this API; Q-08/Q-16 remain open.

# Kitchen state (M4-T09a)

`KitchenStore` reads only the latest revision for each order/station. Kitchen payloads
are schema-filtered, price-free snapshots; line changes remain visible on MODIFIED
tickets. Active work plus the last 24 hours of latest completed/cancelled tickets
are bounded to 500 rows, with an explicit truncation flag. All-day counts sum current
unbumped line quantities from that snapshot and must be labeled partial when truncated.

START/BUMP/RECALL lock the order before the ticket so edits and cancellation cannot
race a bump. Each action checks the expected version, appends a production event,
updates the projection and enqueues its station notification in one transaction.
Event keys survive HTTP idempotency expiry. Superseded and cancelled work cannot be
changed; station completion does not mark the customer order READY automatically.
Kitchen realtime topics now match BLUEPRINT: `kitchen.<stationId>`. The hub resolves
owned station IDs at authenticated connection time; other stations are refused.

# Customer foundation (M5-T01)

The additive `2026110704_customers` migration creates customers, phone contacts,
multiple addresses and VIP/no-delivery preferences. Composite foreign keys prevent
cross-location children; per-customer unique phone and primary-entry constraints
keep aggregates consistent. Phone lookup is indexed by location and canonical value;
shared household numbers remain legal across customer records. Tests use synthetic
data and verify constraint error codes and persistence through a new connection.
T02a adds `CustomerStore`: repeatable-read profile/search, atomic versioned aggregate
saves and durable command audit/replay serialized per location. An ID collision
rolls back all changed children; notifications contain only ID/version. No real
customer import is performed. See `docs/specifications/CUSTOMERS.md` for the API,
normalization, privacy boundaries and upcoming POS/order integration.

## Geocode cache (M5-T03a)

Additive migration2026110802 creates `geocode_cache`, scoped by location and a
SHA-256 address-content key. `PgGeocodeCache` persists only explicitly permitted
permanent results, including negative matches, and ignores older observations.
This derived cache never edits customer-entered addresses or order snapshots.
See `docs/specifications/GEOCODING.md` for retention limits and Q-34.

Migration2026110805 adds the immutable `incoming_calls` inbox. `CallerIdStore`
deduplicates source retries, commits the ID-only notification atomically and reads
bounded recent calls/current exact-number matches within the hub location.
See `docs/specifications/CALLER_ID.md`; real phone integration remains Q-12.

Migration2026110806 adds operational driver shifts with one-open-shift enforcement,
scoped employee references and append-only revision events. `DriverShiftStore`
serializes commands per location and commits snapshots/events/dispatch outbox
together. Bank declarations are integer cents; this does not implement cash transfers,
payroll or settlement. See `docs/specifications/DRIVER_SHIFTS.md`.

