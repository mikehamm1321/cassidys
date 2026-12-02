# ADR-0004: One authoritative, pure pricing engine shared by every channel

- **Status:** Accepted
- **Date:** 2026-11-06
- **Related tasks:** M2 (all), M2-T15, M7-T03, M8-T03

## Context
Orders arrive from the counter, the phone, the AI phone agent, the website and later marketplaces. If each channel computes prices, they drift, and the AI agent could quote a different total than the register. Pizza pricing (portions, specialties, half-and-half, combos, coupons, time rules, tax) is the hardest logic in the system and the most valuable to get provably right.

## Decision
`packages/pricing` exposes `price(input, publishedMenu, context)` returning a `PricingResult`. It is **pure and deterministic**: no network, database, filesystem, clock or randomness (time is passed in as `context.at`). It returns itemized lines, adjustments, tax, totals, a human-readable `explanation[]` and structured errors. Every channel calls it through the hub (`POST /v1/orders/quote`); clients only display totals. Expected values in golden fixtures are computed by hand from the spec, never by running the engine.

## Alternatives considered
- **Pricing in the database (stored procedures):** harder to unit-test and to share with the AI agent's clarification flow. Rejected.
- **Per-client pricing with a shared library:** still risks version drift between deployed clients and the hub. Rejected; clients may *estimate* for UI responsiveness only if clearly marked and always replaced by the server quote.

## Consequences
- Good: a single place to test; the AI agent gets the same structured errors and explanations staff see; fixtures become a spec the owner can verify.
- Bad: every price display needs a round trip to the hub (LAN, p95 < 100 ms target) and a debounce in the UI.
- A lint rule (M1-T05) forbids IO imports in `packages/pricing`.
