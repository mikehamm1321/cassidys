# @cassidys/app-admin

Management console. The first screen is the **menu editor** (BLUEPRINT §13.2, M2-T16): a
manager edits the menu document, saves it as the hub's draft, reads what would change, and
publishes a new immutable version that every terminal, the website and the AI phone agent then
use.

## Run it

The hub API must be running with a database (seeded so there is something to edit):

```sh
pnpm --filter @cassidys/app-api dev          # hub API on http://127.0.0.1:4000
pnpm --filter @cassidys/app-admin dev        # editor on http://localhost:5174
```

Vite proxies `/v1/*` to the hub, so there is no CORS setup and the app can later be served by the
hub itself. Other scripts: `build` (static bundle in `dist/`), `preview`, `test`, `typecheck`,
`lint`.

## What the screen does

- **Loads** the draft (`GET /v1/admin/menu/draft`); if there is none it starts from the latest
  published menu (`GET /v1/menu`); if nothing has been published it starts an empty, valid menu
  with one tax category.
- **Editor tab**, one section at a time, large touch controls:
  categories · items & sizes (dollar prices stored as integer cents, 86 switch, specialty
  recipe) · modifier groups · toppings & modifiers with a **price grid** (one column per size
  key used by any item; blank = default price) · combos with slots and upcharges · coupons with
  the fields for each type · pricing policies with their Q-xx numbers · tax categories · menu
  details. Store hours, delivery zones and time-based prices are shown read-only as data.
- **Save draft** validates locally with `MenuDocumentSchema` first and shows each problem on the
  row it belongs to, then `PUT`s with `expectedRevision`. A `409 DRAFT_CONFLICT` shows "Someone
  else saved this menu" with a Reload button; a `422 MENU_INVALID` puts the hub's issues on the
  rows and scrolls to the first one. The header shows an unsaved-changes marker.
- **Changes tab** lists the differences between the draft and the live menu in plain words
  ("Pepperoni large price $2.00 → $2.25", "Added item Garlic Knots", "Removed coupon SAVE5"),
  and holds the Publish button with a notes field. Publish is disabled until the draft is saved
  and valid; it sends an `Idempotency-Key` per attempt and shows the new version number.
- **Versions tab** lists published versions and opens any of them read-only.

Money is never a float here: dollars are typed as text and parsed digit by digit with
`parseDecimalToCents` from `@cassidys/domain`. The app never prices anything (BLUEPRINT §7.1).

## Deferred

- Sign-in and the MANAGER/OWNER permission (M3-T02); until then the hub only answers on the LAN.
- Delivery zone editor with a map (M5); zones are read-only JSON here.
- Store hours editor and time-based price rules editor (Settings); read-only JSON here.
- Reordering by drag; sort orders are numbers for now.
- E2E against a real hub (the task's "create item → publish → appears in `/v1/menu`") is covered
  here with a scripted fetch; the Playwright run belongs to `tests/e2e`.

## Tests

`pnpm --filter @cassidys/app-admin test` runs vitest with jsdom and a scripted `fetch`
(`test/fake-hub.ts`): load fallbacks, price-grid cents, 422 issue placement, 409 conflict,
Changes list, publish with idempotency key, plus unit tests for money parsing and the diff.
