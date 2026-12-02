import { z } from 'zod';
import {
  CartSchema,
  MenuDocumentSchema,
  PoliciesSchema,
  PricingContextSchema,
  PricingErrorCodeSchema,
} from '@cassidys/contracts';

/**
 * A golden pricing fixture (BLUEPRINT §9.10, M2-T12).
 *
 * Expected values are worked out BY HAND from the spec and written into the
 * fixture with the arithmetic in `notes`; the runner compares the engine
 * against them. `status: "verified"` means the owner confirmed the numbers
 * against the real menu or SelbySoft (M2-T17); until then everything is
 * `placeholder`.
 */

/** Which menu the fixture prices against. */
export const FixtureMenuSchema = z.union([
  /** The placeholder menu from @cassidys/testing, optionally with policy overrides. */
  z.object({
    kind: z.literal('placeholder'),
    locationId: z.string().default('loc_placeholder'),
    policies: PoliciesSchema.partial().optional(),
    /** Patch top-level fields (hours, delivery) for one fixture. */
    patch: z
      .object({
        hours: MenuDocumentSchema.shape.hours.optional(),
        delivery: z
          .object({ feeTaxable: z.boolean().optional(), taxCategoryId: z.string().optional() })
          .optional(),
        taxRatesBps: z.record(z.string(), z.number().int()).optional(),
      })
      .optional(),
  }),
  /** A complete inline menu document (for rules the placeholder menu lacks). */
  z.object({ kind: z.literal('inline'), document: MenuDocumentSchema }),
  /** The real Cassidy's menu (owner-supplied 2026-11-07), optionally with policy overrides. */
  z.object({
    kind: z.literal('cassidys'),
    locationId: z.string().default('loc_cassidys'),
    policies: PoliciesSchema.partial().optional(),
  }),
]);

export const ExpectedLineSchema = z.object({
  lineId: z.string().optional(),
  unitCents: z.number().int().optional(),
  extendedCents: z.number().int().optional(),
  discountCents: z.number().int().optional(),
  taxableCents: z.number().int().optional(),
  toppingCount: z.number().optional(),
});

export const ExpectedAdjustmentSchema = z.object({
  /** Match by id ("combo:family_deal:1", "coupon:save5", "manual") or by code. */
  id: z.string().optional(),
  code: z.string().optional(),
  cents: z.number().int(),
});

/**
 * One free item the order earns. `sources` is required (owner, 2026-11-24: the driver's
 * receipt prints free ranch under the line that earned it): which lines earned it and how
 * many each, the whole list in the cart's line order, worked out by hand like every other
 * number here. A per-unit grant counts on each line it matches, times the line's quantity; a
 * per-order grant counts once, on the first line it matches. `[]` for a declined rule. A
 * line with no `lineId` in the cart is `line-N` (its position, from 1). The counts must add
 * up to `quantity`, or the fixture contradicts itself and is refused.
 */
export const ExpectedComplimentarySchema = z
  .object({
    ruleId: z.string(),
    quantity: z.number().int().min(0),
    declined: z.boolean().optional(),
    sources: z.array(z.object({ lineId: z.string().min(1), quantity: z.number().int().min(1) })),
  })
  .superRefine((free, ctx) => {
    const sum = free.sources.reduce((n, s) => n + s.quantity, 0);
    if (sum !== free.quantity)
      ctx.addIssue({
        code: 'custom',
        path: ['sources'],
        message: `sources add up to ${String(sum)}, not the quantity ${String(free.quantity)}`,
      });
  });

export const ExpectedOkSchema = z.object({
  ok: z.literal(true),
  subtotalCents: z.number().int(),
  discountCents: z.number().int().optional(),
  feeCents: z.number().int().optional(),
  taxCents: z.number().int().optional(),
  totalCents: z.number().int(),
  lines: z.array(ExpectedLineSchema).optional(),
  adjustments: z.array(ExpectedAdjustmentSchema).optional(),
  fees: z
    .array(z.object({ kind: z.enum(['DELIVERY', 'SERVICE']), cents: z.number().int() }))
    .optional(),
  explanationIncludes: z.array(z.string()).optional(),
  suggestionComboIds: z.array(z.string()).optional(),
  /**
   * Free items the order earns (owner rule §5); match by rule id. When given, it is the whole
   * list: a free item the engine gives that is not named here is a mismatch, so `[]` says the
   * order earns none (a delivery with only a pizza; owner, 2026-11-23).
   */
  complimentary: z.array(ExpectedComplimentarySchema).optional(),
});

export const ExpectedFailSchema = z.object({
  ok: z.literal(false),
  /** Exact ordered list of error codes. */
  errorCodes: z.array(PricingErrorCodeSchema).min(1),
  messageIncludes: z.array(z.string()).optional(),
});

export const FixtureSchema = z.object({
  /** Stable id, e.g. "PA-HALF-003"; unique across all fixture files. */
  id: z.string().regex(/^[A-Z]{2,4}-[A-Z0-9]+-\d{3}$/),
  description: z.string().min(1),
  status: z.enum(['placeholder', 'verified']),
  verifiedBy: z.string().optional(),
  verifiedOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** Rules this fixture exercises; the report lists coverage per tag. */
  tags: z.array(z.string().regex(/^[a-z-]+:[a-z0-9-]+$/)).min(1),
  /** The hand arithmetic, step by step, so a reviewer can check it without running code. */
  notes: z.array(z.string()).min(1),
  menu: FixtureMenuSchema,
  context: PricingContextSchema.omit({ locationId: true }).extend({
    locationId: z.string().optional(),
  }),
  cart: CartSchema,
  expected: z.discriminatedUnion('ok', [ExpectedOkSchema, ExpectedFailSchema]),
});
export type Fixture = z.infer<typeof FixtureSchema>;
export type FixtureInput = z.input<typeof FixtureSchema>;

/** Rules every fixture set must cover before M2 closes (BLUEPRINT M2-T13 exit). */
export const REQUIRED_TAGS: readonly string[] = [
  'base:variant',
  'base:quantity',
  'default:group',
  'portion:half',
  'portion:quarter',
  'portion:third',
  'portion:full-price-policy',
  'action:add',
  'action:remove-default',
  'action:light',
  'action:extra',
  'action:double',
  'action:on-side',
  'action:counting-policy',
  'specialty:included',
  'specialty:remove-credit',
  'specialty:extra-included',
  'specialty:substitute-free',
  'specialty:substitute-higher-full',
  'specialty:substitute-higher-difference',
  'specialty:substitute-not-allowed',
  'half:higher-half',
  'half:average',
  'half:sum-of-halves',
  'half:included-one-side',
  'half:in-half-changes',
  'combo:coverage',
  'combo:extra-topping',
  'combo:upgrade',
  'combo:window',
  'combo:suggestion',
  'coupon:fixed',
  'coupon:percent',
  'coupon:bogo',
  'coupon:fixed-price-set',
  'coupon:free-item',
  'coupon:free-delivery',
  'coupon:automatic',
  'coupon:size-selector',
  'coupon:stacking-default',
  'coupon:stacking-any',
  'coupon:stacking-none',
  'coupon:expired',
  'coupon:min-subtotal',
  'manual:percent',
  'manual:amount-manager',
  'rule:lunch',
  'rule:overnight',
  'rule:channel',
  'hours:closed',
  'hours:overnight',
  'fee:delivery',
  'fee:delivery-taxable',
  'fee:below-minimum',
  'fee:out-of-zone',
  'fee:service',
  'tax:per-category',
  'tax:half-up',
  'tax:zero-rate',
  'error:item-unknown',
  'error:variant-unknown',
  'error:modifier-not-allowed',
  'error:required-group',
  'error:max-selections',
  'error:invalid-portion',
  'error:invalid-action',
  'error:half-and-half',
  'error:combo',
  'error:multiple-collected',
  // Owner rules (docs/discovery/CASSIDYS_MENU_AND_PRICING.md, ADR-0011)
  'section:max',
  'section:thirds',
  'section:quarters',
  'section:whole-topping',
  'section:personal-refused',
  'section:style-invalid',
  'size:limited-topping',
  'complimentary:order',
  'complimentary:per-unit',
  'complimentary:declined',
  // Owner, 2026-11-23: a grant limited to order types (no free ranch with a pizza on a delivery)
  'complimentary:order-type',
];
