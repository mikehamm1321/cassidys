import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  type MenuDocument,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { placeholderMenu } from '@cassidys/testing';

/** Cart lines as written (the schema fills defaults). */
interface CartInput {
  lines: Record<string, unknown>[];
}
import { price } from '../src/index';

/**
 * Q-80 (owner, 2026-11-22): a size or a topping can be sold out in one tap. The engine
 * refuses an out size by name; a topping that is out and was asked for is refused; one the
 * pizza would have had anyway (a group default, a specialty's recipe) is left off and the
 * quote and the ticket say so, never silently.
 */
const ctx = PricingContextSchema.parse({
  locationId: 'loc_placeholder',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

function menuWith(change: (doc: MenuDocument) => void): MenuDocument {
  const doc = structuredClone(placeholderMenu());
  change(doc);
  return MenuDocumentSchema.parse(doc);
}
const sizeOut = (itemIds: string[] | 'all', sizeKey: string) => (doc: MenuDocument) => {
  for (const item of doc.items)
    if (itemIds === 'all' || itemIds.includes(item.id))
      for (const v of item.variants) if (v.sizeKey === sizeKey) v.available = false;
};
const toppingOut = (id: string) => (doc: MenuDocument) => {
  const m = doc.modifiers.find((x) => x.id === id);
  if (m === undefined) throw new Error(id);
  m.available = false;
};
function quote(lines: CartInput['lines'], menu: MenuDocument): QuoteResult {
  return price(CartSchema.parse({ lines }), menu, ctx);
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const large = (itemId: string, extra: Partial<CartInput['lines'][number]> = {}) => ({
  lineId: 'p',
  itemId,
  variantId: 'large',
  ...extra,
});

describe('a sold-out size (Q-80)', () => {
  it('is refused with VARIANT_UNAVAILABLE naming it, offering the sizes still in stock', () => {
    const r = quote([large('pizza_cheese')], menuWith(sizeOut('all', 'large')));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({
      code: 'VARIANT_UNAVAILABLE',
      path: 'lines.0.variantId',
      lineId: 'p',
      suggestions: ['small', 'medium', 'xlarge'],
    });
    expect(r.errors[0]?.message).toContain('Large 14"');
    expect(r.errors[0]?.message).toContain('sold out');
  });

  it('leaves the other sizes alone', () => {
    const r = ok(
      quote([{ ...large('pizza_cheese'), variantId: 'medium' }], menuWith(sizeOut('all', 'large'))),
    );
    expect(r.subtotalCents).toBe(1399);
  });

  it('an item-specific out size refuses only that item', () => {
    const menu = menuWith(sizeOut(['pizza_combination'], 'large'));
    expect(ok(quote([large('pizza_cheese')], menu)).subtotalCents).toBe(1599);
    const r = quote([large('pizza_combination')], menu);
    expect(!r.ok && r.errors.map((e) => e.code)).toEqual(['VARIANT_UNAVAILABLE']);
  });

  it('refuses a half-and-half whose section pizza is out in that size', () => {
    const r = quote(
      [
        large('pizza_cheese', {
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_cheese' },
              { portion: 'RIGHT', itemId: 'pizza_combination' },
            ],
          },
        }),
      ],
      menuWith(sizeOut(['pizza_combination'], 'large')),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => [e.code, e.path])).toEqual([
      ['VARIANT_UNAVAILABLE', 'lines.0.sections.parts.1.itemId'],
    ]);
  });

  it('refuses a combo slot filled with that size', () => {
    const r = quote(
      [
        large('pizza_cheese', {
          combo: { comboId: 'family_deal', instance: '1', slotId: 'pizza' },
        }),
        {
          lineId: 'b',
          itemId: 'breadsticks',
          variantId: 'regular',
          combo: { comboId: 'family_deal', instance: '1', slotId: 'side' },
        },
        {
          lineId: 'd',
          itemId: 'soda_2l',
          variantId: 'regular',
          modifiers: [],
          combo: { comboId: 'family_deal', instance: '1', slotId: 'drink' },
        },
      ],
      menuWith(sizeOut('all', 'large')),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.code)).toContain('VARIANT_UNAVAILABLE');
  });
});

describe('a sold-out topping (Q-80)', () => {
  it('asked for, is still refused with MODIFIER_UNAVAILABLE', () => {
    const r = quote(
      [large('pizza_cheese', { modifiers: [{ modifierId: 'mushroom' }] })],
      menuWith(toppingOut('mushroom')),
    );
    expect(!r.ok && r.errors.map((e) => e.code)).toEqual(['MODIFIER_UNAVAILABLE']);
  });

  it("in a specialty's recipe: the pizza is sold without it, and the quote and ticket say so", () => {
    const normal = ok(quote([large('pizza_combination')], placeholderMenu()));
    const r = ok(quote([large('pizza_combination')], menuWith(toppingOut('mushroom'))));
    // No removal credit on the placeholder menu (removalCreditCents 0): same price.
    expect(r.subtotalCents).toBe(normal.subtotalCents);
    expect(r.lines[0]?.kitchen.modifiers).toContainEqual({
      label: 'NO MUSH',
      portion: 'WHOLE',
      action: 'REMOVE',
    });
    expect(r.lines[0]?.components).toContainEqual(
      expect.objectContaining({ label: 'No Mushroom (sold out)', action: 'REMOVE', cents: 0 }),
    );
    expect(r.warnings.join('\n')).toMatch(/No Mushroom today/);
    expect(r.explanation.join('\n')).toContain('No Mushroom (sold out)');
    expect(normal.warnings.join('\n')).not.toMatch(/today/);
  });

  it('left off a recipe follows the removal-credit policy, as if the customer said "no"', () => {
    const credit = (doc: MenuDocument) => {
      toppingOut('mushroom')(doc);
      doc.policies.removalCreditCents = 100;
    };
    const auto = ok(quote([large('pizza_combination')], menuWith(credit)));
    const asked = ok(
      quote(
        [large('pizza_combination', { modifiers: [{ modifierId: 'mushroom', action: 'REMOVE' }] })],
        menuWith((d) => {
          d.policies.removalCreditCents = 100;
        }),
      ),
    );
    expect(auto.subtotalCents).toBe(asked.subtotalCents);
    expect(auto.subtotalCents).toBe(2149 - 100);
  });

  it('can always be taken off by hand, without a second "no" line', () => {
    const r = ok(
      quote(
        [large('pizza_combination', { modifiers: [{ modifierId: 'mushroom', action: 'REMOVE' }] })],
        menuWith(toppingOut('mushroom')),
      ),
    );
    const no = r.lines[0]?.kitchen.modifiers.filter((m) => m.label === 'NO MUSH') ?? [];
    expect(no).toHaveLength(1);
  });

  it('swapped away on a specialty, is not also left off', () => {
    const r = ok(
      quote(
        [
          large('pizza_combination', {
            modifiers: [
              { modifierId: 'pineapple', action: 'SUBSTITUTE', replacesModifierId: 'mushroom' },
            ],
          }),
        ],
        menuWith(toppingOut('mushroom')),
      ),
    );
    expect(r.lines[0]?.kitchen.modifiers.filter((m) => m.label === 'NO MUSH')).toHaveLength(1);
    expect(r.warnings.join('\n')).not.toMatch(/today/);
  });

  it('on one half of a split pizza is left off that half only', () => {
    const r = ok(
      quote(
        [
          large('pizza_cheese', {
            sections: {
              style: 'HALVES',
              parts: [
                { portion: 'LEFT', itemId: 'pizza_cheese' },
                { portion: 'RIGHT', itemId: 'pizza_combination' },
              ],
            },
          }),
        ],
        menuWith(toppingOut('mushroom')),
      ),
    );
    expect(r.lines[0]?.kitchen.modifiers).toContainEqual({
      label: 'NO MUSH',
      portion: 'RIGHT',
      action: 'REMOVE',
    });
    expect(r.warnings.join('\n')).toMatch(/No Mushroom today/);
  });

  it('as the only default of a required group does not count: the line asks for another', () => {
    const menu = menuWith(toppingOut('sauce_red'));
    const r = quote([large('pizza_cheese')], menu);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ code: 'REQUIRED_GROUP_MISSING', groupId: 'sauce' });
    expect(r.errors[0]?.message).toContain('Red Sauce is sold out');
    const white = ok(
      quote([large('pizza_cheese', { modifiers: [{ modifierId: 'sauce_white' }] })], menu),
    );
    expect(white.subtotalCents).toBe(1599);
  });

  it('as a default of an optional group is left off with its charge, and said', () => {
    // An optional group with a priced default: deep dish by default on the bake group.
    const menu = menuWith((doc) => {
      const crust = doc.modifierGroups.find((g) => g.id === 'crust');
      if (crust === undefined) throw new Error('crust');
      crust.minSelect = 0;
      crust.defaultModifierIds = ['crust_deep_dish'];
      toppingOut('crust_deep_dish')(doc);
    });
    const r = ok(quote([large('pizza_cheese')], menu));
    // 1599 base; deep dish (150 on a large) is not on it, so not charged.
    expect(r.subtotalCents).toBe(1599);
    expect(r.lines[0]?.kitchen.modifiers).toContainEqual({
      label: 'NO DEEP DISH',
      portion: 'WHOLE',
      action: 'REMOVE',
    });
    expect(r.warnings.join('\n')).toMatch(/No Deep Dish today/);
  });

  it('nothing sold out: no warning and no extra line', () => {
    const r = ok(quote([large('pizza_combination')], placeholderMenu()));
    expect(r.warnings.filter((w) => w.includes('today'))).toEqual([]);
    expect(r.lines[0]?.components.some((c) => c.label.includes('sold out'))).toBe(false);
  });
});
