# Wave 12: Mapbox address lookup and the delivery map (w49, w50)

Read `docs/delegation/WORKER_BRIEF.md` first, then "For everyone" here, then your own section.
Base commit `7c7a476`. Each worker works only in its own worktree
(`C:\Dev\cassidys-wt\<id>`), never in `C:\Dev\cassidys-pos`.

The owner (2026-11-12): "I have a Mapbox account, so add the delivery map and address
suggestion features. I want it to have an actual map on the screen as the employees use it."
What already exists (wave 11, read `docs/specifications/GEOCODING.md`): the hub's `Geocoder`
and `AddressSuggester` ports (`packages/domain/src/customers/`), `POST /v1/address-suggestions`,
the saved-address lookup with its permanent cache, the delivery zone and fee preview that uses
it, and the POS street box that shows suggestions. What is missing: a real provider behind the
ports, and a map on any screen.

## For everyone

- Decisions already made by the lead (ADR-0016, being written): Mapbox Geocoding **v6**.
  Suggestions use the default temporary mode and are never stored. The lookup whose result
  the hub keeps (cache, order evidence) must send `permanent=true`, which Mapbox bills, so it
  is **off unless the owner turns it on** (human gate H-SPEND).
- The Mapbox token is in the owner's `.env` as `MAPBOX_TOKEN`. Never read `.env` or
  `.env.stripe-sandbox`, never print or log a token, and make **no real call to Mapbox**: every
  test uses a fake. All test addresses and tokens are synthetic
  (`pk.` + 40 letters + `.` + 22 letters, with a `// secret-scan: allow` comment on the line).
- Frozen contract: `packages/contracts/src/map-config.ts` (`MapConfigResponseSchema`: only a
  `pk.` token can pass). Do not edit `packages/contracts/**` or any `package.json`.
- Tests first. Never weaken an existing test. On this PC shell heredocs mangle backslashes
  and apostrophes: write files with the Write and Edit tools.
- Tests that need PostgreSQL: `export TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test`
  and follow the worker brief for your own database suffix. Never touch the dev database.
- Run one test file while working (`pnpm --filter <pkg> exec vitest run <file>`), then
  `node scripts/dev/check-pkg.mjs <pkg>` once at the end. Do not commit.
- Report in at most 300 words: what you built, files changed, tests added and their counts,
  what you could not do, assumptions, anything the lead must change in a shared file. Longer
  notes go in `.agent-drafts/<id>/NOTES.md`.

## w49 (hub): the Mapbox adapter, its settings and the map-config route

Tier: 4 Opus (customer addresses leave the shop; a token; permissions).

**You own:** new `apps/api/src/customers/mapbox.ts`, new `apps/api/src/customers/address-lookup.ts`,
new `apps/api/src/routes/map-config.ts`, `apps/api/src/config.ts`, `apps/api/src/app.ts` (only
the wiring below), `apps/api/src/routes/address-suggest.ts` (only to share the shop-position
helper), `.env.example`, and new tests under `apps/api/test/` (`mapbox-provider.test.ts`,
`map-config-pg.test.ts`, additions to the config tests).
**Not yours:** everything else; `apps/pos/**` is w50's.

**Build.**
1. `mapbox.ts`: two factories over one small HTTP client with an injectable `fetch` and
   `baseUrl` (default `https://api.mapbox.com`), following the shape of
   `apps/api/src/messages/twilio-provider.ts`.
   - `mapboxSuggester(config): AddressSuggester`. `GET /search/geocode/v6/forward` with `q`
     (the typed text; replace `;` with a space, at most 20 words and 256 characters),
     `autocomplete=true`, `country=us`, `types=address`, `limit` from the query (5),
     `language=en`, `proximity=<lon>,<lat>` when `near` is given, `access_token`. **Never**
     `permanent`. Each feature becomes `{ line1, city, region, postalCode, coordinates }` from
     `properties.name` (fall back to `context.address.name`), `context.place.name`,
     `context.region.region_code`, `context.postcode.name`, `properties.coordinates`
     (`latitude`, `longitude`). Features without a street line are dropped.
   - `mapboxGeocoder(config): Geocoder` with `storage: 'PERMANENT_ALLOWED'`, `name: 'mapbox'`,
     `freshForSeconds: 31_536_000`. Structured input: `address_line1` (line1), `place` (city),
     `region`, `postcode`, `country=us`, `autocomplete=false`, `types=address`, `limit=1`,
     `permanent=true`. `line2` (the unit) is **not** sent. Mapping: no feature, a feature that is
     not an address, or `match_code.confidence` `low` is `NO_MATCH`; `medium` is `AMBIGUOUS`;
     `exact` or `high` is `MATCH` with precision `ROOFTOP` when
     `properties.coordinates.accuracy` is `rooftop`, `parcel` or `point`, else `STREET`
     (`interpolated`, `intersection`, `approximate`, or missing). Do not relax this: the zone
     check accepts only `ROOFTOP`, and that policy is the owner's to change.
   - Any non-200 answer, network failure or unreadable body throws one fixed `Error` whose
     message, `cause` and stack contain neither the URL, the token, the address nor the
     provider's text (the URL holds both the token and the address). Pass the `AbortSignal`
     through to `fetch`.
2. `config.ts`: `MAPBOX_TOKEN` (optional; `pk.` or `sk.` token shape), `MAPBOX_PUBLIC_TOKEN`
   (optional; must be `pk.`; for the map when `MAPBOX_TOKEN` is a secret one),
   `MAPBOX_STORED_LOOKUPS` (`off` default | `on`; `on` needs `MAPBOX_TOKEN`),
   `MAPBOX_API_URL` (optional URL, for tests). Error messages never echo a value. When
   `NODE_ENV` is `test`, a token without `MAPBOX_API_URL` builds **no** provider, so no test
   run can ever reach Mapbox.
3. `address-lookup.ts`: `addressLookupFor(config)` returns `{ suggester, geocoder, mapToken }`:
   the suggester whenever `MAPBOX_TOKEN` is set; the geocoder only when
   `MAPBOX_STORED_LOOKUPS=on`; `mapToken` is `MAPBOX_PUBLIC_TOKEN`, else `MAPBOX_TOKEN` only
   if it is a `pk.` token, else undefined. A secret token is never returned as `mapToken`.
4. `app.ts`: `deps.geocoder ?? lookup.geocoder` and `deps.addressSuggester ?? lookup.suggester`
   in the three places they are used, and register the new route. Nothing else.
5. `routes/map-config.ts`: `GET /v1/map-config`, `{ config: { auth: {} } }` (any signed-in
   staff on a paired terminal), answer parsed with `MapConfigResponseSchema`:
   `{ map: { provider: 'mapbox', publicToken } | null, shop }`. `shop` is the same position the
   suggestion route uses as its bias: move that helper to one shared place and use it in both.
   The token must not appear in any log line.
6. `.env.example`: the four settings, commented out, with two lines each in plain English
   (what it does, what it costs: suggestions and the map are inside Mapbox's free monthly
   allowance; stored lookups are billed per new address and need a card on the account).

**Done when (tests, all with fakes).**
- Provider tests run against a **real local HTTP server** (`node:http` on port 0) passed as
  `baseUrl`: exact path and query for both calls; `permanent` absent for suggestions and
  `true` for the stored lookup; `line2`, names and phones never sent; every mapping row above;
  401, 403, 429, 500, a hung server (abort), invalid JSON and a non-GeoJSON body all end in
  the fixed error; the error and anything logged contain no token and no address.
- Config tests: each rule above, including the secret-token and test-mode guards.
- Route test (PostgreSQL): no session 401; a `pk.` token is returned with the shop position;
  a `sk.` `MAPBOX_TOKEN` alone gives `map: null`; `sk.` plus `MAPBOX_PUBLIC_TOKEN` gives the
  public one; the hub's full log output never contains either token (reuse `recordLogs` from
  `apps/api/test/address-suggest-pg.test.ts`).
- One end-to-end test: the app built from config with `MAPBOX_API_URL` pointing at the fake
  server answers `POST /v1/address-suggestions` with shaped suggestions, and the fake server
  saw the shop bias and no `permanent`.
- `node scripts/dev/check-pkg.mjs app-api` passes.

## w50 (POS): a real map on the delivery step and on dispatch

Tier: 4 Opus (the screens show customer addresses; new design, not a copy of a neighbour).

**You own:** new `apps/pos/src/maps/**` (components, `maps.css`), new `apps/pos/src/api/maps.ts`,
`apps/pos/src/order/DeliverySheet.tsx`, `apps/pos/src/customers/CustomerEditor.tsx` and
`StreetField.tsx` (only to pass a picked suggestion's position upward),
`apps/pos/src/dispatch/DispatchBoard.tsx` (only to add the map panel), and new tests under
`apps/pos/test/` (`maps-*.test.tsx`). If the delivery address is really chosen on a different
screen than `DeliverySheet.tsx`, say so in your report and put the map where staff see the
address and the delivery fee together.
**Not yours:** `apps/api/**` (w49 builds `GET /v1/map-config`; code against the frozen
contract and fake it in tests), `packages/**`, `package.json` (`mapbox-gl` ^3 is already
installed in `apps/pos`).

**Build.**
1. `api/maps.ts`: `fetchMapConfig()` (GET `/v1/map-config`, parsed with
   `MapConfigResponseSchema`), cached with the app's react-query client; a failure is
   "no map", never an error on the screen.
2. `maps/MapPanel.tsx`: one component used by both screens. Props: `shop`, `zones` (the
   delivery zones from the published menu the POS already holds: draw `RADIUS_MILES` circles
   and `POLYGON` shapes that have geometry), `pins` (`{ id, label, position, kind, order? }`),
   an optional ordered `route` (pin ids joined by a line, numbered 1, 2, 3), and
   `onSelectPin`. It loads Mapbox GL JS with a **dynamic import** (so the big library is not
   in the first bundle) through an injectable loader prop, so tests pass a fake map and never
   need WebGL. Map style `mapbox://styles/mapbox/streets-v12`; fit the view to shop, zone and
   pins; keep Mapbox's attribution control visible (their terms).
3. **The list is the truth, the map is a picture of it.** Next to (or under) the map the same
   information is always present as text: every pin as a row (label, address line, order
   number, stop number), usable by keyboard and touch (56 px rows). When there is no token
   (`map: null`), the library fails to load, WebGL is missing, the browser is offline, tiles
   or the style fail, or nothing has drawn after 8 seconds, the map area is replaced by one
   quiet line ("Map not available. The list below has everything.") and the list stays. No
   error dialog, no retry loop, nothing that blocks taking or dispatching an order. Markers
   are real buttons with accessible names; picking a row highlights its pin and the reverse.
4. Delivery step: when a delivery address is on the order, show the map with the shop, the
   zone(s) and one pin for the address. The pin's position is the hub's own lookup when the
   delivery preview has one (`location.status === 'MATCH'`), else the position of the
   suggestion the cashier just picked (kept in memory for this screen only; never saved,
   never sent back to the hub, gone when the address is edited by hand), else no pin and the
   line "No position for this address yet". The fee and zone shown stay the hub's answer:
   the POS computes neither.
5. Dispatch board: a map panel showing every open delivery that has a position
   (`location.status === 'MATCH'`) as a pin labelled with its order number, coloured by state
   using the classes the board already uses; deliveries without a position are listed under
   "Not on the map". For a selected driver or run, the stops in their order joined by a line
   and numbered. Selecting a pin selects that order exactly as tapping its card does today;
   the map adds no new command.
6. Follow `.agents/skills/cassidys-ui-review/SKILL.md`: 56 px targets, no new colours (reuse
   `apps/pos/src/look.css`), short plain staff text, works at 1024 x 768 and on a tablet in
   portrait (the map stacks above the list).

**Done when (tests with a fake map loader; jsdom has no WebGL).**
- `MapPanel`: pins, zones and route are handed to the map; the list shows the same rows; each
  fallback case above (no token, loader rejects, map `error` event before load, offline,
  8-second timeout with fake timers) shows the line and the list and calls nothing again;
  row and pin selection in both directions; keyboard use of the list.
- Delivery step: hub position preferred over the suggestion's; a hand edit drops the
  suggestion's pin; nothing about the position is sent to the hub (assert on the request
  bodies); the screen is fully usable with `map: null`.
- Dispatch: positioned and unpositioned deliveries, the ordered route, pin selection equals
  card selection, and every existing dispatch test still passes unchanged.
- The token appears in no rendered text, no `console` call and no thrown error.
- `node scripts/dev/check-pkg.mjs app-pos` passes (the known flake
  `apps/pos/test/no-sale.test.tsx` may be rerun once, never changed).
- In `.agent-drafts/w50/NOTES.md`: whether the PWA service worker precaches the map chunk and
  what, if anything, the lead should change in the Vite or service-worker settings; and the
  Content-Security-Policy sources Mapbox GL needs (`api.mapbox.com`, `events.mapbox.com`,
  `blob:` workers) if the POS is served with a CSP.
