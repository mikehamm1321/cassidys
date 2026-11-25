# Address lookup and local coordinates — M5-T03

**Status, 2026-11-12 (wave 12, ADR-0016): the provider is Mapbox (Q-34 answered).** With
`MAPBOX_TOKEN` in the hub's `.env`, suggestions come from Mapbox's temporary geocoding and are
never stored; the saved-address lookup below uses Mapbox's permanent geocoding and only when
`MAPBOX_STORED_LOOKUPS=on` (off by default, Q-68: it is billed). `GET /v1/map-config` gives a
terminal the public map token and the shop's position. Where the sections below say "no
provider is chosen", read them as the behaviour without a token. Setup and staff use:
[the delivery map runbook](../runbooks/delivery-map-setup.md).

Status, 2026-11-08: T03a is the provider-neutral hub/cache foundation. T03b,
the real provider adapter and activation, waits for Q-34. No provider is configured,
no external address request is made, and no account or payment method was created.
This implements BLUEPRINT M5-T03 without deciding delivery areas or fees (T05).

## Saved-address lookup

`POST /v1/customers/:id/addresses/:addressId/locate` requires a paired terminal,
staff with CUSTOMER_VIEW, an Idempotency-Key, and `{ expectedVersion }`. The hub
loads the saved customer in its own location and checks the profile version and
address ID. Caller-supplied coordinates or extra fields are rejected. Replies
include customerId, customerVersion, addressId and location. A consumer must
discard a reply if its current profile/address selection has changed.

The provider receives only line1, line2, city, region, postalCode and country.
Names, phones, private notes, instructions and internal IDs stay on the hub.
The saved address is never overwritten by a provider. A result is either MATCH
with coordinates and precision (ROOFTOP, STREET, POSTAL or LOCALITY), or UNRESOLVED
with NO_MATCH, AMBIGUOUS, NOT_CONFIGURED or UNAVAILABLE. A coordinate match is
not evidence that the address is deliverable or inside the shop's area.

This operation does not alter a customer or order. HTTP replay is bound to the
staff/device and still requires current CRM permission. A new intentional lookup
uses a new key; a retry of the same operation uses its original key. Lookup
responses may also be retained in the normal HTTP replay cache.

## Cache and failure behavior

The domain owns the Geocoder and GeocodeCache ports. The API orchestrates lookup;
the database package owns persistence. A future vendor adapter belongs in
packages/integrations. The production server supplies no adapter by default.

Cache keys include all six address fields, including apartment/unit. Only case,
Unicode compatibility normalization and whitespace are normalized; punctuation
and address components stay significant. PostgreSQL stores a SHA-256 key and
derived result, scoped by location. Hashing avoids another plaintext copy of the
address; it is not encryption or anonymization of location data.

Fresh cache avoids a network call. An unavailable or timed-out provider can return
the last known match for that exact address, marked source CACHE and stale true.
A changed address cannot inherit its old coordinates. An uncached address with
no provider is NOT_CONFIGURED; an attempted failed lookup is UNAVAILABLE.
NO_MATCH or AMBIGUOUS replaces the prior match so an outage cannot resurrect it.
Those negative results remain unresolved during an outage.

Concurrent requests for the same address share one in-flight call per hub service.
Calls default to a four-second timeout, abort on timeout, and ignore late replies.
Strict validation rejects invalid/out-of-range coordinates. A later-started stored
observation cannot be overwritten by an older one finishing late. Raw provider
or database exception detail is never returned or logged by this route.

T03a accepts only providers declaring explicit permanent-storage permission.
TEMPORARY providers are refused before receiving an address; schemas and the
database also reject temporary records. Freshness is not legal retention: this
implementation has no temporary-result expiry/purge mechanism and must not be
used for providers requiring one. The adapter's declaration is an engineering
guard, not proof of a licence. Activation requires the actual terms review.

## Address suggestions while typing (wave 11)

`POST /v1/address-suggestions` takes `{ text }` only: the street text typed so far, trimmed,
4 to 200 characters. Any other field (a customer id, name, phone, coordinates) is refused
with 400 before any lookup. It needs a staff session (issued on, and bound to, a paired
terminal) with CUSTOMER_VIEW, and is limited to 60 requests a minute per terminal (429
ADDRESS_SUGGEST_RATE_LIMITED with Retry-After). It takes no Idempotency-Key on purpose: a
replay record would store the typed address.

The domain owns the `AddressSuggester` port. The provider receives `{ text, near?, country,
limit: 5 }`, where `near` is the shop's own position (the route-suggestion setting, else the
delivery radius centre). Replies are `{ status: 'OK', suggestions }` with at most five
`{ line1, city, region, postalCode, coordinates? }`; anything malformed is dropped, extra
provider fields are stripped and repeats removed. With no provider the reply is
`{ status: 'NOT_CONFIGURED' }` and the POS form shows no list. A failure, a non-list answer or
a three-second timeout (the call is aborted) is 503 ADDRESS_SUGGEST_UNAVAILABLE with one fixed
message; the provider's own text is never returned or logged, and suggestions are not cached.
The production hub passes no suggester: no provider is chosen (Q-34) and no adapter is written.

The POS street box asks after a 300 ms pause in typing, cancels a request the cashier has
typed past, and offers the list as a combobox (arrow keys, Enter, Escape, tap; 56 px rows).
Picking one fills street, city, state and ZIP. The suggestion's coordinates are not saved:
the saved address is located by the lookup above, as before.

When the hub cannot locate the saved address (no stored lookup, no match, only a street-level
position), the suggestion's pin still shows on that terminal's map, and staff may confirm the
address by eye with Deliver here (owner's note 9, 2026-11-25; DELIVERY_ZONES.md). The
confirmation carries no coordinates: the pin never reaches the hub and is never used for the
area check or the fee.

## Provider research for Q-34

Checked official sources 2026-11-08. Terms and prices can change; these findings
guide engineering selection and do not establish legal permission for customer data.

| Candidate | Storage and operating considerations |
|---|---|
| Mapbox Permanent | Explicit permanent mode permits indefinite storage; default temporary mode cannot be cached. Requires a payment card or enterprise contract. Published permanent pricing starts at $5/1,000, without the temporary service's free tier. Confirm onboarding and query-retention terms before activation. [API](https://docs.mapbox.com/api/search/geocoding/#storing-geocoding-results), [pricing](https://www.mapbox.com/pricing), [privacy](https://www.mapbox.com/legal/privacy) |
| Geocodio US | Results may be retained beyond the agreement, subject to source licences. Published self-serve pricing includes 2,500 lookups/day, then $1/1,000. Standard queries are retained up to 45 days; Enterprise does not retain query text. Terms §6.6 excludes privacy-regulated data without a separate agreement. Whether customer addresses require that agreement must be resolved before use. [terms](https://www.geocod.io/terms-of-use), [pricing](https://www.geocod.io/pricing), [retention](https://www.geocod.io/data-retention-policy) |
| Google Geocoding | General coordinate caching is limited to 30 days. The newer indefinite exception is constrained to the initiating end user, cannot be shared across end users, and cannot substitute for future calls. Engineering inference: this does not establish permission for a shared offline POS cache. [service terms §6.3](https://cloud.google.com/maps-platform/terms/maps-service-terms), [policy](https://developers.google.com/maps/documentation/geocoding/policies) |

The public OSMF Nominatim service prohibits submitting personal/confidential data,
so it is excluded for customer-address lookup. This finding is specific to that
public service. [Usage policy](https://operations.osmfoundation.org/policies/nominatim/)

Recommendation: shortlist Mapbox Permanent and Geocodio with an applicable data
agreement. Choose only after confirming privacy terms, budget and required
attribution; then evaluate accuracy on authorized representative addresses. Avoid
guessing a provider's licence from a generic thirty-day cache setting. The owner
can also leave lookup disabled while the remaining local POS work proceeds.

## Verification

Domain tests cover minimal provider input and address-key changes. Service tests
cover cache reuse, outage fallback, negative results, disabled/temporary providers,
concurrent lookup, timeout/late reply and invalid coordinates. PostgreSQL tests
cover persistence across connections, location isolation and older-result races.
HTTP integration tests exercise permission/replay, saved-version validation,
strict input, foreign customers, restart without a provider and edited addresses.
All use synthetic addresses and an injected fake provider. This backend-only
subtask adds no visible screen; browser acceptance belongs to its later consumer.
