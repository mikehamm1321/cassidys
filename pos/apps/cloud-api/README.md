# @cassidys/app-cloud-api

The hosted online ordering service (M8, ADR-0015): the only part of the system on the internet.
The hub calls it; it never calls the hub.

Built so far (M8-T01a, T03a), with an in-memory store:

| Route | Who | What |
|---|---|---|
| `PUT /v1/hub/menu` | hub (Bearer key) | the published menu, the shop's name, phone and time zone; an older version is refused |
| `POST /v1/hub/heartbeat` | hub (Bearer key) | "the shop is here" and whether it takes online orders |
| `GET /v1/store` | customer | name, phone, `accepting`, and why not (`NO_MENU`, `HUB_SILENT` after 60 s, `PAUSED`) |
| `GET /v1/menu` | customer | the published menu document |
| `POST /v1/quote` | customer | `{ cart, fulfillmentType, deliveryZoneId? }` priced by `@cassidys/pricing` as a WEB order, now, in the shop's zone |

Next: orders (guest checkout, pay at pickup or to the driver), the hub's pull in
`services/sync`, a PostgreSQL store, then the storefront in `apps/ordering`.
See `docs/PROGRESS.md` (M8) and `docs/BLUEPRINT.md` §17.
