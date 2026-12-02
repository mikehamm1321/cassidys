# @cassidys/app-cloud-api

The runnable around `@cassidys/ordering`, the hosted online ordering service (M8, ADR-0015):
the only part of the system on the internet. The hub calls it; it never calls the hub.

The service itself (routes, store, tests) lives in `packages/ordering`, so the hub's tests
can run its intake against the real thing. This app will hold what a deployment needs: the
entry point, configuration and the PostgreSQL store (M8-T01b, hosting Q-58).

Routes, rules and what the host must provide: `docs/specifications/ONLINE_ORDERING.md`.

Settings: `src/config.ts` (environment only). Logs carry no customer data, secrets, request
bodies or visitor addresses, and database errors by code only (`packages/ordering/src/logging.ts`).
Every 10 minutes, and on every hub heartbeat, the service closes orders that can no longer
be answered (not taken in 5 minutes; taken and not answered in `CLAIMED_STALE_HOURS`,
default 12) and deletes orders closed more than 24 hours ago.
