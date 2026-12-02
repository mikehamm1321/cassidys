# Wave 10: four new reports (shared rules for w40 to w43)

Read `docs/delegation/WORKER_BRIEF.md` first, then this page, then your own card (in the
lead's message). The owner asked the lead to compare our reporting with the best modern pizza
POS systems and close the gaps. Each of you builds one report end to end.

## The seams are placed (commit fe6fe2b). Fill your own files only

| Report | Contract | Store | Route (registered under /v1) | Section on the Reports view |
|---|---|---|---|---|
| trend (w40) | `packages/contracts/src/report-trend.ts` | `packages/database/src/reports/trend.ts` | `apps/api/src/routes/report-trend.ts` (`reportTrendRoutes`) | `apps/admin/src/components/reports/TrendSection.tsx` |
| operations (w41) | `report-operations.ts` | `reports/operations.ts` | `report-operations.ts` (`reportOperationsRoutes`) | `OperationsSection.tsx` |
| service (w42) | `report-service.ts` | `reports/service.ts` | `report-service.ts` (`reportServiceRoutes`) | `ServiceSection.tsx` |
| customers (w43) | `report-customers.ts` | `reports/customers.ts` | `report-customers.ts` (`reportCustomersRoutes`) | `CustomerInsightsSection.tsx` |

All four are exported, registered and mounted already (`ReportsTab.tsx` passes `from` and `to`,
business dates `YYYY-MM-DD`). Keep the exported names. You may add new files beside yours: an
admin API file `apps/admin/src/api/report-<name>.ts`, a CSS file
`apps/admin/src/components/reports/<name>.css` imported by your section, and your tests
(`apps/api/test/report-<name>-pg.test.ts`, `packages/database/test/report-<name>.test.ts`,
`apps/admin/test/report-<name>.test.tsx`). Do not edit `ReportsTab.tsx`, `App.tsx`,
`dashboard.css`, `styles.css`, `charts.tsx`, `charts.css`, any `index.ts`, `app.ts`, the
existing `reports.ts` files, or another worker's files. No migration: these are read-only
reports over existing tables. If you truly need an index or a column, say so in your report.

## Rules for every report

- **Read-only.** No writes, no audit row, no idempotency key. `GET /v1/reports/<name>?from&to`,
  permission `REPORTS_VIEW` (follow `apps/api/src/routes/reports.ts` and
  `packages/database/src/reports/sales.ts` for the query schema, the 366-day limit, the
  location scoping and the error style; reuse `SalesReportQuerySchema` if it fits).
- **The same counting as the sales report**, so figures agree with it: orders with a business
  date in the range that are not DRAFT or CANCELLED; gross is before discounts, net is gross
  minus discounts, before tax and fees. Read how `sales.ts` does it and reuse its fragment's
  logic. A figure of yours that should equal a sales-report figure must equal it: test that.
- **Money is integer cents; shares and rates are basis points (integers); times are whole
  seconds or minutes.** No floats in the contract. Strict zod schemas.
- **Scoped to the location** in every query. Hours and weekdays in the shop's time zone.
- **A snapshot:** run your queries in one repeatable-read read-only transaction if another
  report store here does (look at `tips.ts`), so the parts of one report agree.
- **Tests first,** with real PostgreSQL as the neighbouring report tests do: seed orders
  through the same helpers they use; cover an empty range, a cancelled order left out, the
  range edges (the business day runs to the 4 AM cutoff), another location's data left out,
  and each figure against a hand-counted expectation.
- Removed features stay removed: no inventory or food cost, no gift cards, no paid-outs.

## The screen

- Draw only with `apps/admin/src/components/reports/charts.tsx` (`Panel`, `Stat`, `Delta`,
  `ColumnChart`, `RankBars`, `HeatGrid`, `minutesText`, `dollarsText`, `percentText`) and the
  existing classes (`reports-totals`, `reports-figure`, `grid-table reports-table`, `num`,
  `table-scroll`, `banner banner-error`, `loading`, `muted`, `rc-pair`). Read both files first.
  One hue (maroon) for the chosen dates, grey for the dates before; never a second colour for
  decoration. Every chart has its numbers in a table or in hover text as the kit does.
- Fetch with `useQuery` as `LaborSection` in `ReportsTab.tsx` does (`retry: false`), show
  `Loading ...` while pending, the error in a `banner banner-error` with `role="alert"`, and
  render nothing at all when the range has no data for your report.
- Each `Panel` needs a unique `id` and a plain title. Under the title, one short `note` that
  says in plain words what is counted (an owner reads this, not an engineer). Sentence case,
  no jargon ("Net sales", not "netCents"; "Orders taken", not "attributed orders").
- Keep it to what an owner acts on. Three or four panels at most.

## Report back (at most 300 words)

As the brief says, plus: the exact route, the fields of your contract in one line each, and
every assumption about what a figure means.
