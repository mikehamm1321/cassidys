# Ingredient usage and variance, beside ProfitPlus (ADR-0020)

Owner, 2026-11-29 (Q-127): "yes we want variance analysis in tandem with profitplus." The POS
works out the **theoretical** ounces of each ingredient from the recipe weights; ProfitPlus
keeps the stock, counts and receipts (Q-13) and says what was **actually** used; a manager
brings that number in, and the report shows the **variance** between them. The POS keeps no
stock levels, counts, receipts, vendors or recipe costs.

Contract: `packages/contracts/src/report-usage.ts`. Store: `packages/database/src/reports/usage.ts`.
Routes: `apps/api/src/routes/report-usage.ts`. Screen: `apps/admin/src/components/reports/UsageSection.tsx`.

## Theoretical usage

`GET /v1/reports/usage?from=YYYY-MM-DD&to=YYYY-MM-DD` (REPORTS_VIEW), at most 366 days, the
start not after the end (400 `REPORT_RANGE_INVALID`). Read only, in one repeatable-read
snapshot; no audit row, no idempotency key.

**What counts.** The sales reports' orders: business date (to the 4 AM cutoff) in the range,
not a draft, not cancelled; each order as last saved (its newest revision), read with the menu
version it was priced on. An order at 1:30 AM belongs to the day before. An order cancelled
after the kitchen made it is not counted (ProfitPlus's export lists it as waste); its food
shows up as variance.

**The ounces of a line** are the kitchen ticket's own: `kitchenAmounts` for a pizza,
`itemKitchenAmounts` for anything else, called as `routing.ts` calls them, with the line's own
kitchen modifiers from the pricing engine (`docs/specifications/RECIPE_PORTIONS.md`). So:

- a specialty uses its own recipe for the size; a build-your-own pizza its base (dough, sauce,
  cheese) and each added topping's build-your-own weight;
- halves, thirds and quarters take their share of each recipe; a topping on one half is half;
- extra is 1.5 times, light half, double twice (`EXTRA_PERCENT` …, owner to confirm, Q-67);
  extra or light of a recipe ingredient replaces its recipe amount;
- a removed topping uses none; taken off one half of a whole pizza, the other half keeps it;
- a pan pizza (`crust_pan`) takes a topping's weight from `byo_pan` when it has one for the size,
  else from `byo`; the base is still `byo`'s;
- a sandwich, twists, bread sticks or garlic bread: every row of its recipe for the size,
  less what was taken off; a pick (American, chips) its row's amount; a meat add-on on a meat
  sandwich 1.5 oz (`SANDWICH_EXTRA_MEAT`); salads none (owner, V-4);
- dough and pizza sauce count here even though the printed tag leaves them off;
- a line's ounces are for one item, times the line's quantity.

**Exact sums.** Weights are thousandths of an ounce ("milli-ounces"). The report reads the
recipe table 24 times larger, so every share and multiple is a whole number (a quarter of light
is 24 × ½ × ¼ = 3), and adds up in 24ths of a milli-ounce. Three thirds of 0.5 oz make exactly
0.5 oz (the ticket prints .167 three times). `theoretical24ths` is the exact figure;
`theoreticalMilliOunces` is it rounded half up, for display only.

**Ingredient keys.** Amounts are added up by the recipe table's ingredient key (a menu modifier
id such as `pepperoni`, or a plain name such as `Dough`), named by the newest menu that names
it. On an item that is not a pizza an add or pick is put to the recipe row it stands for (as
`itemKitchenAmounts` finds it), else its own id. The same food can sit under two keys (bacon
and the Pesto Chicken's `pc_bacon` choice; `ham` and a sandwich's `sw_add_ham` when the
sandwich has no ham row); they are listed apart, never merged by guess (open question below).

**Coverage**, so the figures are read for what they are:

- `noWeight`: counted items with no ounces at all (no recipe rows for the item or its size, a
  salad, a drink, an item in parts), with how many were sold;
- `missingWeights`: an ingredient on a counted item with no weight for its size (a recipe
  ingredient missing from the file, a topping added with no build-your-own weight, a pick with
  no row such as Swiss cheese): the ticket prints "?" or a blank there; not in the figures;
- `weighedQuantity`: items sold that had at least one weight.

**Weights.** Always the **current** weights (ADR-0020): changing a weight changes past
figures. `weights.lastSavedAt` is the newest `RECIPE_AMOUNTS_SAVED` audit entry (a back-office
save or `hub:setup ingredients --apply`). A full load from the recipe file
(`hub:setup recipes`) writes no audit entry, so it is not seen there; the screen says so when
nothing is on record.

`known` lists every ingredient key in the shop's recipes with its name: what an import can be
matched to.

## Actual usage from ProfitPlus

Table `usage_actuals` (migration `2026112901_usage_actuals.ts`): location, period (business
dates, inclusive), ingredient key and the name it was matched by, actual thousandths of an
ounce (≥ 0), cost in cents per pound (nullable, ≥ 0), source `CSV` or `TYPED`, who brought it
in, when, and the import's batch id. One row per location, period and ingredient.

- `GET /v1/reports/usage/actuals?from&to` (REPORTS_VIEW): `{ actuals: null | {…, rows} }` for
  exactly that period.
- `PUT /v1/reports/usage/actuals?from&to` (**DAY_CLOSE** and REPORTS_VIEW, Idempotency-Key):
  body `{ source, rows: [{ ingredientKey, ingredientName, actualMilliOunces, costCentsPerLb }] }`,
  1 to 500 rows, each ingredient once (capitals ignored; 400). Every key must be one of the shop's
  recipe ingredient keys (422 `USAGE_ACTUALS_INVALID`, naming the row). Under a per-period lock,
  in one transaction: the period's rows are replaced by these, and one audit entry
  `USAGE_ACTUALS_SAVED` (target `usage_actuals`, `<from>..<to>`) records the source, the new and
  old batch ids and the row counts. A retry with the same key is answered from the first save.
- `DELETE /v1/reports/usage/actuals?from&to` (the same two rights): removes the period's rows
  and writes `USAGE_ACTUALS_DELETED` when there were any; `{ deleted }`.

DAY_CLOSE is the managers' right to settle a reviewed period's figures (the daily close);
REPORTS_VIEW because the rows are report figures. Both are the owner's and managers' by
default; cashiers have neither.

### The import (on the screen)

Reports → Ingredient usage → **Import ProfitPlus usage**: pick the file (or paste it), or type
rows in. Nothing is saved until **Save**; the preview lists the rows that matched and every row
that did not, with the reason. Unmatched rows are never saved and never guessed.

Default columns until a ProfitPlus export is seen (Q-13, Q-127), named in the first row, any
order, capitals ignored:

| Column | Meaning |
|---|---|
| `ingredient` | An ingredient key or the ingredient's name in the POS |
| `actual_quantity` | How much was used in the period, e.g. `12.5`; thousands commas allowed |
| `unit` | `oz` or `lb` |
| `cost_per_unit` | Optional: dollars per that unit (`0.25` an ounce, `3.20` a pound), at most two decimals |

- A name matches an ingredient key first, else exactly one ingredient's name, capitals and
  surrounding spaces ignored. A name two ingredients share is listed ("use its code"); a near
  match is not a match.
- Quantities are read digit by digit (never through floating point) into thousandths of an
  ounce; a pound is 16,000. Anything finer than a thousandth of an ounce is rounded half up.
- Money is read by the back office's `parseMoney`; a cost per ounce is stored per pound (× 16).
- A second row for the same ingredient is listed, not added up.

## Variance

In the usage response when rows were brought in for **exactly** those dates (`variance`;
otherwise null). Per imported ingredient:

- theoretical (shown) and actual, in thousandths of an ounce;
- variance = actual − theoretical shown, so the row adds up; positive is more used than the
  recipes call for (unfavourable);
- percent = exact variance ÷ exact theoretical, in basis points, half away from zero; null when
  the theoretical is 0 (an ingredient only in ProfitPlus's rows shows theoretical 0);
- dollars = exact variance × cents per pound ÷ 16,000, half away from zero (±0.5¢ becomes ±1¢);
  null without a cost. With a whole-milli-ounce theoretical this is exactly
  variance milli-ounces × cents per pound ÷ 16,000.

An ingredient the POS used that the imported rows do not list has **no actual** (null), so no
variance: it is listed after the imported rows, most used first, and counted in
`totals.notImported`. A missing row is never taken for zero.

Sorted: largest unfavourable dollars first (no cost counts as $0), then the exact ounces, then
name. Totals over the imported rows: ounces, the rows' dollars added up, the unfavourable and
favourable dollars apart, and how many rows had a cost.

## CSV downloads

`GET /v1/reports/usage/usage.csv?from&to`: Ingredient, Code, Theoretical oz, Theoretical lb
(three decimals; pounds rounded half away from zero). `GET /v1/reports/usage/variance.csv`:
Ingredient, Code, Theoretical oz, Actual oz, Variance oz, Variance %, Cost per lb, Variance $
(blank where there is none); 404 when nothing was brought in for the dates. REPORTS_VIEW.

## Screen

A table per ingredient (recipes call for, oz and lb; ProfitPlus used; difference in oz, % and
$), the totals, the ten most over-used ingredients in dollars (`RankBars`), the coverage note,
the CSV buttons, and the import with its preview. Every number is the hub's.

## Open questions

- The import's columns are a default until a ProfitPlus export is seen (Q-13 still open).
- One food under two keys (`bacon` / `pc_bacon`, `ham` / `sw_add_ham`, `pepperoni` /
  `sw_add_pepperoni`): should the report add them together? Not merged until the owner says.
- Waste (orders cancelled after the kitchen made them) is not in theoretical usage; it shows as
  variance. Should it be listed apart, as the ProfitPlus export does?
- ProfitPlus costs with more than two decimals (per ounce) are refused by `parseMoney`.

## Tested

`packages/database/test/report-usage.test.ts` (the ticket's rules line by line, exact thirds,
variance and its rounding), `report-usage-store.test.ts` (counted orders, newest revision,
coverage, weights date, import, replace, remove, audit, table checks),
`apps/api/test/report-usage-pg.test.ts` (real orders through the pricing engine, a 1:30 AM
order, permissions, idempotency, CSVs), `apps/admin/test/report-usage.test.tsx` (file reading
and matching, the table, preview, save, remove, download).
