# M2 Acceptance Report — Menu, pricing engine and menu admin

- **Date:** 2026-11-07
- **Lead:** Fable 5.1 (Claude Code)
- **HEAD:** `2052324` on `main` (26 commits since M1 closed at `17b1a14`)
- **Sign-off (H-MILESTONE):** self-review by the lead; the owner opted out of milestone sign-offs on 2026-11-07 (BLUEPRINT §16.3). Gates H-MONEY-POLICY and H-DATA still apply: every price in this milestone is a `placeholder`.

## Exit criterion (BLUEPRINT §17, M2)

> ≥200 fixtures pass (all rules), ≥50 owner-verified; quote endpoint live; admin can publish a menu.

| Part | Result |
|---|---|
| ≥200 golden fixtures pass, every rule covered | **Met.** 348/348 pass; 69/69 required rules covered (`pnpm test:pricing`) |
| ≥50 owner-verified fixtures | **Not met — carried as M2-T17.** 0 verified. Needs Q-01…Q-07 and the SP1 menu export from the owner; the fixture runner already distinguishes `placeholder` from `verified` |
| Quote endpoint live | **Met.** `POST /v1/orders/quote` against the published menu in Postgres; p95 2.7 ms on localhost (below) |
| Admin can publish a menu | **Met.** Exercised in a real browser against the live hub (below): draft edit → save → diff → publish → `GET /v1/menu` serves the new version |

Decision: M2 closes with T17 open. T17 is owner-paced work (verifying numbers against SP1 receipts) that does not block M3; M3's prerequisites are M2-T01…T11 and T15, all done.

## Tasks

| ID | Task | Status | Commit |
|---|---|---|---|
| M2-T01 | Menu document contract, cart/quote contracts, `menu_drafts` + `menu_versions`, ADR-0010 | done | `b2d57fd` |
| M2-T02 | Placeholder pizzeria menu fixture + `menuBuilder` (worker card) | done | `df1ee47` |
| M2-T03 | Engine core: validation pipeline, base pricing, defaults, tax, explanation | done | `ca002dc` |
| M2-T04/T05 | Portions and actions; topping counting (Q-02, Q-04) | done | `54a5dca` |
| M2-T06 | Specialty recipes: included toppings, removal credit, tiered substitutions | done | `dfafa7f` |
| M2-T07 | Half-and-half, three policies (Q-03) | done | `e9192cb` |
| M2-T08 | Combos: slots, coverage, included toppings, upgrades, windows, suggestions | done | `d0f98a8` |
| M2-T09 | Coupons, automatic deals, manual discounts, stacking (Q-05) | done | `11f4a0f` |
| M2-T10/T11 | Price rules, store hours, delivery and service fees, fee tax | done | `66cbed3` |
| M2-T12 | Golden fixture runner with coverage report | done | `14d99c4` |
| M2-T13 | 348 golden fixtures in six areas (four worker cards) | done | `78798b6`, `0ea076c`, `63ee11a`, `1c5988c` |
| M2-T14 | fast-check property tests, 31 tests at 1000 runs (worker card) | done | `1c5988c` |
| M2-T15 | `GET /v1/menu`, `POST /v1/orders/quote`, `pnpm db:seed` | done | `34baa82` |
| M2-T16 | Admin menu API + Vite/React menu editor (worker card for the UI) | done | `c91d8f0`, `f3e1687` |
| M2-T17 | Real menu import; owner verifies ≥50 fixtures against SP1 | **open (owner)** | — |
| M2-T18 | `MENU_PRICING_SPEC.md` finalized | partial: engine decisions recorded; owner answers pending | `1c5988c` |

Engine fixes forced by the fixture and property cards (all now pinned by tests and written into the spec): partial-portion REMOVE kept its portion (`2a9568d`); MONDAYMED limited to medium; combo coverage counts topping units by portion × action (a DOUBLE on a 1-topping slot is half covered); SUM_OF_HALVES rounds the pair once so ½A + ½A = A; discount and BOGO/FREE_ITEM/FIXED_PRICE_SET ties break by `lineId`, never cart position, so tax and totals are order-independent; FIXED_PRICE_SET shares its saving by unit price; `BELOW_DELIVERY_MINIMUM` points at `context.deliveryZoneId` (`1c5988c`).

## Tests

950 tests across the workspaces (`pnpm check`: 24 lint, 24 typecheck, 30 test tasks, boundaries 18/18).

| Workspace | Tests | Notes |
|---|---|---|
| `@cassidys/test-pricing` | 350 | 348 golden fixtures (hand-computed JSON with notes) + runner |
| `@cassidys/pricing` | 111 | 80 unit tests + 31 property tests (3 menus × 4 instants × channels × fulfillment) |
| `@cassidys/app-api` | 43 | menu, quote, admin-menu routes, idempotency, realtime, health |
| `@cassidys/app-admin` | 18 | 10 through the DOM against a scripted hub, 8 model/money/diff |
| `@cassidys/database` | 25 | migrations, MenuStore, outbox |
| `@cassidys/testing` | 42 | placeholder menu, builder, clock, ids |
| `@cassidys/contracts` | 10 | schema round-trips |
| `@cassidys/domain`, `realtime`, skeletons | 351 | unchanged from M1 (330 money, 7 realtime, 1 per skeleton) |

## Performance (dev PC, Docker Postgres, localhost)

- `POST /v1/orders/quote`, 3-line cart with portions, 300 sequential requests: **p50 1.5 ms, p95 2.7 ms, max 39.8 ms** (warm). BLUEPRINT §15.3 budgets are for the full POS round trip; the engine leaves almost all of it unspent.
- Property suite: 31 tests at 1000 runs in ≈2.5 s; whole pricing package 2.6 s.

## Demo

1. `docker compose -f infra/local/docker-compose.yml up -d` → `pnpm db:migrate` → `pnpm db:seed` (publishes the placeholder menu as version 1).
2. `pnpm --filter @cassidys/app-api dev` (hub on 4000) and `pnpm --filter @cassidys/app-admin dev` (editor on 5174; `/v1` proxied to the hub). Both are in `.claude/launch.json`.
3. In the editor: Toppings & modifiers → change Pepperoni large → **Save draft** (revision bumps) → **Changes** shows "Pepperoni large price $2.00 → $9.99" → **Publish**. `curl http://127.0.0.1:4000/v1/menu` returns the new version.
4. `curl -X POST http://127.0.0.1:4000/v1/orders/quote` with a cart returns totals, per-line components, adjustments, taxes and the plain-language explanation.
5. `pnpm test:pricing` prints the fixture report (pass count, verified/placeholder, coverage of the 69 required rules).

Done on 2026-11-07 against the live hub: draft revision 1 → edit → revision 2 → diff shown → revert → revision 3 → no differences → published version 2 (identical to 1) → `GET /v1/menu` version 2, 17 items.

## Known limitations

- **Every number is a placeholder.** No owner answers applied (Q-01…Q-07); tax 0% in fixtures; `verified` fixtures 0.
- Admin editor: hours, delivery zones and time-based price rules are read-only JSON; no authentication (M3-T02); API response shapes are typed by hand in `apps/admin/src/api/menu-admin.ts` until `packages/contracts` grows admin response schemas; not yet opened on a tablet-sized screen; no Playwright E2E (`tests/e2e`).
- Engine: combo suggestions fill slots greedily in cart order (which eligible line a suggestion names can depend on order; the suggested combo set does not); CC-COMBO-006 keeps two roundings (half-portion price, then half credit) — one cent at most, accepted; `requiresManager` is not asserted by the fixture runner (add in T17).
- Spec: §4 higher-tier substitution and §5 "extras under HIGHER_HALF" remain lead readings until the owner answers.

## Open questions affecting M3

Q-07 (manager PIN thresholds) for M3-T02; Q-14/Q-15 (business-day cutoff, order numbering) for M3-T04. M3 proceeds on the documented defaults.

## Delegation metrics (session 3)

7 task cards (T02 menu fixture, T13 × 4 fixture areas, T14 property tests, T16 admin UI); 7 accepted first time; 0 rejected; 0 commits by helpers; every output verified (no commits, owned paths only) and integrated by the lead. The hand-computed fixture cards and the property card found three engine bugs and four determinism/rounding defects between them, all fixed before integration.
