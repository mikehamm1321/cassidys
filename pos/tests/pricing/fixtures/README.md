# Golden pricing fixtures

Each `*.json` file here is one priced cart with its **hand-computed** expected result. The
runner (`pnpm test:pricing`, and `pnpm --filter @cassidys/test-pricing test`) prices the cart
with the engine and compares. Fixtures are the owner-readable spec of how Cassidy's prices
(BLUEPRINT §9.10).

## Rules for writing one

1. **Compute by hand, from the spec.** Work out every number from `docs/BLUEPRINT.md` §9 and
   the menu prices, and write the arithmetic in `notes`, one step per line. Never run the engine
   to get the expected numbers; the point is an independent check.
2. **Use the placeholder menu** (`"menu": { "kind": "placeholder" }`) unless the rule needs
   something it lacks; then use `"kind": "inline"` with a small complete document. Policy
   overrides go in `menu.policies`; hours, fee taxability and tax rates in `menu.patch`.
   **Cassidy's real menu** is `"kind": "cassidys"` (`packages/testing/src/menu/cassidys-menu.ts`,
   from `docs/discovery/CASSIDYS_MENU_AND_PRICING.md`); fixtures in `cassidys/` whose numbers come
   straight from that document are `verified` with `verifiedBy` naming it.
3. **One idea per fixture.** Small carts, one rule in focus, named in `tags`
   (see `REQUIRED_TAGS` in `src/fixture-schema.ts` for the vocabulary).
4. **Ids** are `AREA-TOPIC-NNN` in capitals (e.g. `PA-HALF-003`); unique across all files.
5. **Status** is `placeholder` until the owner has verified the numbers (M2-T17). Only the lead
   flips a fixture to `verified`, with `verifiedBy` and `verifiedOn`.
6. Rounding is half-up at the cent, once per step, exactly where §9 says.
7. **Free items:** `expected.complimentary`, when given, is the whole list. A free item the
   engine gives that the fixture does not name is a mismatch, so `"complimentary": []` says
   the order earns none (a delivery with only a pizza). Leave the key out to not check them.
   Each free item named also says **which lines earned it** (`sources`, required; owner,
   2026-11-24: the driver's receipt prints free ranch under the line it comes with):
   `"sources": [{ "lineId": "p", "quantity": 1 }, { "lineId": "w", "quantity": 4 }]`. It is
   the whole list, in the cart's line order, compared exactly. Work it out by hand: a
   per-unit grant counts on each line it matches, times that line's quantity; a per-order
   grant counts once, on the first line it matches; a line earning from two grants is one
   entry. A declined rule is `"sources": []`. A cart line with no `lineId` is `line-N` (its
   position, from 1). The counts must add up to `quantity` or the fixture is refused. Say
   the split in `notes`.

## Placeholder menu quick reference

Prices are in cents. Pizza sizes: `small` `medium` `large` `xlarge`.
`pizza_cheese` 1099 / 1399 / 1599 / 1899. Toppings (group `toppings`) tier A 125/150/200/250,
tier B 200/225/275/325, tier C 250/275/325/375 — see `packages/testing/src/menu/placeholder-menu.ts`
for every id, specialty recipe, combo, coupon, price rule, hours and zone. Tax rates are 0 in
the placeholder menu; use `menu.patch.taxRatesBps` to exercise tax.

## Shape

```json
{
  "id": "HH-HIGHER-001",
  "description": "Large half Combination / half custom pepperoni, extra cheese whole",
  "status": "placeholder",
  "tags": ["half:higher-half", "half:included-one-side"],
  "notes": [
    "Higher half: Combination large 2199 vs cheese large 1599 → 2199",
    "Pepperoni on the cheese half only: 200 × 1/2 = 100",
    "Extra cheese whole, not in either recipe: 2 halves × (150 × 1/2) = 150",
    "Subtotal 2199 + 100 + 150 = 2449; tax 0 (placeholder)"
  ],
  "menu": { "kind": "placeholder" },
  "context": { "at": "2026-11-07T19:00:00-08:00", "channel": "COUNTER", "fulfillmentType": "PICKUP" },
  "cart": { "lines": [ ... ] },
  "expected": { "ok": true, "subtotalCents": 2449, "totalCents": 2449 }
}
```
