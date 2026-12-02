import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema, type QuoteOk } from '@cassidys/contracts';
import { placeholderMenu } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * The placeholder menu (M2-T02) and the engine must agree on every rule the
 * engine implements so far. Numbers here come from the fixture's own prices
 * and are not Cassidy's.
 */
const ctx = PricingContextSchema.parse({
  locationId: 'loc_placeholder',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

describe('placeholder menu through the engine', () => {
  const menu = placeholderMenu();

  it('prices a custom large pizza with whole and half toppings', () => {
    const cheese = menu.items.find((i) => i.id === 'pizza_cheese');
    const large = cheese?.variants.find((v) => v.sizeKey === 'large');
    const pepperoni = menu.modifiers.find((m) => m.id === 'pepperoni');
    const mushroom = menu.modifiers.find((m) => m.id === 'mushroom');
    expect(large && pepperoni && mushroom).toBeTruthy();

    const r = price(
      CartSchema.parse({
        lines: [
          {
            itemId: 'pizza_cheese',
            variantId: large?.id,
            modifiers: [{ modifierId: 'pepperoni' }, { modifierId: 'mushroom', portion: 'LEFT' }],
          },
        ],
      }),
      menu,
      ctx,
    );
    expect(r.ok).toBe(true);
    const q = r as QuoteOk;
    const pepp = pepperoni?.pricesBySize['large'] ?? pepperoni?.defaultPriceCents ?? 0;
    const mush = mushroom?.pricesBySize['large'] ?? mushroom?.defaultPriceCents ?? 0;
    expect(q.lines[0]?.unitCents).toBe((large?.priceCents ?? 0) + pepp + Math.round(mush / 2));
    expect(q.lines[0]?.toppingCount).toBe(1.5);
    expect(q.taxCents).toBe(0); // placeholder: tax 0 until Q-01
    expect(q.warnings[0]).toMatch(/placeholder/);
  });

  it('every active item prices in its first variant with group defaults only', () => {
    const failures: string[] = [];
    for (const item of menu.items.filter((i) => i.active && i.available)) {
      const variant = item.variants[0];
      if (variant === undefined) continue;
      // Required groups without defaults need an explicit pick: choose the first option.
      const modifiers = item.modifierGroupIds.flatMap((gid) => {
        const g = menu.modifierGroups.find((x) => x.id === gid);
        if (g === undefined || g.minSelect === 0 || g.defaultModifierIds.length > 0) return [];
        return [{ modifierId: g.modifierIds[0] ?? '' }];
      });
      const r = price(
        CartSchema.parse({ lines: [{ itemId: item.id, variantId: variant.id, modifiers }] }),
        menu,
        ctx,
      );
      if (!r.ok) failures.push(`${item.id}: ${r.errors.map((e) => e.code).join(',')}`);
      else if ((r.lines[0]?.unitCents ?? 0) < variant.priceCents)
        failures.push(`${item.id}: unit below base`);
    }
    expect(failures).toEqual([]);
  });

  it('all six specialties are pizzas with recipes drawn from the toppings group', () => {
    const toppings = new Set(
      menu.modifierGroups.find((g) => g.id === 'toppings')?.modifierIds ?? [],
    );
    const specialties = menu.items.filter((i) => i.kind === 'PIZZA' && i.recipe !== undefined);
    expect(specialties).toHaveLength(6);
    for (const s of specialties) {
      for (const t of s.recipe?.includedModifierIds ?? [])
        expect(toppings.has(t), `${s.id}:${t}`).toBe(true);
    }
  });
});
