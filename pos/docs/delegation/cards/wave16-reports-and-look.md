# Wave 16: business reporting and the back-office look (w52, w53, w54, one after another)

Read `docs/delegation/WORKER_BRIEF.md` first, then "For everyone", then your own section.
Each worker works only in its own worktree `C:\Dev\cassidys-wt\<id>`.

## The owner's request (2026-11-13)

"the business reporting needs to be improved. For one thing, the business summary needs to
have the day's sales, sales by channel, menu mix, and breakdown by menu group, specialty,
ingredient, items. Think of any other reports the best Pizza POS has like delivery reports or
any other data that can be useful in analyses. Also make the backend look more like an
expensive SaaS. Plan each fix then execute sequentially with agents".

## What exists (survey of 2026-11-13; `docs/specifications/REPORTS.md` is the spec)

Hub routes under `/v1/reports/` (`sales`, `trend`, `operations`, `service`, `customers`,
`tips`, `labor`, `daily-close`), each with a contract in `packages/contracts/src/` and a store
in `packages/database/src/reports/`. Back office: `apps/admin/src/components/ReportsTab.tsx`
("Sales reports": six top figures, product mix by item and size, sales by hour, channels,
discounts, labor, downloads) plus `reports/TrendSection.tsx`, `OperationsSection.tsx`,
`ServiceSection.tsx`, `CustomerInsightsSection.tsx` and the chart kit `reports/charts.tsx`.

Gaps against the request: there is no "Business summary"; menu mix shares net only, not
units; category mix is buried in the trend section; no specialty view (a half-and-half is its
own row); toppings are a top 20 only; no items per order; only the trend section compares
with the period before; delivery has times per driver but no promised-against-actual, fees,
zones, distance or dayparts; trend, operations, service and customers have no CSV.

## The plan (in this order; each step is reviewed, checked and committed before the next)

1. **w52 Business summary** (hub and screen).
2. **w53 Delivery report, dayparts, coupons, comparisons and CSV for the rest.**
3. **w54 The back-office look** (last, so it restyles every screen once, including the new
   report sections and the recipe editor of wave 15).

## For everyone

- Money is integer cents. Reports only read. They follow the rules already in REPORTS.md
  (what "net" and "gross" mean, the business day, which orders count, that card refunds are
  not subtracted): read it and do not invent a second definition of a figure. A new figure
  must reconcile with an existing one in a test (for example the group breakdown sums to the
  product mix total to the cent).
- Never to be built (owner): inventory, food cost, gift cards, paid-outs, catering,
  table-side ordering, kiosk. No ingredient ounces-used or cost figures: counts only.
- Customer names and addresses are personal data: a report shows them only where an existing
  report already does and needs the same permission.
- Tests first; never weaken a test. A report test builds its orders through the stores, on
  PostgreSQL (`export TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test`,
  your own database suffix as the brief says; never the dev database).
- Do not edit: `apps/pos/**`, printing, `docs/PROGRESS.md`, `docs/OPEN_QUESTIONS.md`,
  `package.json` files (except where your section says so). Do not commit. Write files with
  the Write and Edit tools (shell heredocs mangle backslashes and apostrophes on this PC).
- Screen text: short, plain English for an owner who is not an accountant. Keep every
  existing section title, region label, tab name, `data-tip` and class name the tests use.
- At the end: `node scripts/dev/check-pkg.mjs <your packages>`, and a new file
  `scripts/dev/mutations/wave16-<id>.json` with at least ten planted bugs, all caught
  (`node scripts/dev/mutate.mjs --batch <file>`).
- Report in at most 300 words: what you built, files, tests and counts, what you could not
  do, assumptions, and every question only the owner can answer with the default you built.
  Longer notes in `.agent-drafts/<id>/NOTES.md`.

## w52: the Business summary

Tier: 4 Opus (money on reports).

**Build.** A new first section on the Reports screen, titled **Business summary**, for the
chosen date range (default Today), fed by one new route `GET /v1/reports/summary`
(`REPORTS_VIEW`, contract `packages/contracts/src/report-summary.ts`, store
`packages/database/src/reports/summary.ts`):

1. **The day's sales:** net sales, gross, discounts, tax, delivery fees, orders, average
   ticket, items per order, each with the change against the same-length period before
   (amount and percent; "no earlier sales to compare" when there are none).
2. **Sales by channel** (counter, phone, AI phone, web) and **by order type** (pickup,
   delivery, dine-in): orders, net, share of net, average ticket.
3. **Menu mix by menu group** (the menu's categories): units, share of units, net, share of
   net.
4. **By specialty pizza:** each specialty and build-your-own, counting a half-and-half as half
   of each (thirds and quarters likewise: use the existing portion weighting, twelfths), with
   units as whole-pizza equivalents, net attributed by the same share, and the size split.
5. **By ingredient:** every topping, not a top 20: times ordered as whole-pizza equivalents,
   split into "in a specialty's recipe" and "added by the customer", with extra and light
   counted, and removed ("no onion") shown as its own count. Reuse how `reports/trend.ts`
   expands a specialty's recipe from the menu version the order was priced on.
6. **By item:** every item and size: units, share of units, net, share of net (the product
   mix, with the unit share it lacks today), sortable by either.
- CSV download for each of 2 to 6, following the existing `/reports/sales/:file` pattern.
- Each table is a real table with a chart beside it only where it helps (use `charts.tsx`).

**You own:** the new contract, store and route (`apps/api/src/routes/report-summary.ts` and
its one registration line in `app.ts`, one export line in the contracts and database
indexes), new `apps/admin/src/components/reports/SummarySection.tsx` (+ css in the existing
report stylesheets), the smallest edit to `ReportsTab.tsx` and `reports/JumpNav.tsx` to place
it first, tests, and the REPORTS.md section.

**Done when:** store tests cover each breakdown with half-and-half, thirds, extra, light,
removed toppings, a discounted order, a cancelled order (not counted), two channels, two
order types and an empty range; each breakdown reconciles to the sales report totals to the
cent; permission and CSV tests; screen tests by role and text; planted bugs caught.

## w53: delivery report, dayparts, coupons, comparisons, CSV

Tier: 4 Opus. Starts after w52 is committed (base: that commit).

**Build.**
1. **Delivery report** (new section "Deliveries", route `GET /v1/reports/delivery`):
   deliveries, delivery sales and share of all sales, delivery fees collected, average
   delivery ticket; **promised against actual** (`orders.promised_at` against the stop's
   `delivered_at`): on time percent, average minutes late, the late list (order number,
   promised, delivered, minutes late; no customer name); **by driver**: deliveries, runs,
   stops per run, average on-road and door-to-door minutes, on time percent; **by zone** (the
   zone recorded with the order's delivery evidence); **by distance** from the shop in
   straight-line miles (under 1, 1 to 2, 2 to 3, over 3; only orders with a stored position;
   say how many had none); **by hour**. Tips per driver stay out, as REPORTS.md decided.
2. **Dayparts** on the summary: lunch, afternoon, dinner, late, with hours kept in the shop's
   settings (defaults 11 to 2, 2 to 5, 5 to 9, 9 to close; an owner question).
3. **Coupons and discounts:** per coupon or discount: times used, discount given, net sales
   of the orders that used it, average ticket with it against without.
4. **Compared with the period before** on the operations, service and customer sections,
   using the same helper as the summary.
5. **CSV** for trend, operations, service, customers and delivery.
6. **Carried from the review of w52** (each with a test first):
   - One shared topping tally: `IngredientTally` in `reports/summary.ts` is a copy of
     `ToppingTally` in `reports/trend.ts`. Make both reports call one implementation.
   - On a split pizza, an extra or added topping on the WHOLE pizza that is also in one
     half's recipe is counted on top of the recipe (half Combination, half Cheese, extra
     pepperoni on the whole gives 1.5 pizzas of pepperoni). Decide the right count, make both
     reports agree, and log the choice as an owner question with the default built.
   - `packages/domain/src/reports/csv.ts`: a cell such as `-1+1` passes without the leading
     apostrophe and a spreadsheet would evaluate it. Close it for every CSV (you own this
     file for that fix only).
   - A CSV download rebuilds the whole report; on a year range that is six heavy rebuilds.
     Compute only the section asked for.
   - The size split in the pizzas table is keyed by the size's name; key it by the size id.
   - Say under a share column that shares are rounded and may not add to exactly 100%.

**You own:** the new contract, store and route for delivery; additions to the summary files
from w52; the smallest edits to the existing report sections for comparisons and CSV links;
tests; REPORTS.md.

## w54: the back-office look ("more like an expensive SaaS")

Tier: 4 Opus (design judgement across every screen). Starts after w53 and wave 15 (the
recipe editor) are committed.

**Read first:** the Impeccable skill, read-only from the lead's checkout (it is not in your
worktree): `C:\Dev\cassidys-pos\.agents\skills\impeccable\SKILL.md` and the references it
points to for a product UI; `.agents/skills/cassidys-ui-review/SKILL.md`;
`apps/admin/src/styles.css`, `dashboard.css`, `App.tsx` (the shell), `fields.tsx`,
`reports/charts.css`.

**Build.** A restyle, not a rebuild: the same screens, labels, roles, tab names and flows.
- Write `apps/admin/DESIGN.md` first (one page): the direction, type scale, colour roles,
  spacing, elevation, table, form, chart and empty-state rules. Cassidy's maroon and gold
  stay the brand; the look should read as a calm, precise business product: a clear type
  hierarchy, generous but consistent spacing, quiet surfaces, tables that scan (aligned
  numbers, tabular figures, sticky headers, zebra or hairlines but not both), restrained
  colour (accent for action and state only), real focus rings, considered empty, loading and
  error states, and charts that share one palette.
- One token layer (CSS variables) that every stylesheet uses; remove one-off colours and
  sizes. A light theme only unless a dark one costs almost nothing.
- The shell (sidebar, top bar, page header with title, range and actions), cards, tables,
  buttons, fields, banners, badges, chips, toggles, the report figures and charts, the sign-in
  page, and the menu editor's lists and forms.
- Typeface: you may add one open-licensed variable font as a bundled package to
  `apps/admin/package.json` (for example through `pnpm --filter @cassidys/app-admin add`), so
  it works with no internet and under the hub's page policy (`font-src 'self' data:`); no
  font or script from another site. Say which and why in DESIGN.md.
- Keep: 56 px touch targets where the POS shares a control, at least 44 px elsewhere;
  WCAG AA contrast; keyboard use; reduced motion respected; works at 1280 x 800 and 1024 x 768.
- Seen by the browser verifier and yours to fix: the Recipes table (wave 15) is 790 px wide
  in a 715 px box at 1280 x 900 and scrolls sideways; the Reports page scrolls sideways by a
  few pixels at 1280 (links whose right edge passes the page).
- No thick coloured side borders on cards, no gradients on text, no decorative glass, no
  emoji as icons.

**You own:** `apps/admin/src/**/*.css`, `apps/admin/DESIGN.md`, class and markup changes in
`apps/admin/src/**/*.tsx` that the restyle needs (never a label, role, route or behaviour),
`apps/admin/package.json` and the lockfile for the one font, and tests only where a class
name they assert on had to change (list each in your report with the reason).

**Done when:** `node scripts/dev/check-pkg.mjs app-admin` passes; every existing admin test
passes with at most the listed class-name updates; a short before and after list per screen
in NOTES.md for the browser verifier to walk.
