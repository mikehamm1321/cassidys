import { z } from 'zod';
import { ChannelSchema, FulfillmentTypeSchema } from './menu';
import { DiscountRowSchema, ProductMixRowSchema, SalesTotalsSchema } from './reports';

const BusinessDateSchema = z.iso.date();

/**
 * Wave 16 business summary (GET /v1/reports/summary?from&to, REPORTS_VIEW): the day's sales
 * against the same number of days just before, sales by channel and by order type, the menu
 * mix by menu group, by pizza (specialty or build your own), by topping and by item.
 *
 * Counted exactly as the sales report counts (docs/specifications/REPORTS.md): orders with a
 * business date in the range that are not drafts or cancelled. Gross is line totals before
 * discounts; net is gross minus discounts, before tax and fees and before refunds. Refunds
 * (wave R1, Q-128) are their own figure, on the business day each was given, and net after
 * refunds is net minus them; no breakdown below takes refunds off. A line's net is its total minus its share of discounts, as in the product mix,
 * so every breakdown adds up to the net sales to the cent. Money in integer cents, shares in
 * basis points (8811 = 88.11%), pizza and topping counts in twelfths of a whole pizza (a half
 * is 6, a third 4, a quarter 3), so halves, thirds and quarters add up exactly.
 */
/**
 * RPT-R56 (audit G8): what the summary and the trend compare these dates with.
 * - `previous` (the default): the same number of days just before.
 * - `weekday4`: the same weekdays in the 4 weeks before. The dates are moved back by whole
 *   weeks: 7, 14, 21 and 28 days for a range of up to 7 days; a longer range moves by its
 *   length rounded up to whole weeks (a 10-day range by 14, 28, 42 and 56), so the earlier
 *   dates never overlap the chosen ones and keep their weekdays. A week with no counted
 *   orders is left out, and the figures are the average of the weeks used: money rounded
 *   half up to the cent, counts as decimals to one place (`beforeTenths`).
 * - `lastYear`: the same weekdays 52 weeks earlier (364 days back), so a Friday compares
 *   with a Friday.
 */
export const ReportCompareModeSchema = z.enum(['previous', 'weekday4', 'lastYear']);
export type ReportCompareMode = z.infer<typeof ReportCompareModeSchema>;

/** The query of the summary and the trend with the comparison (`&compare=`, default previous). */
export const ComparedReportQuerySchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    compare: ReportCompareModeSchema.optional(),
  })
  .strict();
export type ComparedReportQuery = z.infer<typeof ComparedReportQuerySchema>;

/** The summary's query: the dates (as the sales report) and, RPT-R56, the comparison. */
export const SummaryReportQuerySchema = ComparedReportQuerySchema;
export type SummaryReportQuery = z.infer<typeof SummaryReportQuerySchema>;

/** One of the date ranges compared with; `hadSales` when it had counted orders. */
export const ReportCompareRangeSchema = z
  .object({ from: BusinessDateSchema, to: BusinessDateSchema, hadSales: z.boolean() })
  .strict();
export type ReportCompareRange = z.infer<typeof ReportCompareRangeSchema>;

/**
 * What the figures were compared with: the mode, the ranges (one, or the 4 weeks nearest
 * first) and how many were used (weekday4: the weeks with counted orders, the average's
 * divisor; otherwise 1). Every delta label names this.
 */
export const ReportCompareSchema = z
  .object({
    mode: ReportCompareModeSchema,
    ranges: z.array(ReportCompareRangeSchema).min(1).max(4),
    used: z.number().int().min(0).max(4),
  })
  .strict();
export type ReportCompare = z.infer<typeof ReportCompareSchema>;

/** The CSV files: GET /v1/reports/summary/<section>.csv?from&to. */
export const SummaryReportSectionSchema = z.enum([
  'channels',
  'order-types',
  'menu-groups',
  'specialties',
  'ingredients',
  'items',
  'dayparts',
  'coupons',
  // RPT-S1/S2 (2026-12-01): a row per group and order type, per group and size, per topping
  // (or choice) and group and size.
  'menu-group-types',
  'menu-group-sizes',
  'ingredient-sizes',
  'choices',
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
    /**
     * RPT-R56: a count compared with an average (weekday4) is a decimal: `beforeTenths` is
     * the average in tenths (rounded half up; 10.3 orders is 103), `changeTenths` is now
     * minus it in tenths, and `changeBps` is taken against it. `before` and `change` stay
     * whole numbers (the average rounded half up) for a screen made before them.
     */
    beforeTenths: z.number().int().optional(),
    changeTenths: z.number().int().optional(),
  })
  .strict();
export type SummaryChange = z.infer<typeof SummaryChangeSchema>;

/**
 * Wave 16 (w53): the headline figures of the operations, service and customer reports
 * against the same number of days just before, made with the summary's one comparison
 * (`SummaryChange`). A figure is null when either side could not be measured (no kitchen
 * time, no customers). `hadPrevious` is false when the days before had no counted orders.
 */
export const ReportComparisonSchema = z
  .object({
    previous: z.object({ from: BusinessDateSchema, to: BusinessDateSchema }).strict(),
    hadPrevious: z.boolean(),
    figures: z.record(z.string(), SummaryChangeSchema.nullable()),
  })
  .strict();
export type ReportComparison = z.infer<typeof ReportComparisonSchema>;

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
    /**
     * Wave R1 (Q-128): refunds given on these dates, their count, and net minus them (the
     * sales report's totals). The hub always sends them; optional for older clients.
     */
    refundCents: SummaryChangeSchema.optional(),
    refundCount: SummaryChangeSchema.optional(),
    netAfterRefundsCents: SummaryChangeSchema.optional(),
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
 * RPT-S1 (owner, 2026-12-01, as SelbySoft's business summary): one menu group's sales of one
 * order type. Units are line quantities, net is the lines' net (after their share of
 * discounts), as the group itself counts them, so the three add up to the group.
 */
export const SummaryGroupTypeSchema = z
  .object({
    fulfillmentType: FulfillmentTypeSchema,
    units: Count,
    /** Share of the group's units. */
    unitShareBps: Bps,
    netCents: Cents,
    /** Share of the group's net. */
    shareBps: Bps,
    /** Net per unit, rounded half up; 0 with no units. */
    averagePriceCents: Cents,
  })
  .strict();
export type SummaryGroupType = z.infer<typeof SummaryGroupTypeSchema>;

/**
 * RPT-S1: one size inside a menu group (SelbySoft's "group size"). A pizza is listed by its
 * size (the order line's size id, so every Large pizza is one row), with "Pan" after it when
 * the line has the pan crust ("Large Pan"). Anything else is listed by its item, with the
 * size in brackets when the item comes in more than one ("Garlic Twists (Large)"); an item
 * sold in one size only is just its name ("Bread Sticks"). Names come from the newest menu
 * the row was sold on. Rows add up to the group.
 */
export const SummaryGroupSizeSchema = z
  .object({
    /** Stable within the group: `size:<sizeId>`, `size:<sizeId>:pan` or `item:<itemId>[:<sizeId>]`. */
    key: z.string(),
    name: z.string(),
    units: Count,
    /** Share of the group's units. */
    unitShareBps: Bps,
    netCents: Cents,
    /** Share of the group's net. */
    shareBps: Bps,
    averagePriceCents: Cents,
  })
  .strict();
export type SummaryGroupSize = z.infer<typeof SummaryGroupSizeSchema>;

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
    /**
     * RPT-S1: net per unit (rounded half up), the group by order type (pickup, delivery,
     * dine-in, always all three, in that order, then catering only when there was some) and
     * by size (largest net first). The hub
     * always sends them; optional so a screen built before them still reads.
     */
    averagePriceCents: Cents.optional(),
    byType: z.array(SummaryGroupTypeSchema).optional(),
    sizes: z.array(SummaryGroupSizeSchema).optional(),
  })
  .strict();
export type SummaryGroupRow = z.infer<typeof SummaryGroupRowSchema>;

/**
 * One size of a pizza, kept apart by the size's id (the order line's variant), so a renamed
 * size stays one row; `name` is its name on the newest menu it was sold on.
 */
export const SummarySpecialtySizeSchema = z
  .object({ variantId: z.string(), name: z.string(), unitsTwelfths: Count, netCents: Cents })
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
    /** By size (the order line's size id), most sold first. */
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
/**
 * RPT-S2 (owner, 2026-12-01, as SelbySoft's ingredient report): a topping's or choice's count
 * and the money charged for it inside one size of one menu group. Sizes are named and keyed
 * as the menu group sizes (`SummaryGroupSize`).
 */
export const SummaryIngredientSizeSchema = z
  .object({
    key: z.string(),
    name: z.string(),
    timesTwelfths: Count,
    chargedCents: Cents,
  })
  .strict();
export type SummaryIngredientSize = z.infer<typeof SummaryIngredientSizeSchema>;

/** RPT-S2: the same inside one menu group (the line's item's group), with its sizes. */
export const SummaryIngredientGroupSchema = z
  .object({
    categoryId: z.string().nullable(),
    name: z.string(),
    timesTwelfths: Count,
    chargedCents: Cents,
    /** Most times first. */
    sizes: z.array(SummaryIngredientSizeSchema),
  })
  .strict();
export type SummaryIngredientGroup = z.infer<typeof SummaryIngredientGroupSchema>;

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
    /**
     * RPT-S2: what the customer was charged for the topping (its price on the order line,
     * times the quantity, before discounts; a recipe topping is in the pizza's price, so 0),
     * and the times and charge by menu group and size (most times first). The groups add up
     * to the row. The hub always sends them; optional for older clients.
     */
    chargedCents: Cents.optional(),
    groups: z.array(SummaryIngredientGroupSchema).optional(),
  })
  .strict();
export type SummaryIngredientRow = z.infer<typeof SummaryIngredientRowSchema>;

/**
 * RPT-S2: every other choice on a line, so the ingredient report covers what SelbySoft's does
 * (a soda's flavour, a salad's dressing, a sandwich's extras and what it comes with, wing
 * style, and a pizza's crust, sauce and cheese choices). A modifier named on a priced line
 * that is not a pizza topping (those are `ingredients`). In twelfths: its portion (a whole is
 * 12) times the line's quantity. `defaultTwelfths` is the part that came with the item
 * without being asked for (a group's default, such as the mayo on a sandwich or the regular
 * crust); it is part of `timesTwelfths`. A removal ("No mayo") is `removedTwelfths` only.
 * A specialty pizza's own sauce in its recipe is not listed (it is part of that pizza).
 */
export const SummaryChoiceRowSchema = z
  .object({
    modifierId: z.string(),
    name: z.string(),
    timesTwelfths: Count,
    defaultTwelfths: Count,
    removedTwelfths: Count,
    /** Charged on the line, times the quantity, before discounts. */
    chargedCents: Cents,
    groups: z.array(SummaryIngredientGroupSchema),
  })
  .strict();
export type SummaryChoiceRow = z.infer<typeof SummaryChoiceRowSchema>;

/** The product mix row (item and size), with its share of the items sold. */
export const SummaryItemRowSchema = ProductMixRowSchema.extend({ unitShareBps: Bps }).strict();
export type SummaryItemRow = z.infer<typeof SummaryItemRowSchema>;

const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time such as 11:00');

/**
 * Wave 16 (w53): where the day's parts begin, in the shop's time zone, kept in the shop's
 * settings under `reportDayparts`. Each part runs to the next one's start; late runs to the
 * business day's end (the 4 AM cutoff). Orders sent before lunch (from the cutoff) are
 * "before lunch". The starts must come one after another from the cutoff; otherwise the
 * defaults apply. Defaults (owner question): lunch 11 to 2, afternoon 2 to 5, dinner 5 to 9,
 * late 9 to close.
 */
export const ReportDaypartsSettingsSchema = z
  .object({
    lunch: ClockTime,
    afternoon: ClockTime,
    dinner: ClockTime,
    late: ClockTime,
  })
  .strict();
export type ReportDaypartsSettings = z.infer<typeof ReportDaypartsSettingsSchema>;
export const DEFAULT_REPORT_DAYPARTS: ReportDaypartsSettings = {
  lunch: '11:00',
  afternoon: '14:00',
  dinner: '17:00',
  late: '21:00',
};
/** The settings key that holds the dayparts. */
export const REPORT_DAYPARTS_SETTING = 'reportDayparts';

export const DaypartSchema = z.enum(['EARLY', 'LUNCH', 'AFTERNOON', 'DINNER', 'LATE']);
export type Daypart = z.infer<typeof DaypartSchema>;

/**
 * A part of the day, by the time each order was sent (as the sales report's hourly section
 * finds it), so the parts add up to the hourly section. Always all five, in day order.
 */
export const SummaryDaypartRowSchema = z
  .object({
    daypart: DaypartSchema,
    /** "11:00" to "14:00"; the last ends at the business day's cutoff. */
    startsAt: ClockTime,
    endsAt: ClockTime,
    orders: Count,
    netCents: Cents,
    /** Share of net sales. */
    shareBps: Bps,
    averageCents: Cents,
  })
  .strict();
export type SummaryDaypartRow = z.infer<typeof SummaryDaypartRowSchema>;

/**
 * A coupon or discount, by kind and label as the sales report's discount section lists
 * them: times used, the discount given (positive), the orders it was on and their net sales,
 * and the average ticket of those orders against the other counted orders (null when every
 * order used it).
 */
export const SummaryCouponRowSchema = z
  .object({
    kind: DiscountRowSchema.shape.kind,
    label: z.string(),
    uses: Count,
    orders: Count,
    discountCents: Cents,
    netCents: Cents,
    averageCents: Cents,
    averageWithoutCents: Cents.nullable(),
  })
  .strict();
export type SummaryCouponRow = z.infer<typeof SummaryCouponRowSchema>;

export const SummaryReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    /**
     * The same number of days, ending the day before `from`. RPT-R56: with another
     * comparison, the dates compared with (weekday4: the nearest of the 4 weeks; all four are
     * in `compare`).
     */
    previous: z.object({ from: BusinessDateSchema, to: BusinessDateSchema }).strict(),
    /** False when the dates before had no counted orders: "no earlier sales to compare". */
    hadPreviousSales: z.boolean(),
    /** RPT-R56: what the figures are compared with. The hub always sends it. */
    compare: ReportCompareSchema.optional(),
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
    /** RPT-S2: the other choices, most times first. Optional for older clients. */
    choices: z.array(SummaryChoiceRowSchema).optional(),
    /** Largest net first, as the product mix. */
    items: z.array(SummaryItemRowSchema),
    /** Before lunch, lunch, afternoon, dinner, late, always all five. */
    dayparts: z.array(SummaryDaypartRowSchema),
    /** Largest discount first. */
    coupons: z.array(SummaryCouponRowSchema),
  })
  .strict();
export type SummaryReport = z.infer<typeof SummaryReportSchema>;
