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
