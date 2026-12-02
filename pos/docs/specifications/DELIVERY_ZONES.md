# Delivery zones and quotes — M5-T05

The actual service area is still the owner's to draw (Q-69, Q-70). The owner set the
minimum and the tax on 2026-11-23 (Q-06): **$25.00** of food, and **the fee is taxed**. He
set the delivery fee on 2026-11-14: **$7.00** (700 cents), delivery orders only. A new delivery
shape in the back office starts at that fee when there is no zone yet (otherwise at the first
zone's), and `menu-update` sets a zone's fee to 700 only while it is still the 300 placeholder
(any other fee is the owner's, kept and named in the dry run), leaving minimums, shapes and
"fee not taxed" as they are.
Current tests use synthetic geometry and existing placeholder300-cent fee/1500-cent
minimum. No real boundaries or provider account are configured by this work.

## Foundation (T05a)

Published menu delivery zones remain the authoritative versioned fee/minimum
configuration from M2. Their existing shape field now supports explicit radius
centers and bounded longitude/latitude pairs. This extends the existing model;
there is no second independent pricing table or geographic service dependency.

`matchDeliveryZones(delivery, evidence)` is pure and returns:

- MATCH with a single zone ID; prices are still computed by packages/pricing.
- AMBIGUOUS with sorted zone IDs when multiple active zones include the address.
- OUTSIDE only when all active zones were evaluated and none contains the address.
- UNRESOLVED with CONFIGURATION or ADDRESS when eligibility cannot be established.

An inactive zone is ignored. No active zones, descriptive/unset shapes, absent
radius center or invalid polygon produce CONFIGURATION. Missing coordinates or
postal evidence produce ADDRESS. Unknown zones may overlap known matches, so an
otherwise matching zone does not override missing configuration/evidence. Array
order and fee amounts do not resolve overlap. Real overlapping-area priority needs
an explicit owner decision under Q-06; no cheapest/nearest rule is inferred.

Radius uses an explicit `{latitude, longitude}` center and great-circle distance
in statute miles (Haversine, mean Earth radius6371008.8m). This measures geographic
distance, not driving distance or road travel time. Boundary points are included.
Legacy radius shapes without a center remain valid stored menu data but cannot
automatically classify an address.

Polygon points are `[longitude, latitude]` in decimal degrees, consistent with
[RFC7946 positions](https://www.rfc-editor.org/rfc/rfc7946.html#section-3.1.1).
One simple exterior ring,3–128 points, either winding, optionally repeated closing
point. Concave polygons and boundary points are supported. Matching refuses zero
area, repeated interior vertices, edge crossings/backtracking and longitude spans
of180° or more; dateline areas and holes inside a ring are outside this local-shop
representation (pockets are separate no-delivery shapes, ADR-0017, below).
Coordinates are bounded to longitude±180/latitude±90. Edges are straight in lon/lat,
as described by [RFC7946 geometry](https://www.rfc-editor.org/rfc/rfc7946.html#section-3.1).
The containment calculation uses ray crossings plus an explicit boundary test.
The radius approach agrees with [Turf's documented Haversine distance](https://turfjs.org/docs/next/api/distance);
no new geometry package or remote call is needed for these bounded operations.

Postal zones have an explicit two-letter country, default US for backward-compatible
development data. US ZIP+4 compares its five-digit ZIP; malformed values are
unresolved. Other countries compare normalized uppercase postal codes within the
same country. A ZIP match is a whole configured postal area, never evidence of a
precise rooftop location.

## Delivery radius in the back office (wave 11)

Menu editor, Delivery section. The owner enters the shop's latitude and longitude (until a
lookup service is chosen, Q-34) and a radius in miles (above 0, at most 50), with the fee and
order minimum. It is saved in the menu draft as zone `delivery_radius`, a RADIUS_MILES shape
with a centre, and becomes the single active zone: other zones are kept but switched off,
because overlapping active zones make every address AMBIGUOUS. It takes effect when the menu
is published, through the same draft/publish path and permissions as every menu edit. "Turn
the radius off" switches that zone off in the draft. With no radius set nothing changes.

When an address cannot be located the hub still blocks it first: no lookup service or no
match is unresolved location (ADDRESS), and a street, ZIP or town centre instead of a rooftop
match is imprecise. Last-known rooftop coordinates are still used while the service is down.

**Staff confirmation (owner's note 9, 2026-11-25).** "Not located" is not "outside". For the
"could not check" reasons (`ADDRESS_UNRESOLVED`, `IMPRECISE_LOCATION`, `LOCATION_UNRESOLVED`,
`INVALID_LOCATION`) the hub marks the verdict `confirmable: true` when the published menu has
exactly one active zone and no active no-delivery shape. The POS then shows an amber "Could not
check this address" with a Deliver here button; staff look at the map and tap it. That sends the
order edit `DeliveryAreaConfirmed { reason }`: no coordinates, the order event's envelope keeps
who, which terminal and when, and the revise call's Idempotency-Key makes a resend safe. The
hub accepts it only where its last check offered it, for the reason the cashier saw; it then
prices the delivery with that zone's own fee and minimum (`MATCH` with `confirmedByStaff:
true`) and keeps the confirmation with the order's delivery evidence (`staffConfirmation`:
reason, address id, customer version) while the address stays the same. A changed address or
customer file is checked afresh. The hub refuses a confirmation (422
`DELIVERY_NOT_CONFIRMABLE`) for an address it placed `OUTSIDE`, for `AMBIGUOUS`, with several
active zones (the fee would be a guess) and with any active no-delivery shape (the POS map does
not draw them, ADR-0017). If the hub later places the address outside, the confirmation no
longer counts. The red "We do not deliver to this address" is only for `OUTSIDE` and a customer
marked no delivery. Any staff member who may take the order may confirm; no manager PIN
(default, logged for the owner).

## Drawn delivery area: no-delivery shapes and overlap order (wave 13, ADR-0017)

Two optional fields on the menu's `delivery`; a menu without them matches exactly as above.

- `noDeliveryAreas`: up to 50 `{ id, name, points, active }`, the same polygon points as a
  zone. An address inside an active one, or on its edge or a corner, is OUTSIDE whatever
  zone contains it (circle, ZIP list or polygon). One whose lines cross gives CONFIGURATION.
  While any is active an address with no position gives ADDRESS, even if a ZIP zone matches,
  so the hub looks the position up (`needsCoordinates` in `apps/api/src/orders/delivery.ts`).
  They are never zones: no fee, never priced, not listed anywhere zones are.
- `overlap: 'FIRST_LISTED'`: an address inside several active zones belongs to the first of
  them in `zones`. Absent: AMBIGUOUS, as before. An unreadable zone still blocks.

Result order in `matchDeliveryZones`: CONFIGURATION, then ADDRESS, then OUTSIDE for a
no-delivery shape, then the overlap rule, then MATCH or OUTSIDE.

Back office, Menu, Delivery: a Mapbox map (public token from `GET /v1/map-config`) on which
the owner taps corners to draw delivery shapes (POLYGON zones with a fee and minimum) and
"we do not deliver here" shapes, drags a corner, taps "+" on a side for a new corner, and
deletes corners or shapes. Every shape is also a table of corner latitudes and longitudes
that can be typed, which is all that shows when there is no token, no internet or no WebGL.
The circle in use is drawn dashed and "Turn the circle into a shape" replaces it with a
32-corner polygon of the same fee and minimum (the circle is switched off, not deleted). A
change that would make lines cross, or leave fewer than 3 corners, is refused; a new shape
enters the draft with its third corner. While every zone in use is a drawn shape the editor sets `overlap: 'FIRST_LISTED'` and lists
them in that order with Move up and Move down; while the circle or another stored zone is
in use beside them it takes the field off and says that an address inside both is refused
(`withOverlapRule`). Code: `apps/admin/src/model/deliveryArea.ts`,
`apps/admin/src/components/sections/DeliveryShapesEditor.tsx`, `apps/admin/src/maps/`.

## Read-only order preview (T05b1)

`POST /v1/orders/:id/delivery-preview` accepts only expectedRevision. Requires
CUSTOMER_VIEW and ORDER_EDIT, a location-scoped draft, and the current version of
the attached customer profile. It uses the exact selected saved address, never a
caller-supplied coordinate or zone. The response includes order/revision, pinned
menu version, check time, eligibility, optional location evidence, optional quote
and notices. It does not change the draft, fulfillment, events or kitchen state.

MATCH identifies the unique zone and configured fee/minimum; the separate quote is
the pricing engine's DELIVERY-context result. A minimum-order or other pricing
error stays an explicit failed quote. OUTSIDE and AMBIGUOUS have no price. BLOCKED
reasons distinguish missing customer/address, NO_DELIVERY, incomplete configuration,
unresolved or imprecise location and invalid future-dated evidence. No zero-price
fallback. The endpoint quotes the pinned menu, even if a newer menu is published.

Postal-only zones require no provider call. Geometry requires ROOFTOP evidence;
street/postal/locality centroids are not accepted as proof of the selected address.
This conservative engineering default does not choose a real service boundary.
Last-known rooftop coordinates remain usable when the provider is unavailable,
with stale/source/timestamps and a visible notice. Future-dated records are blocked.
Provider input contains address components only, not customer names, phones, flags
or delivery instructions. Unexpected errors are sanitized before HTTP/logging.

The route rechecks order revision and customer version after lookup. A change during
the await requires reload/reselection instead of displaying a stale eligible quote.
Derived cache writes use the existing T03 permanence rules; no provider is activated.
API tests cover fresh/cache/stale fallback, fee/minimum, postal-only matching,
overlap/unconfigured/outside/imprecise cases, unchanged orders, forged coordinate
input, staff/location boundaries and customer/order changes during lookup.

## Order integration (T05b2)

Draft snapshots now carry QuoteResult; unpriceable deliveries retain cart/events and
NULL money (ADR-0012). The hub ignores terminal zone IDs as authority, resolves the
selected saved address against the order's pinned menu, and appends an internal
DeliveryZoneResolved event with menu/customer/address version, eligibility, location
source/precision/age and notices. Removing the customer clears eligibility; changing
to pickup clears delivery evidence. A terminal cannot submit this internal event.

Every pricing mutation and submission rechecks eligibility. Missing, blocked,
outside, ambiguous, imprecise or unconfigured addresses cannot become accepted
orders. Minimums, fees and tax remain the existing pricing engine's work. Repeat
preview uses fresh resolution against the current menu; confirmation repeats the
check and rejects a changed quote. Order menu versions must belong to the location.

The CRM version is checked before/after lookup, then locked and checked within the
order write transaction. Lock order is order row, number counter when allocating,
location, customer; this matches scheduled-paper and CRM write paths. Failed checks
roll back numbering/events/revisions. Production lifecycle steps preserve the saved
quote. Delivery coordinates/customer references are removed from all order replies
without CUSTOMER_VIEW, including idempotent mutation responses.

Positive postal/geometry/minimum/current-menu cases and stale profile/lookup/write
races are tested with synthetic isolated databases. Actual Edge checks exercise
forged-zone rejection and failed-draft reload against the local development hub.
No real provider is enabled before Q-34; actual areas/fees remain Q-06/H-MONEY-POLICY.

## POS delivery details (T05c)

Delivery details displays the confirmed saved address, eligibility, configured
minimum, quoted delivery fee (including waivers), lookup source/precision/date and
stale notices. Failed quotes remain explicit; queued changes hide old eligibility
and money. Recheck uses a normal audited FulfillmentSet, with no supplied zone.
Pickup preserves meal, note and scheduling while the hub clears delivery evidence.
Offline fulfillment intent is folded locally as well as cart intent, so later note
edits cannot undo an earlier pickup change during replay.

The per-line pizza builder can defer eligibility/minimum errors for delivery only,
showing no invented price. Other validation errors continue to block Done. The
full draft is priced by the hub after adding the line; submission still requires
successful full-order eligibility and pricing. See milestones/M5-T05-verification.md.

Real area/fee/minimum activation remains Q-06; provider/account/privacy/permanent
storage approval remains Q-34. No physical delivery operation was tested.
