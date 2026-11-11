# @cassidys/ordering

The online ordering service core (M8, ADR-0015): `buildOrderingApp` (a Fastify app) and its
store interface with an in-memory implementation. Customers read the menu, get quotes from
`@cassidys/pricing` and place guest orders; the hub pushes its menu and heartbeat and takes
the orders. Routes and rules: `docs/specifications/ONLINE_ORDERING.md`.

A package, not an app, so `apps/api` can test its intake against the real service
(`apps/api/test/online-contract.test.ts`); `apps/cloud-api` is the runnable shell.
