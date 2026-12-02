# ADR-0020: Ingredient variance in the POS, beside ProfitPlus

- **Status:** Accepted
- **Date:** 2026-11-29
- **Related:** Q-13 (inventory stays in ProfitPlus), Q-127 (this decision), the reporting audit
  `docs/audits/REPORTING_AUDIT_2026-11-29.md`, `docs/specifications/RECIPE_PORTIONS.md`,
  `docs/specifications/PROFITPLUS_EXPORT.md`

## Context

On 2026-11-09 (Q-13) the owner kept inventory, counts and recipes in ProfitPlus, and M9-T01 to
T05 (inventory schema, theoretical usage, counts, variance) were set aside. Since then the POS
has gained ingredient weights per recipe and size (`recipe_portions`, thousandths of an ounce),
loaded from the owner's files on 2026-11-11 and 2026-11-28, for the kitchen ticket.

Asked whether the POS should show the theoretical ounces used from those weights, the owner
answered on 2026-11-29: **"yes we want variance analysis in tandem with profitplus."**

## Decision

1. The POS works out **theoretical usage** for any date range: for every counted order (the
   sales reports' definition), the ounces of each ingredient its lines call for, using the same
   portion rules as the kitchen ticket (sizes, halves and thirds as shares, extra and light,
   removed toppings, the pan recipe). This is a read-only report and a CSV for ProfitPlus.
2. **Actual usage stays a ProfitPlus number.** A manager brings it into the POS for a period
   (a CSV upload, or typed in), with a cost per pound when known. The POS stores those rows in
   their own table and never keeps stock levels, receipts or counts of its own.
3. **Variance** = actual − theoretical, per ingredient, in ounces and percent, and in dollars
   when a cost is given (integer cents, half up). The report labels recorded waste or
   "not explained" only from what was imported. It never guesses.
4. No stock, purchasing, vendor or recipe-costing features: those remain ProfitPlus's job.

## Consequences

- One new table for imported actual usage, with an audited import.
- Theoretical usage uses the **current** recipe weights. Changing a weight changes past
  theoretical figures. The report says which weights it used and when they last changed. Keeping
  weight history is left until the owner asks for it.
- The CSV columns for the import are a default until ProfitPlus's own export is seen (Q-13's open
  half still stands).
