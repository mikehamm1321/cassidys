import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { cassidysMenu, menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * Audit 2026-11-19, item 7: behaviour that already works, pinned so a later change cannot
 * quietly break it. Expected values worked out by hand from the menus below.
 */
const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

const menu = () =>
  menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .category('drinks')
    .pizza('pizza_cheese', { prices: { medium: 1299, large: 1599 } })
    .item('soda', { categoryId: 'drinks', prices: { regular: 199 } })
    .coupon('ten', { description: '10% off', type: 'PERCENT', percentBps: 1000 })
    .coupon('three', {
      code: 'THREEOFF',
      description: '$3 off a pizza',
      type: 'FIXED',
      amountCents: 300,
      amountOff: 'ONE_UNIT',
    })
    .coupon('soda3', {
      code: 'SODA3',
      description: '$3 off a soda',
      type: 'FIXED',
      amountCents: 300,
      amountOff: 'ONE_UNIT',
      appliesTo: { categoryIds: ['drinks'] },
    })
    .build();

function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(r.errors.map((e) => `${e.code}: ${e.message}`).join('; '));
  return r;
}

describe('pinned coupon behaviour (audit 2026-11-19)', () => {
  it('a code entered twice ("TEN", " ten ") discounts once: 10% of 1599 = 160', () => {
    const r = ok(
      price(
        CartSchema.parse({
          lines: [{ lineId: 'a', itemId: 'pizza_cheese', variantId: 'large' }],
          couponCodes: ['TEN', ' ten '],
        }),
        menu(),
        ctx,
      ),
    );
    expect(r.adjustments.map((a) => [a.code, a.cents])).toEqual([['TEN', -160]]);
    expect(r.discountCents).toBe(160);
    expect(r.totalCents).toBe(1439);
  });

  it('ONE_UNIT $3 off with two pizzas on one line (quantity 2) takes 300 once', () => {
    const r = ok(
      price(
        CartSchema.parse({
          lines: [{ lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 2 }],
          couponCodes: ['THREEOFF'],
        }),
        menu(),
        ctx,
      ),
    );
    // 2 × 1599 = 3198; 300 off one unit → 2898.
    expect(r.lines.map((l) => [l.extendedCents, l.discountCents, l.taxableCents])).toEqual([
      [3198, 300, 2898],
    ]);
    expect(r.discountCents).toBe(300);
    expect(r.totalCents).toBe(2898);
  });

  it('ONE_UNIT $3 off takes it from the dearest unit, once, beside a cheaper quantity-2 line', () => {
    const r = ok(
      price(
        CartSchema.parse({
          lines: [
            { lineId: 'm', itemId: 'pizza_cheese', variantId: 'medium', quantity: 2 },
            { lineId: 'l', itemId: 'pizza_cheese', variantId: 'large', quantity: 2 },
          ],
          couponCodes: ['THREEOFF'],
        }),
        menu(),
        ctx,
      ),
    );
    // Medium 2 × 1299 = 2598 untouched; large 2 × 1599 = 3198 − 300 = 2898.
    expect(r.lines.map((l) => [l.lineId, l.discountCents])).toEqual([
      ['m', 0],
      ['l', 300],
    ]);
    expect(r.discountCents).toBe(300);
    expect(r.totalCents).toBe(2598 + 2898);
  });

  it('ONE_UNIT $3 off a $1.99 soda (quantity 2) takes 199, never below zero', () => {
    const r = ok(
      price(
        CartSchema.parse({
          lines: [{ lineId: 's', itemId: 'soda', variantId: 'regular', quantity: 2 }],
          couponCodes: ['SODA3'],
        }),
        menu(),
        ctx,
      ),
    );
    // 2 × 199 = 398; one unit at most: 199 off → 199.
    expect(r.lines.map((l) => [l.discountCents, l.taxableCents])).toEqual([[199, 199]]);
    expect(r.adjustments.map((a) => a.cents)).toEqual([-199]);
    expect(r.totalCents).toBe(199);
  });

  // The manual discount skips combo lines (coupons.ts): the special keeps its price.
  it('a manual 100% discount beside a lunch special frees only the à la carte pizza: total 987 (the special 899 + tax 88)', () => {
    const r = ok(
      price(
        CartSchema.parse({
          lines: [
            {
              lineId: 'l1',
              itemId: 'pizza_cheese',
              variantId: 'personal',
              modifiers: [{ modifierId: 'pepperoni' }],
              combo: { comboId: 'lunch_pizza_soda', instance: '1', slotId: 'pizza' },
            },
            {
              lineId: 'l2',
              itemId: 'soda_16oz',
              variantId: 'regular',
              modifiers: [{ modifierId: 'coke' }],
              combo: { comboId: 'lunch_pizza_soda', instance: '1', slotId: 'soda' },
            },
            { lineId: 'l3', itemId: 'pizza_cheese', variantId: 'large' },
          ],
          manualDiscount: { kind: 'PERCENT', bps: 10000, reason: 'comp' },
        }),
        cassidysMenu(),
        PricingContextSchema.parse({
          locationId: 'loc_cassidys',
          at: '2026-11-16T12:00:00-08:00', // Monday lunch
          channel: 'COUNTER',
          fulfillmentType: 'PICKUP',
        }),
      ),
    );
    // As LS-COUP-001: pizza 814 (discount 138, taxable 676), soda 269 (46, 223), Large 2189.
    // Manual 100% on the Large only: 2189. Subtotal 3272; discount 184 + 2189 = 2373.
    // Tax 9.75%: food 676 → 65.91 → 66; beverage 223 → 21.7425 → 22; tax 88.
    // Total 3272 − 2373 + 88 = 987.
    expect(r.lines.map((l) => [l.lineId, l.discountCents, l.taxableCents])).toEqual([
      ['l1', 138, 676],
      ['l2', 46, 223],
      ['l3', 2189, 0],
    ]);
    expect(r.adjustments.map((a) => [a.id, a.cents])).toEqual([
      ['combo:lunch_pizza_soda:1', -184],
      ['manual', -2189],
    ]);
    expect(r.subtotalCents).toBe(3272);
    expect(r.discountCents).toBe(2373);
    expect(r.taxCents).toBe(88);
    expect(r.totalCents).toBe(987);
  });
});
