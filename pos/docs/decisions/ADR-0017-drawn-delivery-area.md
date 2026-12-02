# ADR-0017: A drawn delivery area: no-delivery shapes and "first listed wins"

- **Status:** Accepted (engineering default for Q-69; the owner's real lines, fees and the overlap rule stay his, Q-70)
- **Date:** 2026-11-12
- **Related tasks:** wave 13 (delivery area editor); extends M5-T05a (zone matching), ADR-0010 (menu as a versioned document), ADR-0016 (the map)

## Context

The owner (2026-11-12, Q-69): "for now make the delivery radius 2 miles, but we will have to
customize it later it isn't an actual perfect circle there are staggered lines and areas we
do and don't go to".

What existed: delivery zones in the published menu (`delivery.zones`), each with a fee, a
minimum and a shape (circle with a centre, ZIP list, polygon, or a description). The hub's
`matchDeliveryZones` already checks an address against a polygon. Two things were missing
for a real area drawn by hand:

- **No way to leave a pocket out.** A polygon is one simple ring; holes were explicitly
  outside the model (DELIVERY_ZONES.md). "Areas we don't go to" inside the area could only be
  drawn by bending the outline around them.
- **Overlapping zones are AMBIGUOUS.** Two active zones that both contain an address block
  the delivery, because no rule had been chosen ("no cheapest/nearest rule is inferred").
  A nearer area with one fee inside a wider area with another, the usual way to charge by
  distance, cannot be drawn without a hole in the wider one.

Forces: the menu is a versioned document and every stored version must stay valid
(ADR-0010); the hub alone decides eligibility and the fee (BLUEPRINT §4); a wrong fee is a
money error, so nothing may be guessed; the owner draws with a finger on a map, so the model
has to match what he sees.

## Decision

1. **No-delivery shapes are their own list**, `delivery.noDeliveryAreas`: `{ id, name,
   points, active }`, optional, at most 50, the same polygon points as a zone (3 to 128
   `[longitude, latitude]` pairs). They are not zones: they have no fee, the pricing engine
   never sees them, and nothing that lists zones (online ordering, pricing suggestions, the
   route settings) changes.
2. **A no-delivery shape is cut out of every zone**, whatever the zone's kind. An address
   inside an active one is `OUTSIDE`. **Its edge and corners count as inside it** (not
   delivered to), the same boundary rule polygons already use.
3. **Nothing is guessed around a cut-out.** An active no-delivery shape whose lines cross is
   `UNRESOLVED / CONFIGURATION`, like a broken zone. An address with no position while any
   no-delivery shape is active is `UNRESOLVED / ADDRESS`, even when a ZIP zone matches,
   because the address might be in the pocket; the hub therefore looks the position up.
   No-delivery shapes alone are not a delivery area (`CONFIGURATION`, as with no zones).
4. **Overlaps are settled only when the menu says how**: `delivery.overlap`, optional, one
   value today, `FIRST_LISTED`: an address inside several active zones belongs to the one
   that comes first in `delivery.zones`. Absent, the result stays `AMBIGUOUS` exactly as
   before. An unreadable zone still blocks (`CONFIGURATION`) under either setting.
5. **The back office sets `FIRST_LISTED` only while every zone in use is a drawn shape.** It
   shows those shapes in that order with "Move up / Move down" and says in words that the
   higher shape is used, so the order is the owner's explicit choice on the screen. While
   the circle or another stored zone (a ZIP list) is in use beside a drawn shape, or no drawn
   shape is in use, the field is taken off: the owner cannot order those on the screen, an
   address inside both stays `AMBIGUOUS` (refused), and the section says so (independent
   review, 2026-11-12: the first version set the rule on any drawn shape, which let the
   circle's fee win an overlap nobody had ordered).
6. **Existing menus are untouched.** Both fields are optional with no default, so a stored
   menu parses to the same document and matches the same way. No migration.
7. **The editor never writes a shape the hub cannot check.** A change that would make a
   shape's lines cross or leave fewer than 3 corners is refused on the spot; a new shape
   enters the draft with its third corner. Saving is the existing draft and publish path.

## Alternatives considered

- **Holes inside a polygon** (GeoJSON interior rings). The standard representation, but a
  pocket that crosses two fee areas would have to be drawn twice, a hole can drift outside
  its ring, and every reader of `points` would change shape. Rejected for a flat list that
  applies to all zones.
- **A no-delivery flag on a zone.** One list, but every consumer of zones (pricing, online
  ordering's zone list, "does the shop deliver") would have to learn to skip them, and a
  missed one would price an order in a no-go area. Rejected: a separate list is safe by
  default.
- **Always first-listed.** Simpler, but it would silently change stored menus whose
  overlapping zones are AMBIGUOUS today into a fee nobody chose. Rejected for an explicit
  field.
- **Cheapest, smallest or nearest zone wins.** Each is a pricing policy inferred by code.
  Rejected; the listed order is visible and the owner's.
- **A numeric priority per zone.** Says the same as the list order with one more field to
  keep consistent. Rejected.

## Consequences

- The owner can draw the real area: several shapes with their own fee and minimum, pockets
  cut out, a near area inside a far one. It goes live only by publishing the menu.
- A menu with any active no-delivery shape needs a position for every delivery address, so
  delivery by ZIP alone no longer works offline for addresses the hub has never placed
  (it is blocked as "address not placed", not accepted blind). Menus without them are
  unchanged.
- `OUTSIDE` does not say whether the address was beyond the area or in a pocket; staff see
  the same "outside the delivery area". Naming the pocket is a follow-up if the owner wants it.
- The POS and dispatch maps draw delivery zones only; they do not draw the pockets yet
  (follow-up). The hub's answer on the screen is already right.
- Online ordering still lists zones by name when there is more than one; with several drawn
  shapes that list grows. Unchanged here, noted for M8.
- The back office page may now reach Mapbox for the map, with the same narrow allowance as
  the POS page and only while a public token is set (`apps/api/src/routes/apps.ts`). Scripts
  still load from the hub alone; the kitchen and driver pages are unchanged.
- The circle turned into a shape has 32 corners on the circle; its straight sides run up to
  about 50 feet inside a 2-mile circle.
- Two no-delivery shapes may not share an id (`MenuDocumentSchema`), like zones.
- Mapbox's own "Improve this map" link in the map's corner carries the public token in its
  address, as on every Mapbox map; the token is not in any text the back office writes.
- Owner questions: Q-70 (overlap rule, pocket edges, the real lines and fees).
