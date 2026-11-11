# @cassidys/app-cloud-api

The hosted online ordering service (M8, ADR-0015): the only part of the system on the internet.
The hub calls it; it never calls the hub.

Built so far, with an in-memory store: the menu and heartbeat from the hub, the menu, quotes,
guest orders and order status for customers, and the hub's order hand-off (list, claim,
answer). Routes, rules and what the host must provide: `docs/specifications/ONLINE_ORDERING.md`.

Next: the hub's intake in `apps/api`, a PostgreSQL store, then the storefront in
`apps/ordering`. See `docs/PROGRESS.md` (M8).
