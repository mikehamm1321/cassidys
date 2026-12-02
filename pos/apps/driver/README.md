# @cassidys/app-driver

M5-T09a operational driver app. Start with `pnpm --filter @cassidys/app-driver dev`
on localhost:5177, with one hub on4000. Pair using `pnpm hub:pair`, then sign in
with the driver's PIN. The Vite proxy keeps credentials and API calls on the same
origin. This is a local-hub development app; off-site transport awaits ADR-0008.

The app shows only the signed-in driver's active run and ordered stops. Delivery
and return require confirmation; return waits until every stop is delivered.
Prices/payment labels come from the hub. No cash collection, settlement or new
fulfillment transitions are implemented. Failed deliveries need dispatch help;
Q-35 governs the future exception flow.

Commands persist as IDs/versions under staff/device-specific keys before sending.
Uncertain replies survive reload with the original command/key. No customer data
or PIN is persisted. Lock/idle/denial removes displayed contacts even if credential
cleanup fails. A returned run loses contact visibility before fallible local cleanup.
Network errors never claim a delivery succeeded; explicit retry confirms with the hub.

Navigation is a user-click-only Google Maps directions URL with the selected
address, no customer name/phone, no API key, no embedded map or geocoder call.
The link opens separately with no referrer; ordinary use sends no address externally
until the driver chooses it. Format checked against [Google's Maps URL documentation](https://developers.google.com/maps/documentation/urls/get-started)
on2026-11-08. This does not choose the Q-34 geocoding provider.

Tests: `node scripts/dev/check-pkg.mjs app-driver`. Live mobile scenario:
tests/e2e/README.md; acceptance evidence: docs/milestones/M5-T09-verification.md.
