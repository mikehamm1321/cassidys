# @cassidys/app-api

Hub API (Fastify): orders, menu, kitchen, payments, WebSocket hub

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

Customer endpoints (M5-T02a) require CUSTOMER_VIEW/EDIT, scope all reads to the hub
location, and bind write replay to staff/device. POST creates, PATCH replaces the
aggregate at an expected version, GET retrieves, and phone-prefix search returns
bounded summaries. Durable command audit survives HTTP-cache expiry. No customer
body or phone query is logged. See `docs/specifications/CUSTOMERS.md` for contracts,
concurrency and privacy details. Order attachment and POS lookup shipped in T02b.

## Saved-address lookup (M5-T03a)

`POST /v1/customers/:id/addresses/:addressId/locate` requires CUSTOMER_VIEW,
Idempotency-Key and `{ expectedVersion }`. It resolves only saved address fields
through an injected Geocoder, with durable cache and explicit stale/offline results.
The production server has no provider enabled. See
`docs/specifications/GEOCODING.md` and Q-34 before any vendor activation.

Caller ID (M5-T06a): CUSTOMER_VIEW reads `/v1/calls/recent` and `/v1/calls/:id`.
Nonproduction `/v1/integrations/caller-id` accepts simulated calls only, with
DEVICE_REGISTER + CUSTOMER_VIEW and an idempotency key. Source retry deduplication
is durable; realtime carries only call IDs. See `docs/specifications/CALLER_ID.md`.

Driver shifts (M5-T07a): dispatch staff can read `/v1/drivers/roster` and manage their
own operational shift through `/v1/driver-shifts/commands`. DRIVER_SHIFT_MANAGE is
required for another driver; `/v1/driver-shifts/:id` protects bank detail likewise.
No cash is moved or settled. See `docs/specifications/DRIVER_SHIFTS.md` and Q-18.

