import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema, type QuoteResult } from '@cassidys/contracts';
import { cassidysMenu, CASSIDYS_SPECIALTY } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * Owner, 2026-11-09 (SP-1 photo): Medium Pesto Chicken = 16.79 + 10.00 = 26.79, the
 * specialty row; Bacon or No Bacon is a forced choice (SP-1's forced modifier group), free.
 */
const menu = cassidysMenu('loc_hub');
const ctx = PricingContextSchema.parse({
  locationId: 'loc_hub',
  at: '2026-11-09T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const run = (lines: object[]): QuoteResult => price(CartSchema.parse({ lines }), menu, ctx);
const pesto = (variantId: string, ...modifierIds: string[]) => ({
  lineId: 'p',
  itemId: 'pizza_pesto_chicken',
  variantId,
  modifiers: modifierIds.map((modifierId) => ({ modifierId })),
});

describe('Pesto Chicken', () => {
  it('rings a Medium with bacon at 26.79, as SP-1', () => {
    const q = run([pesto('medium', 'pc_bacon')]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(2679);
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toContain('BACON');
  });

  it.each(['personal', 'small', 'medium', 'large', 'xlarge'] as const)(
    'follows the specialty row at %s, bacon or not',
    (size) => {
      for (const choice of ['pc_bacon', 'pc_no_bacon']) {
        const q = run([pesto(size, choice)]);
        if (!q.ok) throw new Error(JSON.stringify(q.errors));
        expect(q.subtotalCents).toBe(CASSIDYS_SPECIALTY[size]);
      }
    },
  );

  it('cannot go on without the bacon answer', () => {
    const q = run([pesto('large')]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('REQUIRED_GROUP_MISSING');
  });

  it('takes one answer only', () => {
    const q = run([pesto('large', 'pc_bacon', 'pc_no_bacon')]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('MAX_SELECTIONS_EXCEEDED');
  });

  it('prints NO BACON when the answer is no', () => {
    const q = run([pesto('small', 'pc_no_bacon')]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toContain('NO BACON');
  });

  it('has its recipe: pesto, chicken, tomatoes, red onions, garlic', () => {
    expect(menu.items.find((i) => i.id === 'pizza_pesto_chicken')?.recipe).toEqual({
      includedModifierIds: ['pesto_sauce', 'chicken', 'tomatoes', 'red_onion', 'garlic'],
    });
  });
});
