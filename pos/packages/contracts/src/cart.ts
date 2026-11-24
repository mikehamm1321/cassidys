import { z } from 'zod';
import { maskCardNumbers } from './card-numbers';
import { CUSTOMER_CREDIT_ORDER_MAX_CENTS } from './customer-credit';
import {
  ChannelSchema,
  FulfillmentTypeSchema,
  MenuIdSchema,
  ModifierActionSchema,
  PortionSchema,
  SectionStyleSchema,
} from './menu';

/**
 * What every channel sends to be priced (POST /v1/orders/quote, order
 * creation, the AI agent). No prices anywhere in here: the engine owns them
 * (ADR-0004). `lineId`s are client-generated so errors can point at a line.
 */

export const CartModifierSchema = z.object({
  modifierId: MenuIdSchema,
  action: ModifierActionSchema.default('ADD'),
  portion: PortionSchema.default('WHOLE'),
  /** For SUBSTITUTE: the included topping being replaced. */
  replacesModifierId: MenuIdSchema.optional(),
  quantity: z.number().int().min(1).max(9).default(1),
});
export type CartModifier = z.infer<typeof CartModifierSchema>;

/** One section of a split pizza (ADR-0011): which pizza (specialty or custom) and its own toppings. */
export const CartSectionSchema = z.object({
  portion: PortionSchema.exclude(['WHOLE']),
  itemId: MenuIdSchema,
  modifiers: z.array(CartModifierSchema).default([]),
});
export type CartSection = z.infer<typeof CartSectionSchema>;

export const CartSectionsSchema = z.object({
  style: SectionStyleSchema,
  /** One entry per portion of the style (2, 3 or 4), in any order. */
  parts: z.array(CartSectionSchema).min(2).max(4),
});
export type CartSections = z.infer<typeof CartSectionsSchema>;

export const CartLineSchema = z.object({
  lineId: z.string().min(1).max(64).optional(),
  itemId: MenuIdSchema,
  variantId: MenuIdSchema,
  quantity: z.number().int().min(1).max(99).default(1),
  /** Whole-pizza / standard-item modifiers; on a split pizza these cover the whole. */
  modifiers: z.array(CartModifierSchema).default([]),
  /** Present only for split pizzas; every section shares the line's variant (size). */
  sections: CartSectionsSchema.optional(),
  /** Combo membership: which combo instance and slot this line fills. */
  combo: z
    .object({ comboId: MenuIdSchema, instance: z.string().min(1), slotId: MenuIdSchema })
    .optional(),
  // No card number rests in a note (card-numbers.ts).
  note: z.string().max(200).transform(maskCardNumbers).optional(),
});
export type CartLine = z.infer<typeof CartLineSchema>;

export const CartSchema = z.object({
  lines: z.array(CartLineSchema).max(200),
  couponCodes: z.array(z.string().min(1)).max(5).default([]),
  /** Complimentary rules the customer turned down ("no ranch"). */
  declinedComplimentary: z.array(MenuIdSchema).default([]),
  /** Manual discount entered by staff; needs a manager above the policy threshold. */
  manualDiscount: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('PERCENT'),
        bps: z.number().int().min(1).max(10_000),
        reason: z.string().min(1),
      }),
      z.object({
        kind: z.literal('AMOUNT'),
        cents: z.number().int().min(1),
        reason: z.string().min(1),
      }),
    ])
    .optional(),
  /**
   * Credit from the customer's own file to take off this order (ADR-0019): up to this many
   * cents. Staff only, and each time it is put on or raised a manager's PIN approves it; the
   * hub checks the file holds that much. The engine takes it last of the discounts and never
   * more than the food and drink still to pay for, so no change is ever owed.
   */
  customerCredit: z
    .object({ cents: z.number().int().min(1).max(CUSTOMER_CREDIT_ORDER_MAX_CENTS) })
    .optional(),
});
export type Cart = z.infer<typeof CartSchema>;

export const PricingContextSchema = z.object({
  locationId: z.string().min(1),
  /** When the order is priced; drives hours, price rules and coupon windows. ISO-8601 with offset. */
  at: z.iso.datetime({ offset: true }),
  channel: ChannelSchema,
  fulfillmentType: FulfillmentTypeSchema,
  /** IANA zone used to turn `at` into local day/time for hours, price rules and coupon windows. */
  timeZone: z.string().min(1).default('America/Los_Angeles'),
  /**
   * The moment a combo's days and hours are judged at; absent means `at`. The hub passes when
   * the order was started (wave 21): a lunch special rung up at 3:58 stays a lunch special when
   * the order is sent at 4:01 or changed later. Other windows (coupons, price rules, hours)
   * still use `at`.
   */
  comboWindowAt: z.iso.datetime({ offset: true }).optional(),
  deliveryZoneId: MenuIdSchema.optional(),
  customerId: z.string().optional(),
  isFirstOrder: z.boolean().default(false),
});
export type PricingContext = z.infer<typeof PricingContextSchema>;

export const QuoteRequestSchema = z.object({
  cart: CartSchema,
  // `comboWindowAt` is the hub's own (from the order's times), never a client's: dropped here.
  context: PricingContextSchema.omit({ locationId: true, comboWindowAt: true }),
  /** Pin to a menu version (e.g. re-pricing an open order); defaults to the latest published. */
  menuVersionId: z.uuid().optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;
