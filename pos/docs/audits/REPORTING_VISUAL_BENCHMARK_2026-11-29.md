# Reporting visual benchmark, 2026-11-29

Visual and presentation only. Business logic and numbers are not judged here; see
[REPORTING_AUDIT_2026-11-29.md](REPORTING_AUDIT_2026-11-29.md). The comparison was made by a
helper agent and saved by the lead. The lead confirmed the print finding (item 1) in
`print.css`. The other findings are the helper's reading of the code.

## 1. What was seen

The owner's Drive zip (`Save_Pizza_POS_References_as_JPEG.zip`) holds a download script and
`sources.json` with 11 vendor image URLs. The script was **not run**. Each image was fetched
directly into a scratch folder outside the repo and opened there (all 11 returned HTTP 200).
Nothing was signed in to, submitted or copied into the repo. Most images are marketing or
help-centre captures with demo data.

| # | Vendor and screen | Quality | Image |
|---|---|---|---|
| 1 | HungerRush sales and labor dashboard | Small (750×500); shapes and colours clear | gdm-catalog-fmapi-prod.imgix.net/ProductScreenshot/03f6e2b2-… |
| 2 | SpeedLine "Today" analytics dashboard | Large (1200×956) | speedlinesolutions.com/hs-fs/hubfs/PC_with-dashboard.png |
| 3 | SpeedLine delivery maps | Medium; marketing collage, no real data | speedlinesolutions.com/…/LiveMaps-Visual-Dispatch-speedline-pos.jpg |
| 4 | Thrive store summary | Small (600×381), readable | thrivepos.com/hs-fs/hubfs/image (33).png |
| 5 | Thrive delivery dashboard | Small (600×597), readable | thrivepos.com/hs-fs/hubfs/image (34).png |
| 6 | Thrive delivery performance (driver table) | Medium (842×278), fully readable | thrivepos.uservoice.com/assets/100204350/1.png |
| 7 | Toast sales summary (tablet) and labor cost (phone) | Large (1536×1249) | images.ctfassets.net/…/img-toast-intl-fine-dining-03….png |
| 8 | Restaurant365 dashboard (video still) | Large (1920×1080) | i.vimeocdn.com/video/1189452844-… |
| 9 | Restaurant365 prime cost and P&L | Thumbnail (671×450): structure only, numbers unreadable | gdm-catalog-fmapi-prod.imgix.net/ProductScreenshot/0182261e-… |
| 10 | MarginEdge usage report | Large (2464×1554) | help.marginedge.com/hc/article_attachments/360097910014 |
| 11 | MarginEdge theoretical usage drill-down | Medium-large (897×805) | help.marginedge.com/hc/article_attachments/360021956274 |

## 2. How Cassidy's was seen

**From code and CSS only, not live.**

- The practice hub at port 4000 was not touched beyond one page load: the back office opens on
  "Pair this computer with the hub", and the helper did not enter a code.
- No throwaway hub was set up, because it would have had no orders to show.
- Files read: `tokens.css`, `dashboard.css`, `styles.css`, `print.css`, `charts.tsx`,
  `charts.css`, `trend.css`, `Compared`, `JumpNav`, `CsvButton`, `PrintHeading`, `ReportsTab`,
  `SummarySection`, `TrendSection`, `DeliverySection`, `DailyCloseTab`. The time clock,
  settlement, staffing and tips screens were read only for headings and banners.
- **Not checked:** spacing, truncation, wrapping at 1024×768 and where tooltips sit. These need
  a live look with seeded orders (item 14).

## 3. Findings by area

| Area | Best competitor | Cassidy's | Suggestion |
|---|---|---|---|
| KPI tiles | SpeedLine: big figures with "Same day last week" under each. MarginEdge: a coloured edge, an arrow pill and a footer ratio | 26px figure with a Delta pill (arrow, percent and a hidden word), as good or better on accessibility | Larger first row; tiles that jump to their table |
| Charts | Toast: one hue, y axis, hover tips | One maroon, grey previous period, faint grid, "Show the numbers", heat grid; cleaner than R365's rainbow pie | **Add y-axis values**; tips that work on touch, not only on hover |
| Tables | Right-aligned money, totals rows | Right-aligned tabular money and sticky headers match the best | Sort cues beyond the Items table; totals rows (only 3 tables have one) |
| Comparisons | "Same day last week" | Delta pills, `Compared` line, grey previous column (strong) | Same-weekday and last-year options (audit G8) |
| Drill-down | Thrive "Link to" buttons; MarginEdge per-item dialog | None | Numbers open the orders behind them (audit R5) |
| Date range | Toast: one compact range and filters | 4 presets and native date inputs | Add Last week and Last month presets, and say the range in plain words |
| Navigation | Grouped report menus | Sticky Jump-to bar | Highlight the current section and group the links (or tabs, audit R2) |
| Delivery and drivers | Thrive tiles and driver table | Matches Thrive's range (late list, drivers, zones, distance, hour, CSV) | Bars for zones and distance; a drivers' average row |
| Labor | Toast: labor cost beside sales bars | Table only, with good missing-rate and still-clocked-in banners | A labor % / labor-against-sales chart; a totals row |
| Food cost | MarginEdge tiles and equation-style drill-down | Not in the POS (ProfitPlus, Q-13) | See audit R-Q1 |
| Print and CSV | | CSV per table and a print heading are good | **Charts print blank (confirmed)**; no visible Print button |
| Freshness | Toast "Data as of" | Daily close has "As of" and Refresh; **Reports has neither** | Add "Updated 3:12 PM" and Refresh |
| Dark theme | | Light only; contrast documented | Low priority |
| Tablet and phone | | Breakpoints at 1100 and 860 px, tables and jump bar scroll | Touch-friendly chart tips; a live check at 1024×768 |

**Confirmed print bug:** `apps/admin/src/print.css` makes every background transparent and
outlines only `.reports-share-bar`, `.reports-bar` and `.rc-rank-bar`. The column chart
(`.rc-column-now`, `.rc-column-before` in `charts.css`), the legend swatches and the heat cells
are drawn only with backgrounds, so they print as nothing.

## 4. Ranked polish list

| # | Item | Effort | Files |
|---|---|---|---|
| 1 | Make charts and the heat grid print: outline the columns, and give heat cells a figure or pattern | S | `print.css`, `reports/charts.css`, `charts.tsx` |
| 2 | Add "Updated 3:12 PM" and a Refresh button on Reports | S | `ReportsTab.tsx`, `PrintHeading.tsx` |
| 3 | Y-axis values on `ColumnChart`, and tips that open on tap | M | `charts.tsx`, `charts.css`, `trend.css` |
| 4 | A visible Print button beside the range | S | `ReportsTab.tsx`, `dashboard.css` |
| 5 | Totals rows on the summary, driver and zone tables | S–M | `SummarySection.tsx`, `DeliverySection.tsx`, `ServiceSection.tsx`, `styles.css` |
| 6 | A larger first row of KPIs (34–40px) | S | `charts.tsx` (Stat), `dashboard.css` |
| 7 | Last week and Last month presets, and the range in plain words | S | `ReportsTab.tsx` |
| 8 | A labor chart and a totals row in the Labor panel | M | `ReportsTab.tsx` (LaborSection), `charts.tsx` |
| 9 | Sort cues on number columns, reusing the Items pattern | M | `SummarySection.tsx`, `OperationsSection.tsx`, `styles.css` |
| 10 | Drill-down: late-delivery numbers open the order, and a day sets the range to that day | M | `DeliverySection.tsx`, `TrendSection.tsx`, `ReportsTab.tsx` |
| 11 | Highlight the current section in the jump bar, and group its links | S–M | `JumpNav.tsx`, `dashboard.css` |
| 12 | Bars for zones and distance, and a drivers' average row | S | `DeliverySection.tsx`, `ServiceSection.tsx` |
| 13 | Tiles that link to their panels | M | `charts.tsx`, `SummarySection.tsx`, `TrendSection.tsx` |
| 14 | A live check at 1024×768 with seeded orders, and fixes for anything that wraps | S | `dashboard.css`, `charts.css` |
| 15 | Dark theme | L (low priority) | `tokens.css`, `print.css` |

**Already as good or better than the competitors; keep:**

- the one-hue palette with a grey comparison series
- Delta pills that don't rely on colour
- "Show the numbers" beside each chart
- CSV for each table
- sticky headers with right-aligned tabular money
- the warning banners
- the documented contrast figures
