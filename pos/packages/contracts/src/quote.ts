import { z } from 'zod';
import { MenuIdSchema, ModifierActionSchema, PortionSchema } from './menu';

/**
 * What the pricing engine returns and `POST /v1/orders/quote` serves
 * (BLUEPRINT §9.1). Every number is integer cents. `explanation` is
 * human-readable and is what staff see on order review and what the AI
 * agent reads back to a caller.
 */

export const PriceComponentKindSchema = z.enum([
  'BASE',
  'MODIFIER',
  'INCLUDED',
  'SUBSTITUTION',
  'HALF_AND_HALF',
  'COMBO',
  'PRICE_RULE',
]);

export const PriceComponentSchema = z.object({
  kind: PriceComponentKindSchema,
  label: z.string(),
  /** Per unit, may be negative (credits). */
  cents: z.number().int(),
  modifierId: MenuIdSchema.optional(),
  portion: PortionSchema.optional(),
  action: ModifierActionSchema.optional(),
  /**
   * Whole-topping units this component counts for N-topping rules, in twelfths
   * (portion × action, §9.3): a whole DOUBLE topping is 24. Absent when it counts
   * for nothing (crusts, removals, toppings already in the recipe).
   */
  countedTwelfths: z.number().int().min(0).optional(),
});
export type PriceComponent = z.infer<typeof PriceComponentSchema>;

export const PricedLineSchema = z.object({
  lineId: z.string(),
  itemId: MenuIdSchema,
  itemName: z.string(),
  variantId: MenuIdSchema,
  variantName: z.string(),
  sizeKey: MenuIdSchema,
  quantity: z.number().int().min(1),
  taxCategoryId: MenuIdSchema,
  components: z.array(PriceComponentSchema),
  /** Sum of components, per unit. */
  unitCents: z.number().int(),
  /** unitCents × quantity, before discounts. */
  extendedCents: z.number().int(),
  /** Share of discounts allocated to this line (positive number). */
  discountCents: z.number().int().min(0),
  /** extendedCents − discountCents; what tax is computed on. */
  taxableCents: z.number().int(),
  /** How a half-and-half base price was formed (§9.5), when it is not obvious. */
  baseNote: z.string().optional(),
  /** Name of the time-based price rule that set the base price, when one applied (§9.9). */
  priceRuleName: z.string().optional(),
  /** Toppings on this line for N-topping deals; halves count 0.5, quarters 0.25 (Q-04). */
  toppingCount: z.number().min(0),
  /** Kitchen-facing snapshot (names as they should print). */
  kitchen: z.object({
    name: z.string(),
    modifiers: z.array(
      z.object({ label: z.string(), portion: PortionSchema, action: ModifierActionSchema }),
    ),
    note: z.string().optional(),
  }),
});
export type PricedLine = z.infer<typeof PricedLineSchema>;

export const AdjustmentSchema = z.object({
  id: z.string(),
  /** CUSTOMER_CREDIT (ADR-0019): credit from the customer's file, taken last. */
  kind: z.enum(['COUPON', 'AUTOMATIC_DEAL', 'COMBO', 'MANUAL', 'PRICE_RULE', 'CUSTOMER_CREDIT']),
  code: z.string().optional(),
  label: z.string(),
  /** Negative for discounts. */
  cents: z.number().int(),
  lineIds: z.array(z.string()),
  /** Needs a manager PIN before the order can be submitted (manual discounts over threshold). */
  requiresManager: z.boolean().default(false),
});
export type Adjustment = z.infer<typeof AdjustmentSchema>;

export const FeeSchema = z.object({
  kind: z.enum(['DELIVERY', 'SERVICE']),
  label: z.string(),
  cents: z.number().int().min(0),
  taxable: z.boolean(),
  taxCategoryId: MenuIdSchema.optional(),
});
export type Fee = z.infer<typeof FeeSchema>;

export const TaxLineSchema = z.object({
  taxCategoryId: MenuIdSchema,
  rateBps: z.number().int(),
  taxableCents: z.number().int(),
  taxCents: z.number().int().min(0),
});
export type TaxLine = z.infer<typeof TaxLineSchema>;

export const ComboSuggestionSchema = z.object({
  comboId: MenuIdSchema,
  name: z.string(),
  savesCents: z.number().int().min(1),
  lineIds: z.array(z.string()),
});

export type ComboSuggestion = z.infer<typeof ComboSuggestionSchema>;

export const PricingErrorCodeSchema = z.enum([
  'MENU_EMPTY',
  'ITEM_UNKNOWN',
  'ITEM_UNAVAILABLE',
  'ITEM_NOT_ON_CHANNEL',
  'VARIANT_UNKNOWN',
  /** The size is sold out right now (its `available` is false, Q-80). */
  'VARIANT_UNAVAILABLE',
  'MODIFIER_UNKNOWN',
  'MODIFIER_NOT_ALLOWED',
  'MODIFIER_UNAVAILABLE',
  'REQUIRED_GROUP_MISSING',
  /** A pick from a group whose `requiresModifierIds` condition is not met on the line. */
  'GROUP_NOT_APPLICABLE',
  'MAX_SELECTIONS_EXCEEDED',
  'INVALID_PORTION',
  'INVALID_ACTION',
  'SECTIONS_INVALID',
  'COMBO_INVALID',
  'COUPON_UNKNOWN',
  'COUPON_NOT_ELIGIBLE',
  'COUPON_EXPIRED',
  'COUPON_STACKING',
  'OUT_OF_ZONE',
  'DELIVERY_UNRESOLVED',
  'BELOW_DELIVERY_MINIMUM',
  'STORE_CLOSED',
  'QUANTITY_INVALID',
  'LINE_ID_DUPLICATE',
]);
export type PricingErrorCode = z.infer<typeof PricingErrorCodeSchema>;

export const PricingErrorSchema = z.object({
  code: PricingErrorCodeSchema,
  message: z.string(),
  /** Dotted path into the cart, e.g. "lines.2.modifiers.0". */
  path: z.string().optional(),
  lineId: z.string().optional(),
  /** The choice (modifier group) a required or maximum rule is about. */
  groupId: z.string().optional(),
  /** Things a caller (or the AI agent) could say instead. */
  suggestions: z.array(z.string()).default([]),
});
export type PricingError = z.infer<typeof PricingErrorSchema>;

/** How many of a free item one line of the quote earned (`PricedLine.lineId`). */
export const ComplimentarySourceSchema = z.object({
  lineId: z.string().min(1),
  quantity: z.number().int().min(1),
});
export type ComplimentarySource = z.infer<typeof ComplimentarySourceSchema>;

export const ComplimentaryLineSchema = z.object({
  ruleId: MenuIdSchema,
  label: z.string(),
  itemId: MenuIdSchema.optional(),
  /** 0 when declined. */
  quantity: z.number().int().min(0),
  declined: z.boolean(),
  /** Plain-language reasons ("1 with the pizza", "2 with 10 pc wings"). */
  reasons: z.array(z.string()),
  /**
   * Which lines earned it (owner, 2026-11-24: the driver's receipt prints free ranch under
   * the wings or twists that earned it). One entry per earning line, in the quote's line
   * order; the quantities add up to `quantity`. Empty when declined. Optional: a quote stored
   * before the field has none, and a reader must then fall back to `quantity` alone.
   */
  sources: z.array(ComplimentarySourceSchema).optional(),
});
export type ComplimentaryLine = z.infer<typeof ComplimentaryLineSchema>;

export const QuoteOkSchema = z.object({
  ok: z.literal(true),
  menuVersionId: z.string().optional(),
  lines: z.array(PricedLineSchema),
  adjustments: z.array(AdjustmentSchema),
  fees: z.array(FeeSchema),
  taxes: z.array(TaxLineSchema),
  subtotalCents: z.number().int(),
  discountCents: z.number().int().min(0),
  feeCents: z.number().int().min(0),
  taxCents: z.number().int().min(0),
  totalCents: z.number().int(),
  explanation: z.array(z.string()),
  /** Free items that come with this order (menu.complimentary), e.g. ranch. */
  complimentary: z.array(ComplimentaryLineSchema).default([]),
  suggestions: z.array(ComboSuggestionSchema).default([]),
  warnings: z.array(z.string()).default([]),
});
export type QuoteOk = z.infer<typeof QuoteOkSchema>;

export const QuoteFailedSchema = z.object({
  ok: z.literal(false),
  errors: z.array(PricingErrorSchema).min(1),
});
export type QuoteFailed = z.infer<typeof QuoteFailedSchema>;

export const QuoteResultSchema = z.discriminatedUnion('ok', [QuoteOkSchema, QuoteFailedSchema]);
export type QuoteResult = z.infer<typeof QuoteResultSchema>;
