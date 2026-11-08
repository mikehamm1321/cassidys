# Delivery zones and quotes — M5-T05

Q-06 still gates Cassidy's actual service area, fees, minimums and fee taxability.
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
of180° or more; dateline areas and holes are outside this local-shop representation.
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

## Next slices (not implemented by T05a)

T05b must resolve the order's saved, location-scoped customer/address on the hub;
terminals may not supply trusted coordinates or choose a cheaper zone. Use the
permanent geocode cache from T03 and distinguish insufficient precision, stale
cached evidence, absent provider and true outside area. A cache/provider answer
alone must not change an order. Order changes need event/revision/idempotency and
must prevent stale address/menu evidence from selecting a fee. Keep exact customer
snapshot semantics; private notes/contact fields never go to a provider.

Quote through the existing pricing engine, including zone minimum, delivery fee,
tax and errors. Preserve local ordering when internet is down; cached last-known
coordinates remain available, with age/precision visible. No real provider is
enabled before Q-34. Real fee/zone activation remains Q-06/H-MONEY-POLICY.

T05c adds operational delivery status/quote UI, empty/unresolved/outside/ambiguous
states, and actual browser verification. T05a's pure tests do not complete T05.
