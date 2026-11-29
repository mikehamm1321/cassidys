import { z } from 'zod';
import { SalesReportQuerySchema } from './reports';

/**
 * ADR-0020 (Q-127, owner 2026-11-29: "yes we want variance analysis in tandem with
 * profitplus"): ingredient usage worked out by the POS beside the actual usage ProfitPlus
 * keeps. Spec: docs/specifications/USAGE_VARIANCE.md.
 *
 * - Theoretical usage: for every counted order (the sales reports' definition: business date
 *   in the range, not a draft, not cancelled, each order as last saved, on the menu version it
 *   was priced on), the ounces of each ingredient its lines call for, by the kitchen ticket's
 *   own portion rules (`kitchenAmounts`, `itemKitchenAmounts`) and the **current** recipe
 *   weights.
 * - Actual usage: rows a manager brings in from ProfitPlus for one period (a CSV read on the
 *   screen, or typed in), with a cost per pound when known. No stock, counts or receipts.
 * - Variance = actual − theoretical, per ingredient.
 *
 * Amounts are integer thousandths of an ounce ("milli-ounces"), as `recipe_portions` stores
 * them. Sums are kept exact in 24ths of a milli-ounce: halves, thirds and quarters, times
 * extra (1.5) or light (0.5), are all whole numbers of 24ths. Money is integer cents.
 */

/** GET /v1/reports/usage?from&to (REPORTS_VIEW), at most 366 days, as every report. */
export const UsageReportQuerySchema = SalesReportQuerySchema;
export type UsageReportQuery = z.infer<typeof UsageReportQuerySchema>;

/** The CSV files: GET /v1/reports/usage/<file>.csv?from&to. */
export const UsageReportSectionSchema = z.enum(['usage', 'variance']);
export type UsageReportSection = z.infer<typeof UsageReportSectionSchema>;

/** Exact sums are kept in this many parts of a milli-ounce (see the note above). */
export const USAGE_EXACT_PARTS = 24;
/** 16 ounces to the pound, 1,000 milli-ounces to the ounce. */
export const MILLI_OUNCES_PER_POUND = 16_000;
/** The largest actual a row takes: 2,000,000 oz (125,000 lb) for one period. */
export const USAGE_ACTUAL_MAX_MILLI_OUNCES = 2_000_000_000;
/** The largest cost a row takes: $100,000.00 a pound. */
export const USAGE_COST_MAX_CENTS_PER_LB = 10_000_000;
/** Rows in one import. */
export const USAGE_ACTUALS_MAX_ROWS = 500;
/** Audit actions (labels: `AUDIT_ACTION_LABELS` in audit.ts). */
export const USAGE_ACTUALS_SAVED_ACTION = 'USAGE_ACTUALS_SAVED';
export const USAGE_ACTUALS_DELETED_ACTION = 'USAGE_ACTUALS_DELETED';

const BusinessDateSchema = z.iso.date();
const Count = z.number().int().nonnegative();
const Cents = z.number().int();
/** As stored in `recipe_portions`: a menu modifier id, or a plain name such as "Dough". */
const IngredientKeySchema = z.string().min(1).max(120);
const NameSchema = z.string().min(1).max(120);

export const UsageSourceSchema = z.enum(['CSV', 'TYPED']);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

/** One ingredient's actual usage for the period, as brought in. */
export const UsageActualRowSchema = z
  .object({
    ingredientKey: IngredientKeySchema,
    /** The name the row was matched by (ProfitPlus's, or the POS's when typed). */
    ingredientName: z.string().trim().min(1).max(120),
    actualMilliOunces: z.number().int().min(0).max(USAGE_ACTUAL_MAX_MILLI_OUNCES),
    /** Cost per pound in cents; null when ProfitPlus's file gave none. */
    costCentsPerLb: z.number().int().min(0).max(USAGE_COST_MAX_CENTS_PER_LB).nullable(),
  })
  .strict();
export type UsageActualRow = z.infer<typeof UsageActualRowSchema>;

/**
 * PUT /v1/reports/usage/actuals?from&to (DAY_CLOSE and REPORTS_VIEW, Idempotency-Key): replaces
 * every row of exactly that period, in one transaction, with one audit entry. Each ingredient
 * once (capitals ignored); each key must be one of the shop's recipe ingredients.
 */
export const SaveUsageActualsRequestSchema = z
  .object({
    source: UsageSourceSchema,
    rows: z.array(UsageActualRowSchema).min(1).max(USAGE_ACTUALS_MAX_ROWS),
  })
  .strict()
  .superRefine((body, ctx) => {
    const seen = new Map<string, number>();
    body.rows.forEach((row, index) => {
      const key = row.ingredientKey.toLowerCase();
      const first = seen.get(key);
      if (first === undefined) seen.set(key, index);
      else
        ctx.addIssue({
          code: 'custom',
          path: ['rows', index, 'ingredientKey'],
          message: `Row ${String(index + 1)}: ${row.ingredientName} is already in row ${String(first + 1)}. List each ingredient once.`,
        });
    });
  });
export type SaveUsageActualsRequest = z.infer<typeof SaveUsageActualsRequestSchema>;

/** Who brought the rows in; null when the employee is no longer on file. */
const ImportedBySchema = z
  .object({ employeeId: z.uuid().nullable(), name: z.string().nullable() })
  .strict();

/** The rows stored for one period. */
export const UsageActualsSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    batchId: z.uuid(),
    source: UsageSourceSchema,
    importedAt: z.iso.datetime({ offset: true }),
    importedBy: ImportedBySchema,
    rows: z.array(UsageActualRowSchema),
  })
  .strict();
export type UsageActuals = z.infer<typeof UsageActualsSchema>;

/** GET and PUT /v1/reports/usage/actuals?from&to: null when none are stored for the period. */
export const UsageActualsResponseSchema = z
  .object({ actuals: UsageActualsSchema.nullable() })
  .strict();
export type UsageActualsResponse = z.infer<typeof UsageActualsResponseSchema>;

/** DELETE /v1/reports/usage/actuals?from&to: how many rows were removed (0: none were there). */
export const DeleteUsageActualsResponseSchema = z.object({ deleted: Count }).strict();
export type DeleteUsageActualsResponse = z.infer<typeof DeleteUsageActualsResponseSchema>;

/** One ingredient's theoretical usage. */
export const UsageIngredientRowSchema = z
  .object({
    ingredientKey: IngredientKeySchema,
    name: NameSchema,
    /** Rounded half up to the milli-ounce, for display. */
    theoreticalMilliOunces: Count,
    /** Exact, in 24ths of a milli-ounce. */
    theoretical24ths: Count,
  })
  .strict();
export type UsageIngredientRow = z.infer<typeof UsageIngredientRowSchema>;

/** Counted items with no ounces at all: no recipe rows for the item or its size (drinks too). */
export const UsageNoWeightRowSchema = z
  .object({
    itemId: z.string().min(1),
    itemName: z.string(),
    sizeKey: z.string().min(1),
    sizeName: z.string(),
    /** How many were sold (line quantities added up). */
    quantity: Count,
  })
  .strict();
export type UsageNoWeightRow = z.infer<typeof UsageNoWeightRowSchema>;

/**
 * An ingredient that was on counted items without a weight for their size: a topping added
 * with no build-your-own weight, a recipe ingredient missing from the file, a pick with no
 * row (the ticket prints "?" or a blank there). Not in the theoretical figures.
 */
export const UsageMissingWeightRowSchema = z
  .object({
    ingredientKey: IngredientKeySchema,
    name: NameSchema,
    itemId: z.string().min(1),
    itemName: z.string(),
    sizeKey: z.string().min(1),
    sizeName: z.string(),
    quantity: Count,
  })
  .strict();
export type UsageMissingWeightRow = z.infer<typeof UsageMissingWeightRowSchema>;

/**
 * One ingredient's variance; positive is more used than the recipes call for (unfavourable).
 * An ingredient the POS used that the import does not list has no actual (null), so no
 * variance: the POS never takes a missing row for zero.
 */
export const UsageVarianceRowSchema = z
  .object({
    ingredientKey: IngredientKeySchema,
    name: NameSchema,
    theoreticalMilliOunces: Count,
    /** Null: not in the imported rows. */
    actualMilliOunces: Count.nullable(),
    /** actual − theoretical (the rounded theoretical, so the row adds up); null with no actual. */
    varianceMilliOunces: z.number().int().nullable(),
    /** The exact variance against the exact theoretical, in basis points; null when it is 0. */
    varianceBps: z.number().int().nullable(),
    costCentsPerLb: Count.nullable(),
    /** Exact variance × cost per pound ÷ 16,000, half away from zero; null without a cost. */
    varianceCents: Cents.nullable(),
  })
  .strict();
export type UsageVarianceRow = z.infer<typeof UsageVarianceRowSchema>;

/** Over the imported rows only (an ingredient not imported is counted in `notImported`). */
export const UsageVarianceTotalsSchema = z
  .object({
    theoreticalMilliOunces: Count,
    actualMilliOunces: Count,
    varianceMilliOunces: z.number().int(),
    /** The rows' dollars added up (rows with a cost only). */
    varianceCents: Cents,
    /** Positive rows only, and negative rows only. */
    unfavourableCents: Cents,
    favourableCents: Cents,
    costed: Count,
    notCosted: Count,
    /** Ingredients the POS used that the import does not list. */
    notImported: Count,
  })
  .strict();
export type UsageVarianceTotals = z.infer<typeof UsageVarianceTotalsSchema>;

export const UsageVarianceSchema = z
  .object({
    batchId: z.uuid(),
    source: UsageSourceSchema,
    importedAt: z.iso.datetime({ offset: true }),
    importedBy: ImportedBySchema,
    /**
     * The imported rows, largest unfavourable dollars first (no cost counts as $0), then
     * ounces, then name; then the ingredients not imported, most used first.
     */
    rows: z.array(UsageVarianceRowSchema),
    totals: UsageVarianceTotalsSchema,
  })
  .strict();
export type UsageVariance = z.infer<typeof UsageVarianceSchema>;

export const UsageReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string().min(1),
    generatedAt: z.iso.datetime({ offset: true }),
    /**
     * Which weights: always the current ones (ADR-0020; no weight history is kept). The last
     * back-office or ingredient-list save, from the audit log; a full load from the recipe file
     * (`hub:setup recipes`) is not recorded there. Null when nothing was saved that way.
     */
    weights: z
      .object({
        basis: z.literal('CURRENT'),
        lastSavedAt: z.iso.datetime({ offset: true }).nullable(),
      })
      .strict(),
    /** Theoretical usage, most first; ingredients with none are left out. */
    usage: z.array(UsageIngredientRowSchema),
    /** Every ingredient in the shop's recipes, by name: what an import can be matched to. */
    known: z.array(z.object({ ingredientKey: IngredientKeySchema, name: NameSchema }).strict()),
    coverage: z
      .object({
        /** Items sold that had at least one weight. */
        weighedQuantity: Count,
        noWeight: z.array(UsageNoWeightRowSchema),
        missingWeights: z.array(UsageMissingWeightRowSchema),
      })
      .strict(),
    /** Present when actual usage was brought in for exactly these dates. */
    variance: UsageVarianceSchema.nullable(),
  })
  .strict();
export type UsageReport = z.infer<typeof UsageReportSchema>;
