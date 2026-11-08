# @cassidys/app-api

Hub API (Fastify): orders, menu, kitchen, payments, WebSocket hub

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

Customer endpoints (M5-T02a) require CUSTOMER_VIEW/EDIT, scope all reads to the hub
location, and bind write replay to staff/device. POST creates, PATCH replaces the
aggregate at an expected version, GET retrieves, and phone-prefix search returns
bounded summaries. Durable command audit survives HTTP-cache expiry. No customer
body or phone query is logged. See `docs/specifications/CUSTOMERS.md` for contracts,
concurrency and privacy details. Order attachment/POS lookup follow in T02b.
