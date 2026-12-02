# ADR-0016: Mapbox for address lookup and the delivery map

- **Status:** Accepted (owner's choice of provider, 2026-11-12; the paid part stays off until the owner turns it on)
- **Date:** 2026-11-12
- **Related tasks:** M5-T03b (the provider behind the T03a port), wave 12 (w49 hub, w50 POS); answers Q-34, opens Q-68

## Context

The owner (2026-11-12): "I have a Mapbox account, so add the delivery map and address
suggestion features. I want it to have an actual map on the screen as the employees use it.
I already added the mapbox token in .env".

What existed: the hub's provider-neutral `Geocoder` port with a permanent PostgreSQL cache
(M5-T03a), the `AddressSuggester` port and `POST /v1/address-suggestions` (wave 11), the
delivery zone and fee preview that uses the located address, and route suggestions that use
the position stored with each delivery order. No provider was chosen (Q-34), so none of it
reached a real service and no screen showed a map.

Facts read from Mapbox's own pages on 2026-11-12 (they can change; the pages win):

- Geocoding API v6, `GET https://api.mapbox.com/search/geocode/v6/forward`
  ([docs](https://docs.mapbox.com/api/search/geocoding/)). The default mode is
  **temporary**: "Temporary results are not allowed to be cached, while Permanent results are
  allowed to be cached and stored indefinitely." A temporary response carries the notice that
  it "may not be retained". Storing needs `permanent=true`, and that needs a payment card on
  the account or an enterprise contract.
- "You may only use responses from the Geocoding API in conjunction with a Mapbox map."
- Prices ([pricing](https://www.mapbox.com/pricing)): temporary geocoding, the first 100,000
  requests a month free, then $0.75 per 1,000; **permanent geocoding $5.00 per 1,000 with no
  free amount**; Mapbox GL JS map loads, the first 50,000 a month free.
- A public token starts with `pk.` and is meant to sit in a web page; a secret token starts
  with `sk.` and must never reach a browser. The owner's `MAPBOX_TOKEN` is a public one
  (checked by its first three characters only; the value was never printed).

Forces: customer addresses are personal data and now leave the shop; the hub is
authoritative and ordering, dispatch and printing must not depend on the internet
(BLUEPRINT §4); a stored position is part of the order's evidence
(`DeliveryResolution.location`), and the dispatch map and route suggestions read it from
there; spending is the owner's decision (H-SPEND).

## Decision

1. **Mapbox is the provider** for address suggestions, stored address lookups and the map.
   The adapter lives on the hub (`apps/api/src/customers/mapbox.ts`) behind the two existing
   ports. Terminals never call Mapbox's geocoding: they ask the hub.
2. **Suggestions use temporary geocoding and are never stored.** `q` is the typed street
   text, with `autocomplete=true`, `country=us`, `types=address`, `limit=5`, `language=en`
   and `proximity` set to the shop's position. `permanent` is never sent. The hub keeps no
   suggestion, in the database, the replay cache or a log. A picked suggestion fills the
   address form; its position may place a pin on the map for that screen only and is not
   saved, not sent back to the hub and not used for the fee.
3. **Anything the hub keeps comes from a permanent lookup.** The address lookup that fills
   `geocode_cache` and the order's delivery evidence sends the saved address as structured
   fields (`address_line1`, `place`, `region`, `postcode`, `country=us`) with
   `autocomplete=false`, `types=address`, `limit=1` and `permanent=true`. The unit (`line2`)
   is not sent: it does not move the pin. Because every permanent request is billed, this is
   **off by default** and the owner turns it on with `MAPBOX_STORED_LOOKUPS=on` (Q-68,
   H-SPEND). Each distinct address is billed once and then answered from the cache for a
   year.
4. **Precision stays strict.** Mapbox accuracy `rooftop`, `parcel` and `point` count as
   `ROOFTOP`; `interpolated`, `intersection` and `approximate` count as `STREET`, which the
   zone check does not accept (unchanged M5-T05 rule). Match confidence `exact` or `high` is
   a match, `medium` is ambiguous, `low` is no match. Loosening any of this is the owner's
   call (Q-68).
5. **The map is Mapbox GL JS in the POS, with a public token only.** The POS gets the token
   from the hub (`GET /v1/map-config`), whose contract accepts only a `pk.` token; a secret
   token is used on the hub alone and the map then waits for `MAPBOX_PUBLIC_TOKEN`. The
   library is loaded on demand. Geocoding results are only ever shown beside a Mapbox map or
   a list standing in for it when the map cannot load.
6. **The map is a picture of a list.** Every screen with a map shows the same deliveries,
   stops and address as text. With no token, no internet, no WebGL or a slow start, the map
   area gives way to one line and the list; typing an address by hand, the zone fallback by
   ZIP, dispatch and departure work exactly as before.
7. **Settings live in the hub's `.env`** (never the repository, never a terminal build):
   `MAPBOX_TOKEN`, optional `MAPBOX_PUBLIC_TOKEN`, `MAPBOX_STORED_LOOKUPS` (`off`),
   and `MAPBOX_API_URL` for tests. In test mode a token without `MAPBOX_API_URL` builds no
   provider, so the test suite cannot reach Mapbox.

## Alternatives considered

- **Store positions from temporary lookups.** Cheapest and it would light up the dispatch map
  at once, but it breaks Mapbox's terms. Rejected.
- **Turn permanent lookups on by default.** The owner asked for the feature and the cost is
  small (about half a cent per new address), but it is spending and needs a card on the
  account, which this session cannot see. Left as one switch for the owner (Q-68).
- **The POS calls Mapbox directly for suggestions** (Mapbox Search JS). Less code, but every
  terminal would send typed addresses from the browser, with no rate limit, permission check
  or single place to switch it off. Rejected: the hub stays the only door.
- **MapLibre with other tiles.** Free of Mapbox's licence, but Mapbox requires its geocoding
  results to be used with a Mapbox map, and the owner has the account. Rejected.
- **Geocodio or Google** (the Q-34 shortlist): not the owner's choice; Google's caching terms
  do not fit a shared offline cache.

## Consequences

- Customer street addresses typed on a terminal, and saved addresses once stored lookups are
  on, go to Mapbox, a company outside the shop (`docs/security/PRIVACY.md`). Names, phones,
  notes and order contents never do. Mapbox's own retention of requests is governed by its
  privacy policy and the owner's account, not by this system.
- Until `MAPBOX_STORED_LOOKUPS=on`, no delivery order gets a stored position from Mapbox: the
  dispatch map shows the shop, the zones and "Not on the map" for those orders, and radius
  zones cannot be checked by position (as before today).
- `mapbox-gl` is licensed under Mapbox's terms, not an open-source licence, and counts a map
  load each time a map starts. Three terminals are far inside the free 50,000 a month.
- The hub's page policy (Content-Security-Policy) is widened for the POS page only, and only
  while a public map token is set: it may fetch from `api.mapbox.com`, `*.tiles.mapbox.com`
  and `events.mapbox.com` (Mapbox's own count of map use; no customer data) and start the
  map's drawing worker from a blob. Scripts still load from the hub alone; the admin, kitchen
  and driver pages are unchanged.
- The public token is visible to anyone who can open the POS, as any `pk.` token is. The
  owner should restrict it to the shop's addresses in the Mapbox account (Q-68).
- The hub rate limit of 60 suggestion requests a minute per terminal also caps cost: three
  terminals typing without pause all month could pass the free 100,000; real use is a small
  fraction of that.
- Follow-ups: Q-68 (the owner's switches); the Mapbox adapter sits in `apps/api` beside the
  Twilio provider rather than in `packages/integrations` as GEOCODING.md first planned.

## Update 2026-11-24 (N-9, after the maps review)

- A stored "no match" or "ambiguous" answer is asked again after one day; a located address
  keeps the year (`geocodeFreshForSeconds`, packages/domain).
- The stored-lookup cache key leaves out the unit (line 2), which is never sent to Mapbox:
  every flat of one building is one paid lookup. An address without a unit keeps its old
  key; a row stored with a unit is no longer read (one more lookup, then swept as an orphan
  once stale). No migration. Erasing a customer removes both the new and the old key.
- Order saves share one lookup service per hub, so two terminals saving one new address at
  once make one paid lookup.
- At start-up the hub logs a warning, and opens a Support incident, when the published
  delivery area needs stored positions (a circle, a drawn shape or a cut-out) and no stored
  lookup is built; and logs a warning when the paid lookup key is also the map key.
- The delivery sheet's Delivery check line says what went wrong for each reason the hub
  blocks a delivery (it said "inside an area the shop does not deliver to" for all of them).
  The red "We do not deliver to this address" alert shows for every one of them, as before:
  the night's change had taken it off the lookup and setup cases, and the owner had it put
  back the same morning ("We need to say we don't deliver there").
- Route suggestions say miles, not kilometres.

## Amendment 2026-11-25 (owner's note 9)

The owner: "the delivery address was obviously within the radius but it gave me that message."
With stored lookups off, every address in the circle was refused under the red banner.

- An address the hub could not check (lookup off, no match, too rough, unusable) is no longer
  shown as "We do not deliver to this address". That red banner is only for an address the hub
  placed outside the area and for a customer marked no delivery. The others get an amber
  "Could not check this address". This replaces, for those reasons, the red banner put back
  on 2026-11-24.
- **Staff confirmation.** Where the menu has one active zone and no active no-delivery shape,
  the hub offers it (`confirmable`). Staff look at the map, where the picked suggestion's pin
  may be, and tap Deliver here. The POS sends the order event `DeliveryAreaConfirmed`, which
  names only the reason that was overridden. Who, the terminal and when are the event's
  envelope. The hub prices the delivery with that zone's fee; the fee rule is unchanged. It
  refuses the confirmation for an address it placed outside, with several zones or with a
  no-delivery shape.
- **The pin still never reaches the hub.** Decision 2 stands: the suggestion's position is not
  saved, not sent to the hub and not used for the area check or the fee. What the hub keeps is
  a person's confirmation, not a position, so nothing from a temporary Mapbox result is
  retained. The dispatch map still has no position for such an order.
