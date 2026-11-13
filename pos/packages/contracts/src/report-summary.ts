import { z } from 'zod';
import { ChannelSchema, FulfillmentTypeSchema } from './menu';
import { ProductMixRowSchema, SalesReportQuerySchema, SalesTotalsSchema } from './reports';

const BusinessDateSchema = z.iso.date();

/**
 * Wave 16 business summary (GET /v1/reports/summary?from&to, REPORTS_VIEW): the day's sales
 * against the same number of days just before, sales by channel and by order type, the menu
 * mix by menu group, by pizza (specialty or build your own), by topping and by item.
 *
 * Counted exactly as the sales report counts (docs/specifications/REPORTS.md): orders with a
 * business date in the range that are not drafts or cancelled. Gross is line totals before
 * discounts; net is gross minus discounts, before tax and fees; card refunds are not
 * subtracted. A line's net is its total minus its share of discounts, as in the product mix,
 * so every breakdown adds up to the net sales to the cent. Money in integer cents, shares in
 * basis points (8811 = 88.11%), pizza and topping counts in twelfths of a whole pizza (a half
 * is 6, a third 4, a quarter 3), so halves, thirds and quarters add up exactly.
 */
export const SummaryReportQuerySchema = SalesReportQuerySchema;
export type SummaryReportQuery = z.infer<typeof SummaryReportQuerySchema>;

/** The CSV files: GET /v1/reports/summary/<section>.csv?from&to. */
export const SummaryReportSectionSchema = z.enum([
  'channels',
  'order-types',
  'menu-groups',
  'specialties',
  'ingredients',
  'items',
]);
export type SummaryReportSection = z.infer<typeof SummaryReportSectionSchema>;

const Cents = z.number().int();
const Count = z.number().int().min(0);
const Bps = z.number().int();

/**
 * One figure against the dates before: `change` is now − before; `changeBps` is that change
 * as a share of `before` (rounded half up), null when `before` is 0 (nothing to compare).
 */
export const SummaryChangeSchema = z
  .object({
    now: z.number().int(),
    before: z.number().int(),
    change: z.number().int(),
    changeBps: Bps.nullable(),
  })
  .strict();
export type SummaryChange = z.infer<typeof SummaryChangeSchema>;

/** The day's sales, each against the same-length period before. */
export const SummaryFiguresSchema = z
  .object({
    netCents: SummaryChangeSchema,
    grossCents: SummaryChangeSchema,
    discountCents: SummaryChangeSchema,
    taxCents: SummaryChangeSchema,
    /** Delivery fees charged (fees of kind DELIVERY; a service fee is not one). */
    deliveryFeeCents: SummaryChangeSchema,
    orders: SummaryChangeSchema,
    /** Net per order, rounded half up; 0 with no orders. */
    averageTicketCents: SummaryChangeSchema,
    /** Items (order line quantities) per order, in hundredths, rounded half up. */
    itemsPerOrderHundredths: SummaryChangeSchema,
  })
  .strict();
export type SummaryFigures = z.infer<typeof SummaryFiguresSchema>;

/** Orders by channel (counter, phone, AI phone, web); the four are always listed. */
export const SummaryChannelRowSchema = z
  .object({
    channel: ChannelSchema,
    orders: Count,
    netCents: Cents,
    /** Share of net sales. */
    shareBps: Bps,
    /** Net per order, rounded half up. */
    averageCents: Cents,
  })
  .strict();
export type SummaryChannelRow = z.infer<typeof SummaryChannelRowSchema>;

/** Orders by order type (pickup, delivery, dine-in); the three are always listed. */
export const SummaryOrderTypeRowSchema = z
  .object({
    fulfillmentType: FulfillmentTypeSchema,
    orders: Count,
    netCents: Cents,
    shareBps: Bps,
    averageCents: Cents,
  })
  .strict();
export type SummaryOrderTypeRow = z.infer<typeof SummaryOrderTypeRowSchema>;

/**
 * A menu group (the menu's category) of the line's item, from the menu version the order
 * was priced on, as the trend report finds it. A split pizza is its line's item (Cheese
 * Pizza: Build Your Own), as in the product mix. A line whose item is missing from that menu
 * is "Other" (`categoryId` null).
 */
export const SummaryGroupRowSchema = z
  .object({
    categoryId: z.string().nullable(),
    name: z.string(),
    units: Count,
    /** Share of all items sold. */
    unitShareBps: Bps,
    netCents: Cents,
    /** Share of net sales. */
    shareBps: Bps,
  })
  .strict();
export type SummaryGroupRow = z.infer<typeof SummaryGroupRowSchema>;

export const SummarySpecialtySizeSchema = z
  .object({ name: z.string(), unitsTwelfths: Count, netCents: Cents })
  .strict();
export type SummarySpecialtySize = z.infer<typeof SummarySpecialtySizeSchema>;

/**
 * One pizza on the menu: a specialty (it has a recipe) or build your own (no recipe). A
 * split pizza counts each section as that share of its pizza (a half-and-half is half of
 * each; thirds and quarters likewise), times the line's quantity; its line's net is shared
 * out the same way (to the cent: a leftover cent goes to the section with the larger
 * remainder, then the first). Units are whole-pizza equivalents in twelfths.
 */
export const SummarySpecialtyRowSchema = z
  .object({
    itemId: z.string(),
    name: z.string(),
    specialty: z.boolean(),
    unitsTwelfths: Count,
    /** Share of all pizzas sold. */
    unitShareBps: Bps,
    netCents: Cents,
    /** Share of the net sales of pizzas. */
    shareBps: Bps,
    /** By size (the size's name on the order line), most sold first. */
    sizes: z.array(SummarySpecialtySizeSchema),
  })
  .strict();
export type SummarySpecialtyRow = z.infer<typeof SummarySpecialtyRowSchema>;

/**
 * A topping on pizzas (a modifier in a `portionable` group, as the trend report counts
 * them), every one that was ordered or taken off. In twelfths of a whole pizza, times the
 * line's quantity. `timesTwelfths` = `recipeTwelfths` + `addedTwelfths`, and equals the trend
 * report's count: `recipeTwelfths` is a specialty's own topping left as it comes;
 * `addedTwelfths` is one the order names (added, swapped in, or a recipe topping made extra
 * or light). `extraTwelfths` (extra or double) and `lightTwelfths` are part of the times.
 * `removedTwelfths` ("No onion") is its own count, never part of the times.
 */
export const SummaryIngredientRowSchema = z
  .object({
    modifierId: z.string(),
    name: z.string(),
    timesTwelfths: Count,
    recipeTwelfths: Count,
    addedTwelfths: Count,
    extraTwelfths: Count,
    lightTwelfths: Count,
    removedTwelfths: Count,
  })
  .strict();
export type SummaryIngredientRow = z.infer<typeof SummaryIngredientRowSchema>;

/** The product mix row (item and size), with its share of the items sold. */
export const SummaryItemRowSchema = ProductMixRowSchema.extend({ unitShareBps: Bps }).strict();
export type SummaryItemRow = z.infer<typeof SummaryItemRowSchema>;

export const SummaryReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    /** The same number of days, ending the day before `from`. */
    previous: z.object({ from: BusinessDateSchema, to: BusinessDateSchema }).strict(),
    /** False when the dates before had no counted orders: "no earlier sales to compare". */
    hadPreviousSales: z.boolean(),
    /** The sales report's totals for these dates, unchanged. */
    totals: SalesTotalsSchema,
    figures: SummaryFiguresSchema,
    /** Largest net first. */
    channels: z.array(SummaryChannelRowSchema),
    /** Largest net first. */
    orderTypes: z.array(SummaryOrderTypeRowSchema),
    /** Largest net first. */
    groups: z.array(SummaryGroupRowSchema),
    /** Largest net first. */
    specialties: z.array(SummarySpecialtyRowSchema),
    /** Most times first. */
    ingredients: z.array(SummaryIngredientRowSchema),
    /** Largest net first, as the product mix. */
    items: z.array(SummaryItemRowSchema),
  })
  .strict();
export type SummaryReport = z.infer<typeof SummaryReportSchema>;
