import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type MenuDocument,
  type MenuDocumentInput,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

type Policies = NonNullable<MenuDocumentInput['policies']>;

function menu(opts: { feeTaxable?: boolean; policies?: Partial<Policies> } = {}): MenuDocument {
  const m = menuBuilder('loc_test')
    .taxCategory('food', 825)
    .taxCategory('beverage', 0)
    .category('pizza')
    .category('drinks')
    .pizza('pizza_cheese', { name: 'Cheese Pizza', prices: { large: 1599 } })
    .item('soda_2l', {
      name: '2-Liter Soda',
      categoryId: 'drinks',
      prices: { regular: 349 },
      taxCategoryId: 'beverage',
    })
    .zone('zone_a', 300, { name: 'Zone A', minimumSubtotalCents: 1500 })
    .zone('zone_b', 500, { name: 'Zone B', minimumSubtotalCents: 2000 })
    .coupon('freedeliv', {
      code: 'FREEDELIV',
      description: 'Free delivery',
      type: 'FREE_DELIVERY',
      fulfillmentTypes: ['DELIVERY'],
    })
    .coupon('save5', { code: 'SAVE5', description: '$5 off', type: 'FIXED', amountCents: 500 })
    .policies(opts.policies ?? {})
    .build();
  if (opts.feeTaxable !== undefined) m.delivery.feeTaxable = opts.feeTaxable;
  return m;
}

const pickup = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const delivery = (zone?: string) =>
  PricingContextSchema.parse({ ...pickup, fulfillmentType: 'DELIVERY', deliveryZoneId: zone });

function quote(lines: unknown[], ctx = pickup, m = menu(), codes: string[] = []): QuoteResult {
  return price(CartSchema.parse({ lines, couponCodes: codes }), m, ctx);
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);
const PIZZA = { itemId: 'pizza_cheese', variantId: 'large' };
const SODA = { itemId: 'soda_2l', variantId: 'regular' };

describe('fees and tax (M2-T11)', () => {
  it('adds the zone delivery fee, untaxed by default, and totals correctly', () => {
    const r = ok(quote([PIZZA, SODA], delivery('zone_a')));
    // The line reads "Delivery fee" and nothing else (owner, 2026-11-23): the area's name is
    // not on the order screen or the driver's receipt. The kind, cents and tax are as before.
    expect(r.fees).toEqual([
      { kind: 'DELIVERY', label: 'Delivery fee', cents: 300, taxable: false },
    ]);
    expect(r.feeCents).toBe(300);
    expect(r.taxes).toEqual([
      { taxCategoryId: 'beverage', rateBps: 0, taxableCents: 349, taxCents: 0 },
      { taxCategoryId: 'food', rateBps: 825, taxableCents: 1599, taxCents: 132 }, // 131.92
    ]);
    expect(r.totalCents).toBe(1599 + 349 + 300 + 132);
    expect(r.explanation).toContain('Delivery fee $3.00');
    expect(r.explanation.join(' | ')).not.toContain('Zone A');
  });

  it('taxes the delivery fee when the policy says so (Q-06)', () => {
    const r = ok(quote([PIZZA], delivery('zone_a'), menu({ feeTaxable: true })));
    expect(r.fees).toEqual([
      { kind: 'DELIVERY', label: 'Delivery fee', cents: 300, taxable: true, taxCategoryId: 'food' },
    ]);
    // 8.25% of (1599 + 300) = 156.67 → 157
    expect(r.taxCents).toBe(157);
  });

  it('pickup orders carry no delivery fee', () => {
    const r = ok(quote([PIZZA]));
    expect(r.fees).toEqual([]);
  });

  it('enforces the zone minimum on the post-discount food total', () => {
    expect(errs(quote([SODA], delivery('zone_a')))).toEqual([
      'BELOW_DELIVERY_MINIMUM: Delivery to Zone A needs at least $15.00 of food (currently $3.49)',
    ]);
    expect(errs(quote([PIZZA], delivery('zone_b'), menu(), ['SAVE5']))[0]).toMatch(
      /needs at least \$20\.00 of food \(currently \$10\.99\)/,
    );
    expect(
      ok(quote([{ ...PIZZA, quantity: 2 }], delivery('zone_a'), menu(), ['SAVE5'])).feeCents,
    ).toBe(300);
  });

  it('the fee line is the same words in every zone; only the amount is the zone’s', () => {
    const a = ok(quote([{ ...PIZZA, quantity: 2 }], delivery('zone_a')));
    const b = ok(quote([{ ...PIZZA, quantity: 2 }], delivery('zone_b')));
    expect(a.fees).toEqual([
      { kind: 'DELIVERY', label: 'Delivery fee', cents: 300, taxable: false },
    ]);
    expect(b.fees).toEqual([
      { kind: 'DELIVERY', label: 'Delivery fee', cents: 500, taxable: false },
    ]);
    // 8.25% of 3198 = 263.835 → 264, the fee untaxed.
    expect(a.totalCents).toBe(3198 + 300 + 264);
    expect(b.totalCents).toBe(3198 + 500 + 264);
  });

  it('needs a known, active zone for delivery', () => {
    expect(errs(quote([PIZZA], delivery()))).toEqual([
      'OUT_OF_ZONE: Delivery needs a delivery zone (address lookup picks it)',
    ]);
    const r = quote([PIZZA], delivery('zone_z'));
    expect(errs(r)).toEqual(['OUT_OF_ZONE: "zone_z" is not a delivery zone we serve']);
    if (!r.ok) expect(r.errors[0]?.suggestions).toEqual(['zone_a', 'zone_b']);
  });

  it('FREE_DELIVERY waives the fee and says what it saved', () => {
    const r = ok(quote([PIZZA], delivery('zone_a'), menu(), ['FREEDELIV']));
    expect(r.fees).toEqual([
      { kind: 'DELIVERY', label: 'Delivery fee (waived)', cents: 0, taxable: false },
    ]);
    expect(r.adjustments[0]).toMatchObject({
      code: 'FREEDELIV',
      label: 'Free delivery (saved $3.00)',
      cents: 0,
    });
    expect(r.totalCents).toBe(1599 + 132);
    expect(r.explanation).toContain('Free delivery (saved $3.00)');
    expect(r.explanation).toContain('Delivery fee (waived) $0.00');
  });

  it('a waived fee is not taxed where the fee is taxed (Cassidy’s since 2026-11-23, Q-06)', () => {
    const taxed = menu({ feeTaxable: true });
    // Charged: 8.25% of (1599 + 300) = 156.67 → 157. Waived: the fee is nothing, so the tax
    // is on the food alone, 8.25% of 1599 = 131.92 → 132, and the total is as with no fee.
    expect(ok(quote([PIZZA], delivery('zone_a'), taxed)).taxCents).toBe(157);
    const r = ok(quote([PIZZA], delivery('zone_a'), taxed, ['FREEDELIV']));
    expect(r.fees).toEqual([
      { kind: 'DELIVERY', label: 'Delivery fee (waived)', cents: 0, taxable: false },
    ]);
    expect(r.taxes).toEqual([
      { taxCategoryId: 'food', rateBps: 825, taxableCents: 1599, taxCents: 132 },
    ]);
    expect(r.feeCents).toBe(0);
    expect(r.totalCents).toBe(1599 + 132);
  });

  it('adds a service fee percentage on the net when the policy sets one (Q-17)', () => {
    const r = ok(quote([PIZZA, SODA], pickup, menu({ policies: { serviceFeeBps: 300 } })));
    // 3% of 1948 = 58.44 → 58, untaxed
    expect(r.fees).toEqual([
      { kind: 'SERVICE', label: 'Service fee (3.00%)', cents: 58, taxable: false },
    ]);
    expect(r.totalCents).toBe(1948 + 58 + 132);
  });
});
