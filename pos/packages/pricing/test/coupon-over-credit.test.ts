import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema, type MenuDocument } from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

/**
 * $20 large + $10 medium, 8.25% tax. Coupons are built valid, then pushed past 100% the way an
 * old published menu could carry them (the admin allowed up to 999.99% before the schema cap).
 */
function menu(): MenuDocument {
  const m = menuBuilder('loc_test')
    .taxCategory('food', 825)
    .category('pizza')
    .pizza('pizza_cheese', { name: 'Cheese', prices: { medium: 1000, large: 2000 } })
    .coupon('bogo', {
      code: 'BOGO',
      description: 'Buy one get one',
      type: 'BOGO',
      bogo: { buy: 1, get: 1, discountBps: 10000 },
      appliesTo: { categoryIds: ['pizza'] },
    })
    .coupon('big', { code: 'BIG', description: 'Big percent', type: 'PERCENT', percentBps: 10000 })
    .build();
  for (const c of m.coupons) {
    if (c.bogo !== undefined) c.bogo.discountBps = 20000;
    if (c.type === 'PERCENT') c.percentBps = 15000;
  }
  return m;
}

const cart = (code: string) =>
  CartSchema.parse({
    lines: [
      { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large' },
      { lineId: 'b', itemId: 'pizza_cheese', variantId: 'medium' },
    ],
    couponCodes: [code],
  });

// Audit A9-01: BOGO 200% reported a 2000 discount while the lines carried 1000 (tax 165,
// total 1165). A unit is never credited more than it costs, and the adjustment reports
// exactly what the lines carry.
describe('a coupon above 100% (A9-01)', () => {
  it('BOGO 200%: the free unit costs 0, never less; discount 1000, tax 165, total 2165', () => {
    const r = price(cart('BOGO'), menu(), ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.lines.map((l) => [l.lineId, l.discountCents, l.taxableCents])).toEqual([
      ['a', 0, 2000],
      ['b', 1000, 0],
    ]);
    expect(r.adjustments.map((a) => [a.id, a.cents])).toEqual([['coupon:bogo', -1000]]);
    expect(r.discountCents).toBe(1000);
    expect(r.taxCents).toBe(165); // 2000 × 8.25% = 165
    expect(r.totalCents).toBe(2165); // 3000 − 1000 + 165
  });

  it('PERCENT 150%: each line goes to 0, never below; discount 3000, total 0', () => {
    const r = price(cart('BIG'), menu(), ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.lines.map((l) => [l.lineId, l.discountCents, l.taxableCents])).toEqual([
      ['a', 2000, 0],
      ['b', 1000, 0],
    ]);
    expect(r.adjustments.map((a) => a.cents)).toEqual([-3000]);
    expect(r.discountCents).toBe(3000);
    expect(r.totalCents).toBe(0);
  });
});
