# ProfitPlus sales export (M9-T06)

The owner keeps inventory, recipes and counts in ProfitPlus (Q-13, answered 2026-11-09:
"Yes, use ProfitPlus"). The POS does not keep a second inventory; it hands ProfitPlus
what sold, in the shape a recipe-based system needs to work out what was used.

**Layout status:** default. We have not seen a ProfitPlus import file yet. When the owner
sends one (or a screenshot of its import screen), the columns are renamed or reordered to
match; the counting below stays.

## Getting the file

- Admin app → **Reports** → pick the dates → **For ProfitPlus** → **Download for
  ProfitPlus**. Managers and the owner (`REPORTS_VIEW`).
- Or `GET /v1/reports/profitplus.csv?from=YYYY-MM-DD&to=YYYY-MM-DD` with a staff
  session; at most 366 days. File name: `profitplus-sales-<from>-to-<to>.csv`.

## What is counted

The same orders as the sales reports: sent orders whose business date (to 4 AM) is in the
range, not drafts and not cancelled orders. Each order is read as last saved (its newest
revision), with names from the menu version it was priced on.

## Columns

| Column | Meaning |
|---|---|
| Date | Business date |
| Sold or waste | `Sold`, or `Waste`: made, then the order was cancelled (no sales) |
| Type | `Item` or `Modifier` |
| Code | The menu id (`pizza_combination`, `pepperoni`). Stable when a name changes; map recipes to this |
| Name | The name on that day's menu |
| Size code, Size | `large`, `Large`. Toppings are by size because a large uses more than a small |
| Action | Modifiers only (below) |
| Quantity | How many, portion-weighted, up to three decimals |
| Net sales | Items only: after discounts, before tax, in dollars |

One row per date, type, code, size and action, added up over the day. Items come first,
then modifiers, each by name.

## Counting rules

- **Waste (risk R-06):** an order cancelled after it was sent to the kitchen used food.
  Its items and toppings are listed the same way with `Waste` and no sales, on the date it
  was sent. An order cancelled before the kitchen got it is not listed.

- **Items.** One row per item and size sold. A **split pizza counts as its sections**:
  "½ Combination / ½ Hawaiian" is 0.5 Combination and 0.5 Hawaiian of that size, so
  ProfitPlus applies each recipe to half a pizza. Thirds are 0.333 and quarters 0.25;
  they are added up exactly before rounding, so three thirds make 1. The split pizza's net
  is shared equally between its sections, the odd cent to the first.
- **Modifiers** are what changed from the item's own recipe, so ProfitPlus's recipe for
  "Large Combination" covers the toppings it always has.

  | Action | Means | Example |
  |---|---|---|
  | Default | A group default nobody changed | Regular crust, sauced wings |
  | Add | Added | Pepperoni on a cheese pizza; Pan crust; Coke as the soda flavour |
  | Extra, Double, Light | More or less of a topping | Extra cheese |
  | On side | Sent on the side | Ranch on the side |
  | No | Taken off | No onion on a Combination |
  | Substitute | Put on in place of a recipe topping | Bacon for ham |
  | Replaced | The recipe topping a substitution took off | The ham |

  A topping on half a pizza is 0.5; two of the same pizza count twice.
- **No money on modifier rows:** what toppings cost is already in the item's net, so the
  item rows add up to the sales report's net sales for the same dates.

## Not covered yet

- Refunds (M6-T09): a refunded order still counts here, as in the sales reports (the food
  was made); the money side is in the daily journal.
- Comps and staff meals have no separate row; they appear as sold items (a fully comped
  order with $0 net). Food thrown out for other reasons (dropped, burnt) is not recorded
  in the POS: ProfitPlus counts it.
- Combos and coupons only change the net; each item in a combo is its own item row.

## Tested

`packages/domain/test/profitplus.test.ts`: item and modifier rows, halves, a substitution's
Replaced row, thirds adding up to 1, quantity text. `apps/api/test/profitplus-pg.test.ts`:
real orders through the API on Cassidy's menu (discounted Combinations, a ½ Combination /
½ Hawaiian with bacon for ham, a Large Pan Cheese with pepperoni, a draft, a cancelled
order, an order the day before); every row checked against the price list, and the item
rows add up to the sales report's net. `apps/admin/test/reports.test.tsx`: the download
button and its error. Seven planted bugs caught: split net to one section, no Replaced
row, defaults shown as Add, a section counted as a whole pizza, line quantity ignored on
modifiers, the first revision read instead of the latest, cancelled orders counted.
Checked by hand on the dev data: two ½ Combination / ½ Cheese pizzas became one
Combination and one Cheese, and the items added up to the report's $155.86.
