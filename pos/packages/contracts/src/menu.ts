import { z } from 'zod';
import { CoordinatesSchema } from './geocoding';

/**
 * The menu document (ADR-0010): one validated structure shared by the CSV
 * importer, the admin editor, the pricing engine, the API and the AI agent.
 * Pricing rules it encodes are specified in BLUEPRINT §9; owner-dependent
 * policies carry their Q-xx and ship as `status: 'placeholder'` until confirmed.
 *
 * Conventions: money is integer cents; rates are basis points (825 = 8.25%);
 * ids are stable lowercase slugs (`pizza_cheese`, `pepperoni`, `large`).
 */

export const MenuIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'ids are lowercase letters, digits and underscores');
export type MenuId = z.infer<typeof MenuIdSchema>;

export const CentsSchema = z.number().int().min(0);
export const BpsSchema = z.number().int().min(0).max(100_000);
export const ChannelSchema = z.enum(['COUNTER', 'PHONE', 'AI_PHONE', 'WEB', 'MARKETPLACE']);
export type Channel = z.infer<typeof ChannelSchema>;
export const FulfillmentTypeSchema = z.enum(['PICKUP', 'DELIVERY', 'DINE_IN', 'CATERING']);
export type FulfillmentType = z.infer<typeof FulfillmentTypeSchema>;
export const DayOfWeekSchema = z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
export type DayOfWeek = z.infer<typeof DayOfWeekSchema>;
export const TimeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour');
export const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const PortionSchema = z.enum([
  'WHOLE',
  'LEFT',
  'RIGHT',
  'Q1',
  'Q2',
  'Q3',
  'Q4',
  'T1',
  'T2',
  'T3',
]);
export type Portion = z.infer<typeof PortionSchema>;

/** How a pizza is split (ADR-0011): one style per pizza, never mixed. */
export const SectionStyleSchema = z.enum(['HALVES', 'THIRDS', 'QUARTERS']);
export type SectionStyle = z.infer<typeof SectionStyleSchema>;
/** The portions each style is made of. */
export const SECTION_PORTIONS: Readonly<Record<SectionStyle, readonly Portion[]>> = {
  HALVES: ['LEFT', 'RIGHT'],
  THIRDS: ['T1', 'T2', 'T3'],
  QUARTERS: ['Q1', 'Q2', 'Q3', 'Q4'],
};
export const ModifierActionSchema = z.enum([
  'ADD',
  'REMOVE',
  'LIGHT',
  'EXTRA',
  'DOUBLE',
  'SUBSTITUTE',
  'ON_SIDE',
]);
export type ModifierAction = z.infer<typeof ModifierActionSchema>;
export const TierSchema = z.enum(['A', 'B', 'C']);

/**
 * How a spoken name compares (M7-T02): accents dropped, apostrophes removed, case and
 * punctuation ignored, spaces collapsed. "Pep-Peróni!!" and "pep peroni" are the same.
 */
export function normalizeSpokenName(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Other names callers use for an item or option ("pep", "roni"); M7-T02. */
export const AliasesSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(40)
      .refine((s) => !s.includes(','), 'an alias cannot contain a comma'),
  )
  .max(20)
  .default([]);

// ---- building blocks ---------------------------------------------------------

export const TaxCategorySchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  /** Rate for this location, basis points. 0 until Q-01 is answered. */
  rateBps: BpsSchema,
});

export const CategorySchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  sortOrder: z.number().int(),
  /** Kitchen station id for routing (M4); free text until stations exist. */
  kitchenStation: z.string().optional(),
  active: z.boolean().default(true),
});

export const VariantSchema = z.object({
  /** Unique within the item, e.g. `large`. */
  id: MenuIdSchema,
  /** Shared size key used to look up topping prices (`small|medium|large|xlarge|regular`). */
  sizeKey: MenuIdSchema,
  name: z.string().min(1),
  priceCents: CentsSchema,
  sortOrder: z.number().int().default(0),
  /** False for sizes sold whole only (Cassidy's Personal pizzas; ADR-0011). */
  allowsSections: z.boolean().default(true),
  /**
   * Day-level 86 of this size (Q-80: "no more Large dough"). Absent = in stock: optional
   * rather than defaulted so every stored version parses to exactly what it was.
   */
  available: z.boolean().optional(),
  /**
   * Set with `available: false` by the one-tap "size sold out" (R-89), and removed with it by
   * "back in stock". A size turned off for one item in the back office has no mark, so
   * bringing the size back leaves it off: that was done on purpose.
   */
  soldOutByTap: z.literal(true).optional(),
});

/** Whether a size can be ordered right now (absent flag = in stock). */
export function variantAvailable(variant: { readonly available?: boolean | undefined }): boolean {
  return variant.available !== false;
}

/** Out because of the one-tap "size sold out": what "back in stock" brings back. */
export function variantTappedOut(variant: {
  readonly available?: boolean | undefined;
  readonly soldOutByTap?: true | undefined;
}): boolean {
  return variant.available === false && variant.soldOutByTap === true;
}

export const ItemKindSchema = z.enum(['PIZZA', 'STANDARD']);

export const ItemSchema = z.object({
  id: MenuIdSchema,
  categoryId: MenuIdSchema,
  name: z.string().min(1),
  description: z.string().optional(),
  /** Other names callers use (AI phone agent, search); unique per menu (M7-T02). */
  aliases: AliasesSchema,
  kind: ItemKindSchema,
  taxCategoryId: MenuIdSchema,
  variants: z.array(VariantSchema).min(1),
  modifierGroupIds: z.array(MenuIdSchema).default([]),
  /**
   * Specialty pizzas: toppings included in the price. Removing one gives no
   * credit by default; substitutions follow `policies.substitution*` (Q-04).
   */
  recipe: z.object({ includedModifierIds: z.array(MenuIdSchema).min(1) }).optional(),
  /** Channels the item may be ordered on; omitted = all. */
  channels: z.array(ChannelSchema).optional(),
  sortOrder: z.number().int().default(0),
  active: z.boolean().default(true),
  /** Day-level 86: false means out of stock right now. */
  available: z.boolean().default(true),
});

export const ModifierGroupSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  minSelect: z.number().int().min(0).default(0),
  /** null = no maximum. */
  maxSelect: z.number().int().min(1).nullable().default(null),
  defaultModifierIds: z.array(MenuIdSchema).default([]),
  modifierIds: z.array(MenuIdSchema).min(1),
  /** Toppings: selections may carry a portion (WHOLE/LEFT/RIGHT…). */
  portionable: z.boolean().default(false),
  sortOrder: z.number().int().default(0),
  /**
   * false: the group's default prints on kitchen tickets only when something else is
   * picked (Cassidy's crust: Regular is assumed, Pan prints; Q-43). Absent = true.
   */
  printDefault: z.boolean().optional(),
  /**
   * Asked only when the line already has one of these choices from another group (owner,
   * 2026-11-13: the sandwich's dressing comes up only with a side salad). Absent = always
   * asked. When the condition is not met the group is not required and refuses picks
   * (`GROUP_NOT_APPLICABLE`); when it is met, minSelect and maxSelect apply as usual.
   * Every client decides with `groupApplies`.
   */
  requiresModifierIds: z.array(MenuIdSchema).min(1).optional(),
});

/**
 * Whether a group is asked, given the modifier ids already on the line (or section): true
 * without a condition, else when at least one of `requiresModifierIds` is selected. The one
 * rule for the pricing engine, the POS, online ordering and the phone agent.
 */
export function groupApplies(
  group: { readonly requiresModifierIds?: readonly string[] | undefined },
  selectedModifierIds: Iterable<string>,
): boolean {
  const requires = group.requiresModifierIds;
  if (requires === undefined || requires.length === 0) return true;
  for (const id of selectedModifierIds) if (requires.includes(id)) return true;
  return false;
}

export const ModifierSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  /** Price per size key; falls back to `defaultPriceCents`. */
  pricesBySize: z.record(MenuIdSchema, CentsSchema).default({}),
  defaultPriceCents: CentsSchema.default(0),
  /** Sizes this modifier is offered on (Cassidy's: strawberries are Large only); omitted = every size. */
  sizeKeys: z.array(MenuIdSchema).optional(),
  allowsPortions: z.boolean().default(false),
  allowsExtra: z.boolean().default(true),
  /** Counts toward "N-topping" pricing models (Q-04). */
  countsAsTopping: z.boolean().default(false),
  /** Substitution tier (Q-04): swapping within the same or a lower tier is free. */
  tier: TierSchema.default('A'),
  /** Text on kitchen tickets when different from `name` (e.g. "XTRA CHZ"). */
  printLabel: z.string().optional(),
  /** Other names callers use ("pep", "roni"); unique among options (M7-T02). */
  aliases: AliasesSchema,
  active: z.boolean().default(true),
  available: z.boolean().default(true),
});

export const ComboSlotSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  eligibleItemIds: z.array(MenuIdSchema).default([]),
  eligibleCategoryIds: z.array(MenuIdSchema).default([]),
  /** Restrict to sizes, e.g. a "large 1-topping" slot. */
  sizeKeys: z.array(MenuIdSchema).optional(),
  /** Toppings included at no charge on a pizza slot. */
  includedToppingCount: z.number().int().min(0).default(0),
  /**
   * What a line filling this slot is called on the ticket, the kitchen ticket and the receipt
   * ("Single serving salad" for the menu's Salad in a lunch special). Absent: the item's own
   * name. Names have no limit elsewhere; 60 keeps it to two printed lines at 42 columns.
   */
  lineName: z.string().trim().min(1).max(60).optional(),
  upgrades: z
    .array(
      z.object({
        itemId: MenuIdSchema.optional(),
        categoryId: MenuIdSchema.optional(),
        sizeKey: MenuIdSchema.optional(),
        extraCents: CentsSchema,
      }),
    )
    .default([]),
});

export const ComboSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  priceCents: CentsSchema,
  slots: z.array(ComboSlotSchema).min(1),
  channels: z.array(ChannelSchema).optional(),
  days: z.array(DayOfWeekSchema).optional(),
  startTime: TimeOfDaySchema.optional(),
  endTime: TimeOfDaySchema.optional(),
  /** Offer automatically when a cart qualifies (UI still asks). */
  autoSuggest: z.boolean().default(true),
  active: z.boolean().default(true),
});

export const CouponTypeSchema = z.enum([
  'PERCENT',
  'FIXED',
  'BOGO',
  'FIXED_PRICE_SET',
  'FREE_DELIVERY',
  'FREE_ITEM',
]);
export type CouponType = z.infer<typeof CouponTypeSchema>;

export const ItemSelectorSchema = z.object({
  itemIds: z.array(MenuIdSchema).default([]),
  categoryIds: z.array(MenuIdSchema).default([]),
  /** Optional size filter, e.g. a deal only on medium pizzas. Empty = any size. */
  sizeKeys: z.array(MenuIdSchema).default([]),
});
export type ItemSelector = z.infer<typeof ItemSelectorSchema>;

export const CouponSchema = z.object({
  id: MenuIdSchema,
  /** Entered at the register or online; uppercase. Automatic deals use their id. */
  code: z.string().regex(/^[A-Z0-9_-]{2,32}$/),
  description: z.string().min(1),
  type: CouponTypeSchema,
  percentBps: BpsSchema.optional(),
  amountCents: CentsSchema.optional(),
  setPriceCents: CentsSchema.optional(),
  /** FIXED_PRICE_SET: how many qualifying items form one set at setPriceCents. */
  setSize: z.number().int().min(1).default(1),
  freeItemId: MenuIdSchema.optional(),
  bogo: z
    .object({
      buy: z.number().int().min(1),
      get: z.number().int().min(1),
      /** 10000 = the "get" items are free; 5000 = half off. */
      discountBps: BpsSchema,
    })
    .optional(),
  appliesTo: ItemSelectorSchema.prefault({}),
  excludes: ItemSelectorSchema.prefault({}),
  minSubtotalCents: CentsSchema.default(0),
  channels: z.array(ChannelSchema).optional(),
  fulfillmentTypes: z.array(FulfillmentTypeSchema).optional(),
  days: z.array(DayOfWeekSchema).optional(),
  startTime: TimeOfDaySchema.optional(),
  endTime: TimeOfDaySchema.optional(),
  startDate: IsoDateSchema.optional(),
  endDate: IsoDateSchema.optional(),
  /** Applies without a code when the cart qualifies (line-level automatic deal). */
  automatic: z.boolean().default(false),
  /** May combine with an order-level coupon (Q-05). */
  stackable: z.boolean().default(false),
  /**
   * FIXED only. Absent or SPREAD: the amount comes off the matching lines together (an order
   * coupon, "$5 off $25"). ONE_UNIT: off one unit of the dearest matching line, once ("$3 off
   * an XL": two XL pizzas still get $3 off; owner, 2026-11-14).
   */
  amountOff: z.enum(['SPREAD', 'ONE_UNIT']).optional(),
  /**
   * The only discount on the order (owner, 2026-11-14: "coupons do not get stacked"): no
   * other code, stackable or not and whatever the stacking policy, and no staff manual
   * discount. Absent means false. Optional so menus saved before it keep their exact shape.
   */
  exclusive: z.boolean().optional(),
  firstOrderOnly: z.boolean().default(false),
  maxUses: z.number().int().min(1).optional(),
  active: z.boolean().default(true),
});

/** Time-based prices (lunch specials, day-of-week): overrides base variant prices. */
export const PriceRuleSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  days: z.array(DayOfWeekSchema).min(1),
  startTime: TimeOfDaySchema,
  endTime: TimeOfDaySchema,
  channels: z.array(ChannelSchema).optional(),
  overrides: z
    .array(z.object({ itemId: MenuIdSchema, variantId: MenuIdSchema, priceCents: CentsSchema }))
    .min(1),
  active: z.boolean().default(true),
});

export const HoursRangeSchema = z.object({ open: TimeOfDaySchema, close: TimeOfDaySchema });
/**
 * Per day, zero or more open ranges; `close` before `open` means past midnight. Outside them
 * the website and the phone agent are refused; the counter never is (a banner warns instead).
 */
export const HoursSchema = z.partialRecord(DayOfWeekSchema, z.array(HoursRangeSchema));

/**
 * Last-order times per day of the week, shop local time. A night belongs to the day it
 * started: a time before the 04:00 business-day cut-off counts as the night before. An
 * order is taken until the time, not at it. A day with no entry has no limit. Online orders
 * and the phone agent are refused after it; the counter never is (a banner warns instead).
 * Kept apart from `hours`, which are when the shop is open: both refuse the website and the
 * phone agent only, and neither blocks the counter (Q-27, owner 2026-11-23).
 */
export const LastOrderDaySchema = z
  .object({
    /** Last time any order is taken. */
    allOrders: TimeOfDaySchema,
    /** Last time a delivery order is taken; later than `allOrders` is the same as `allOrders`. */
    delivery: TimeOfDaySchema.optional(),
  })
  .strict();
export const LastOrderSchema = z.partialRecord(DayOfWeekSchema, LastOrderDaySchema);
export type LastOrder = z.infer<typeof LastOrderSchema>;

/** Longitude, latitude in decimal degrees; one simple ring, optional repeated closing point. */
export const PolygonPointsSchema = z
  .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
  .min(3)
  .max(128);

export const DeliveryZoneSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  feeCents: CentsSchema,
  minimumSubtotalCents: CentsSchema.default(0),
  /** Published geometry; legacy descriptive/uncentered shapes require configuration before matching. */
  shape: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('RADIUS_MILES'),
        miles: z.number().positive(),
        center: CoordinatesSchema.optional(),
      }),
      z.object({
        kind: z.literal('ZIP_CODES'),
        zips: z.array(z.string().min(3).max(20)).min(1).max(500),
        country: z
          .string()
          .regex(/^[A-Z]{2}$/)
          .default('US'),
      }),
      z.object({
        kind: z.literal('POLYGON'),
        points: PolygonPointsSchema,
      }),
      z.object({ kind: z.literal('DESCRIPTION'), text: z.string().min(1) }),
    ])
    .optional(),
  active: z.boolean().default(true),
});

/**
 * ADR-0017: a drawn shape the shop does not deliver to, cut out of every delivery zone. It
 * has no fee and is never a zone an order can be priced in.
 */
export const NoDeliveryAreaSchema = z.object({
  id: MenuIdSchema,
  name: z.string().min(1),
  points: PolygonPointsSchema,
  active: z.boolean().default(true),
});

export const DeliverySchema = z.object({
  zones: z.array(DeliveryZoneSchema).default([]),
  /** ADR-0017. Absent in menus that have none; an address inside an active one is OUTSIDE. */
  noDeliveryAreas: z.array(NoDeliveryAreaSchema).max(50).optional(),
  /**
   * ADR-0017: which zone an address inside several active zones belongs to. Absent: none
   * (AMBIGUOUS, as before). FIRST_LISTED: the zone that comes first in `zones`.
   */
  overlap: z.enum(['FIRST_LISTED']).optional(),
  /** Q-06. */
  feeTaxable: z.boolean().default(false),
  /** Tax category for a taxable delivery fee; defaults to the first tax category. */
  taxCategoryId: MenuIdSchema.optional(),
});

/** Owner-dependent pricing policies (BLUEPRINT §9.3–9.8). Defaults are placeholders. */
export const PoliciesSchema = z.object({
  /** Q-02: price of a topping on part of a pizza = topping price × numerator/denominator. */
  halfPortionFactor: z
    .object({ numerator: z.number().int().min(0), denominator: z.number().int().min(1) })
    .default({ numerator: 1, denominator: 2 }),
  /** Q-02: which portions the builder offers. */
  portionModes: z.array(PortionSchema).default(['WHOLE', 'LEFT', 'RIGHT']),
  /** Q-03 / ADR-0011: how a split pizza's base is priced. MAX_SECTION is Cassidy's rule. */
  splitPricing: z
    .enum(['MAX_SECTION', 'HIGHER_HALF', 'AVERAGE', 'SUM_OF_HALVES'])
    .default('MAX_SECTION'),
  /** Q-02 / ADR-0011: a topping on any section costs whole × halfPortionFactor (FLAT_HALF), or scales with the section (BY_FRACTION). */
  partialToppingPricing: z.enum(['FLAT_HALF', 'BY_FRACTION']).default('FLAT_HALF'),
  /** Q-02: which split styles the builder offers. */
  sectionStyles: z.array(SectionStyleSchema).default(['HALVES', 'THIRDS', 'QUARTERS']),
  /** Q-04: EXTRA adds one more portion price; DOUBLE two. */
  extraCountsAsToppings: z.number().int().min(1).default(1),
  doubleCountsAsToppings: z.number().int().min(1).default(2),
  /** Q-04: LIGHT costs the same as normal unless the owner says otherwise. */
  lightPricing: z.enum(['SAME_AS_NORMAL', 'FREE']).default('SAME_AS_NORMAL'),
  /** Q-04: credit when an included specialty topping is removed. */
  removalCreditCents: CentsSchema.default(0),
  /** Q-04: swapping an included topping for one of equal or lower tier. */
  substitutionEqualOrLowerTier: z.enum(['FREE', 'FULL_PRICE']).default('FREE'),
  /** Q-04: swapping for a higher-tier topping. */
  substitutionHigherTier: z
    .enum(['CHARGE_DIFFERENCE', 'FULL_PRICE', 'NOT_ALLOWED'])
    .default('FULL_PRICE'),
  /** Q-05. */
  couponStacking: z
    .enum(['ONE_ORDER_COUPON_PLUS_LINE_DEALS', 'NONE', 'ANY'])
    .default('ONE_ORDER_COUPON_PLUS_LINE_DEALS'),
  /** Q-07: manual discounts above either threshold need a manager PIN. */
  managerDiscountThreshold: z
    .object({ percentBps: BpsSchema, amountCents: CentsSchema })
    .default({ percentBps: 1000, amountCents: 500 }),
  /** Q-17. */
  serviceFeeBps: BpsSchema.default(0),
});

// ---- the document --------------------------------------------------------------

/**
 * Something given away with an order (owner rule §5: free ranch). PER_ORDER
 * grants once when any line matches; PER_UNIT grants per unit of each matching
 * line. The quote reports the total and the reasons; the ticket prints it.
 */
export const ComplimentaryGrantSchema = z.object({
  kind: z.enum(['PER_ORDER', 'PER_UNIT']),
  selector: ItemSelectorSchema,
  quantity: z.number().int().min(1),
  /**
   * The order types this grant is given on (owner, 2026-11-23: a pizza earns no free ranch
   * on a delivery; wings and twists earn theirs on every order). Absent means every order
   * type. Optional, never defaulted, so menus saved before it keep their exact shape. A list
   * that names no type would give the grant to nobody and is refused: leave the list out.
   */
  fulfillmentTypes: z
    .array(FulfillmentTypeSchema)
    .min(1, 'list at least one order type, or leave the list out for every order type')
    .optional(),
});
export const ComplimentaryRuleSchema = z.object({
  id: MenuIdSchema,
  /** What is given, as printed ("Ranch"). */
  label: z.string().min(1),
  /** The side item it corresponds to, when it is also sold. */
  itemId: MenuIdSchema.optional(),
  grants: z.array(ComplimentaryGrantSchema).min(1),
});
export type ComplimentaryRule = z.infer<typeof ComplimentaryRuleSchema>;

export const MenuDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    locationId: z.string().min(1),
    currency: z.literal('USD'),
    /** `placeholder` until the owner has verified prices and policies (M2-T17). */
    status: z.enum(['placeholder', 'verified']),
    name: z.string().optional(),
    notes: z.string().optional(),
    taxCategories: z.array(TaxCategorySchema).min(1),
    categories: z.array(CategorySchema),
    items: z.array(ItemSchema),
    modifierGroups: z.array(ModifierGroupSchema),
    modifiers: z.array(ModifierSchema),
    combos: z.array(ComboSchema).default([]),
    coupons: z.array(CouponSchema).default([]),
    /** Free items that come with an order (owner rule §5). */
    complimentary: z.array(ComplimentaryRuleSchema).default([]),
    priceRules: z.array(PriceRuleSchema).default([]),
    hours: HoursSchema.prefault({}),
    lastOrder: LastOrderSchema.prefault({}),
    delivery: DeliverySchema.default({ zones: [], feeTaxable: false }),
    policies: PoliciesSchema.prefault({}),
  })
  .superRefine((doc, ctx) => {
    const issue = (path: (string | number)[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    const uniq = (list: { id: string }[], name: string): Set<string> => {
      const seen = new Set<string>();
      list.forEach((entry, i) => {
        if (seen.has(entry.id)) issue([name, i, 'id'], `duplicate ${name} id "${entry.id}"`);
        seen.add(entry.id);
      });
      return seen;
    };
    const taxIds = uniq(doc.taxCategories, 'taxCategories');
    const categoryIds = uniq(doc.categories, 'categories');
    const itemIds = uniq(doc.items, 'items');
    const groupIds = uniq(doc.modifierGroups, 'modifierGroups');
    const modifierIds = uniq(doc.modifiers, 'modifiers');
    uniq(doc.combos, 'combos');
    uniq(doc.coupons, 'coupons');
    uniq(doc.priceRules, 'priceRules');
    uniq(doc.delivery.zones, 'delivery.zones');
    uniq(doc.delivery.noDeliveryAreas ?? [], 'delivery.noDeliveryAreas');
    if (doc.delivery.taxCategoryId !== undefined && !taxIds.has(doc.delivery.taxCategoryId)) {
      issue(['delivery', 'taxCategoryId'], `unknown tax category "${doc.delivery.taxCategoryId}"`);
    }

    const sizeKeys = new Set<string>();
    const variantsByItem = new Map<string, Set<string>>();
    doc.items.forEach((item, i) => {
      if (!categoryIds.has(item.categoryId))
        issue(['items', i, 'categoryId'], `unknown category "${item.categoryId}"`);
      if (!taxIds.has(item.taxCategoryId))
        issue(['items', i, 'taxCategoryId'], `unknown tax category "${item.taxCategoryId}"`);
      const vids = new Set<string>();
      item.variants.forEach((v, j) => {
        if (vids.has(v.id)) issue(['items', i, 'variants', j, 'id'], `duplicate variant "${v.id}"`);
        vids.add(v.id);
        sizeKeys.add(v.sizeKey);
      });
      variantsByItem.set(item.id, vids);
      item.modifierGroupIds.forEach((g, j) => {
        if (!groupIds.has(g))
          issue(['items', i, 'modifierGroupIds', j], `unknown modifier group "${g}"`);
      });
      if (item.recipe !== undefined) {
        if (item.kind !== 'PIZZA') issue(['items', i, 'recipe'], 'only PIZZA items have a recipe');
        const allowed = new Set(
          doc.modifierGroups
            .filter((g) => item.modifierGroupIds.includes(g.id))
            .flatMap((g) => g.modifierIds),
        );
        item.recipe.includedModifierIds.forEach((m, j) => {
          if (!modifierIds.has(m))
            issue(['items', i, 'recipe', 'includedModifierIds', j], `unknown modifier "${m}"`);
          else if (!allowed.has(m))
            issue(
              ['items', i, 'recipe', 'includedModifierIds', j],
              `modifier "${m}" is not in this item's groups`,
            );
        });
      }
    });

    doc.modifierGroups.forEach((g, i) => {
      g.modifierIds.forEach((m, j) => {
        if (!modifierIds.has(m))
          issue(['modifierGroups', i, 'modifierIds', j], `unknown modifier "${m}"`);
      });
      g.defaultModifierIds.forEach((m, j) => {
        if (!g.modifierIds.includes(m))
          issue(
            ['modifierGroups', i, 'defaultModifierIds', j],
            `default "${m}" is not in modifierIds`,
          );
      });
      if (g.maxSelect !== null && g.minSelect > g.maxSelect)
        issue(['modifierGroups', i, 'minSelect'], 'minSelect exceeds maxSelect');
      // A9-06: the engine counts distinct choices, so this group could never be satisfied and
      // every item asking it would show as available but never go through.
      const offered = new Set(g.modifierIds).size;
      if (g.minSelect > offered)
        issue(
          ['modifierGroups', i, 'minSelect'],
          `${g.name} needs ${String(g.minSelect)} choices but offers only ${String(offered)}, so nothing with it could be ordered`,
        );
      // A condition names choices of some other group: one of the group's own could never be
      // picked before the group is asked, and a loose modifier could never be picked at all.
      const listed = new Set<string>();
      g.requiresModifierIds?.forEach((m, j) => {
        const at = ['modifierGroups', i, 'requiresModifierIds', j];
        if (listed.has(m)) issue(at, `"${m}" is listed twice`);
        else if (!modifierIds.has(m)) issue(at, `unknown modifier "${m}"`);
        else if (g.modifierIds.includes(m)) issue(at, `"${m}" is one of this group’s own choices`);
        else if (!doc.modifierGroups.some((other) => other !== g && other.modifierIds.includes(m)))
          issue(at, `"${m}" is not a choice in any other group`);
        listed.add(m);
      });
    });

    // Conditions that could never be met. A group "needs" each other group holding one of its
    // triggers; a loop of needs (A needs B, B needs A, any length) is never asked.
    const needs = (g: (typeof doc.modifierGroups)[number]) =>
      doc.modifierGroups.filter(
        (other) =>
          other !== g && (g.requiresModifierIds ?? []).some((m) => other.modifierIds.includes(m)),
      );
    const inLoop = new Set<string>();
    doc.modifierGroups.forEach((g, i) => {
      if (g.requiresModifierIds === undefined || inLoop.has(g.id)) return;
      const walk = (
        at: (typeof doc.modifierGroups)[number],
        path: (typeof doc.modifierGroups)[number][],
      ): (typeof doc.modifierGroups)[number][] | undefined => {
        for (const next of needs(at)) {
          if (next === g) return [...path, g];
          if (path.includes(next) || next.requiresModifierIds === undefined) continue;
          const found = walk(next, [...path, next]);
          if (found !== undefined) return found;
        }
        return undefined;
      };
      const loop = walk(g, [g]);
      if (loop === undefined) return;
      loop.forEach((x) => inLoop.add(x.id));
      issue(
        ['modifierGroups', i, 'requiresModifierIds'],
        `the conditions go round in a loop: ${loop.map((x) => x.name).join(' → ')}`,
      );
    });
    // An item with a conditional group must also have a group holding one of its triggers.
    const groupsById = new Map(doc.modifierGroups.map((g) => [g.id, g]));
    doc.items.forEach((item, i) => {
      item.modifierGroupIds.forEach((gid, j) => {
        const g = groupsById.get(gid);
        if (g?.requiresModifierIds === undefined) return;
        // A bad trigger id is already reported on the group; say it once.
        const valid = g.requiresModifierIds.every((m) =>
          doc.modifierGroups.some((other) => other !== g && other.modifierIds.includes(m)),
        );
        if (!valid) return;
        const reachable = item.modifierGroupIds.some(
          (other) =>
            other !== gid &&
            (g.requiresModifierIds ?? []).some((m) =>
              groupsById.get(other)?.modifierIds.includes(m),
            ),
        );
        if (reachable) return;
        const triggers = g.requiresModifierIds.map(
          (m) => doc.modifiers.find((x) => x.id === m)?.name ?? m,
        );
        issue(
          ['items', i, 'modifierGroupIds', j],
          `${g.name} is asked only with ${triggers.join(' or ')}, which no other group of ${item.name} offers, so it could never be asked`,
        );
      });
    });

    // Spoken names (M7-T02). An alias must name one entry where it is heard: items
    // menu-wide, options within each item that offers them (the same topping name on a
    // pizza and a sandwich is two options and may share an alias). Inactive entries do
    // not reserve names. Clashes between two plain names are not refused here; the
    // lookup reports them as ambiguous instead of guessing.
    const checkAliases = (
      entries: readonly { index: number; name: string; aliases: readonly string[] }[],
      collection: 'items' | 'modifiers',
      reported: Set<string>,
    ) => {
      const names = new Map<string, number>();
      entries.forEach((e) => {
        const key = normalizeSpokenName(e.name);
        if (key !== '' && !names.has(key)) names.set(key, e.index);
      });
      const aliases = new Map<string, number>();
      entries.forEach((e) => {
        const own = normalizeSpokenName(e.name);
        const mine = new Set<string>();
        e.aliases.forEach((alias, j) => {
          const at = `${collection}.${String(e.index)}.${String(j)}`;
          const report = (message: string) => {
            if (reported.has(at)) return;
            reported.add(at);
            issue([collection, e.index, 'aliases', j], message);
          };
          const key = normalizeSpokenName(alias);
          const other = names.get(key) ?? aliases.get(key);
          if (key === '') report('an alias needs letters or digits');
          else if (key === own) report(`"${alias}" is the entry's own name`);
          else if (mine.has(key)) report(`"${alias}" is listed twice`);
          else if (other !== undefined && other !== e.index) {
            const otherName =
              collection === 'items' ? doc.items[other]?.name : doc.modifiers[other]?.name;
            report(`"${alias}" already names "${otherName ?? ''}"`);
          } else {
            mine.add(key);
            aliases.set(key, e.index);
          }
        });
      });
    };
    const itemReported = new Set<string>();
    checkAliases(
      doc.items
        .map((item, index) => ({
          index,
          name: item.name,
          aliases: item.aliases,
          active: item.active,
        }))
        .filter((e) => e.active),
      'items',
      itemReported,
    );
    const modifierIndex = new Map(doc.modifiers.map((m, i) => [m.id, i]));
    const groupById = new Map(doc.modifierGroups.map((g) => [g.id, g]));
    const optionReported = new Set<string>();
    doc.items
      .filter((item) => item.active)
      .forEach((item) => {
        const reachable = new Set<number>();
        item.modifierGroupIds.forEach((g) => {
          groupById.get(g)?.modifierIds.forEach((m) => {
            const i = modifierIndex.get(m);
            if (i !== undefined && doc.modifiers[i]?.active === true) reachable.add(i);
          });
        });
        checkAliases(
          [...reachable]
            .sort((a, b) => a - b)
            .map((index) => ({
              index,
              name: doc.modifiers[index]?.name ?? '',
              aliases: doc.modifiers[index]?.aliases ?? [],
            })),
          'modifiers',
          optionReported,
        );
      });
    // Every entry, offered or not and active or not, gets the per-entry checks (empty,
    // own name, repeated, comma), so a bad alias never waits for reactivation to show.
    doc.modifiers.forEach((m, index) => {
      checkAliases([{ index, name: m.name, aliases: m.aliases }], 'modifiers', optionReported);
    });
    doc.items.forEach((item, index) => {
      checkAliases([{ index, name: item.name, aliases: item.aliases }], 'items', itemReported);
    });

    doc.modifiers.forEach((m, i) => {
      for (const key of Object.keys(m.pricesBySize)) {
        if (!sizeKeys.has(key))
          issue(['modifiers', i, 'pricesBySize', key], `no variant uses size key "${key}"`);
      }
      // A9-06: a mistyped size would quietly hide the topping on that size.
      m.sizeKeys?.forEach((key, j) => {
        if (!sizeKeys.has(key))
          issue(['modifiers', i, 'sizeKeys', j], `no variant uses size key "${key}"`);
      });
    });

    const checkSelector = (
      sel: { itemIds: string[]; categoryIds: string[]; sizeKeys?: string[] },
      path: (string | number)[],
    ): void => {
      sel.itemIds.forEach((id, j) => {
        if (!itemIds.has(id)) issue([...path, 'itemIds', j], `unknown item "${id}"`);
      });
      sel.categoryIds.forEach((id, j) => {
        if (!categoryIds.has(id)) issue([...path, 'categoryIds', j], `unknown category "${id}"`);
      });
      (sel.sizeKeys ?? []).forEach((key, j) => {
        if (!sizeKeys.has(key))
          issue([...path, 'sizeKeys', j], `no variant uses size key "${key}"`);
      });
    };

    doc.combos.forEach((c, i) => {
      const slotIds = new Set<string>();
      c.slots.forEach((s, j) => {
        if (slotIds.has(s.id)) issue(['combos', i, 'slots', j, 'id'], `duplicate slot "${s.id}"`);
        slotIds.add(s.id);
        if (s.eligibleItemIds.length === 0 && s.eligibleCategoryIds.length === 0)
          issue(['combos', i, 'slots', j], 'slot needs eligible items or categories');
        checkSelector({ itemIds: s.eligibleItemIds, categoryIds: s.eligibleCategoryIds }, [
          'combos',
          i,
          'slots',
          j,
          'eligible',
        ]);
        s.sizeKeys?.forEach((key, k) => {
          if (!sizeKeys.has(key))
            issue(['combos', i, 'slots', j, 'sizeKeys', k], `no variant uses size key "${key}"`);
        });
        s.upgrades.forEach((u, k) => {
          if (u.itemId !== undefined && !itemIds.has(u.itemId))
            issue(['combos', i, 'slots', j, 'upgrades', k, 'itemId'], `unknown item "${u.itemId}"`);
          if (u.categoryId !== undefined && !categoryIds.has(u.categoryId))
            issue(
              ['combos', i, 'slots', j, 'upgrades', k, 'categoryId'],
              `unknown category "${u.categoryId}"`,
            );
          if (u.sizeKey !== undefined && !sizeKeys.has(u.sizeKey))
            issue(
              ['combos', i, 'slots', j, 'upgrades', k, 'sizeKey'],
              `unknown size key "${u.sizeKey}"`,
            );
        });
      });
    });

    // A9-06: a free-item rule naming something the menu no longer has would never be given.
    doc.complimentary.forEach((r, i) => {
      if (r.itemId !== undefined && !itemIds.has(r.itemId))
        issue(['complimentary', i, 'itemId'], `unknown item "${r.itemId}"`);
      r.grants.forEach((g, k) => {
        checkSelector(g.selector, ['complimentary', i, 'grants', k, 'selector']);
      });
    });

    const codes = new Set<string>();
    doc.coupons.forEach((c, i) => {
      if (codes.has(c.code)) issue(['coupons', i, 'code'], `duplicate coupon code "${c.code}"`);
      codes.add(c.code);
      checkSelector(c.appliesTo, ['coupons', i, 'appliesTo']);
      checkSelector(c.excludes, ['coupons', i, 'excludes']);
      const need = (ok: boolean, field: string): void => {
        if (!ok) issue(['coupons', i, field], `${c.type} coupon needs ${field}`);
      };
      switch (c.type) {
        case 'PERCENT':
          need(
            c.percentBps !== undefined && c.percentBps > 0 && c.percentBps <= 10_000,
            'percentBps',
          );
          break;
        case 'FIXED':
          need(c.amountCents !== undefined && c.amountCents > 0, 'amountCents');
          break;
        case 'FIXED_PRICE_SET':
          need(c.setPriceCents !== undefined, 'setPriceCents');
          need(c.appliesTo.itemIds.length + c.appliesTo.categoryIds.length > 0, 'appliesTo');
          break;
        case 'FREE_ITEM':
          need(c.freeItemId !== undefined && itemIds.has(c.freeItemId), 'freeItemId');
          break;
        case 'BOGO':
          need(c.bogo !== undefined, 'bogo');
          // More than 100% off "the ones you get" took money off the rest of the order
          // (audit 2026-11-19, A9-01); the engine caps it too.
          if (c.bogo !== undefined && (c.bogo.discountBps <= 0 || c.bogo.discountBps > 10_000))
            issue(
              ['coupons', i, 'bogo', 'discountBps'],
              'BOGO discount must be more than 0% and at most 100% (100 = free)',
            );
          break;
        case 'FREE_DELIVERY':
          break;
      }
      if (c.amountOff !== undefined && c.type !== 'FIXED')
        issue(['coupons', i, 'amountOff'], 'amountOff is only for a FIXED coupon');
      if ((c.startDate ?? '') > (c.endDate ?? '￿'))
        issue(['coupons', i, 'endDate'], 'endDate is before startDate');
    });

    doc.priceRules.forEach((r, i) => {
      r.overrides.forEach((o, j) => {
        const vids = variantsByItem.get(o.itemId);
        if (vids === undefined)
          issue(['priceRules', i, 'overrides', j, 'itemId'], `unknown item "${o.itemId}"`);
        else if (!vids.has(o.variantId))
          issue(
            ['priceRules', i, 'overrides', j, 'variantId'],
            `item "${o.itemId}" has no variant "${o.variantId}"`,
          );
      });
    });
  });

export type MenuDocument = z.infer<typeof MenuDocumentSchema>;
export type MenuDocumentInput = z.input<typeof MenuDocumentSchema>;
export type MenuItem = z.infer<typeof ItemSchema>;
export type MenuVariant = z.infer<typeof VariantSchema>;
export type MenuModifier = z.infer<typeof ModifierSchema>;
export type MenuModifierGroup = z.infer<typeof ModifierGroupSchema>;
export type MenuCombo = z.infer<typeof ComboSchema>;
export type MenuCoupon = z.infer<typeof CouponSchema>;
export type MenuPolicies = z.infer<typeof PoliciesSchema>;

/** A published, immutable version of the document. Orders reference `id`. */
export const PublishedMenuSchema = z.object({
  id: z.uuid(),
  version: z.number().int().min(1),
  publishedAt: z.iso.datetime(),
  publishedBy: z.string().nullable(),
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  document: MenuDocumentSchema,
});
export type PublishedMenu = z.infer<typeof PublishedMenuSchema>;

/**
 * POST /v1/admin/menu/publish (Idempotency-Key, MENU_PUBLISH).
 *
 * `expectedRevision` is the draft revision the manager reviewed on the Changes tab. The hub
 * publishes only while the stored draft is still at that revision, checked under the same row
 * lock that publishing takes, so a draft another manager saved in the meantime is never
 * published unseen. Errors:
 *  - 409 `NO_DRAFT`: nothing has been saved yet.
 *  - 409 `DRAFT_CHANGED`: the draft is at another revision (`details.actualRevision`).
 */
export const MenuPublishRequestSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    notes: z.string().max(500).optional(),
  })
  .strict();
export type MenuPublishRequest = z.infer<typeof MenuPublishRequestSchema>;
export const MENU_PUBLISH_ERROR_CODES = ['NO_DRAFT', 'DRAFT_CHANGED'] as const;
