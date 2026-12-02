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

function menu(policies: Partial<Policies> = {}): MenuDocument {
  return menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .topping('pepperoni', { large: 200 }, { tier: 'A', printLabel: 'PEPP' })
    .topping('mushroom', { large: 125 }, { tier: 'A' })
    .topping('black_olive', { large: 100 }, { tier: 'A', printLabel: 'BLK OLV' })
    .topping('sausage', { large: 200 }, { tier: 'A' })
    .topping('chicken', { large: 275 }, { tier: 'B' })
    .topping('artichoke', { large: 325 }, { tier: 'C' })
    .toppingGroup('toppings', [
      'pepperoni',
      'mushroom',
      'black_olive',
      'sausage',
      'chicken',
      'artichoke',
    ])
    .pizza('pizza_combination', {
      name: 'Combination',
      prices: { large: 2199 },
      groups: ['toppings'],
      recipe: ['pepperoni', 'mushroom', 'black_olive'],
    })
    .policies(policies)
    .build();
}

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

interface Mod {
  modifierId: string;
  portion?: string;
  action?: string;
  replacesModifierId?: string;
}
function combo(mods: Mod[], m = menu()): QuoteResult {
  return price(
    CartSchema.parse({
      lines: [{ itemId: 'pizza_combination', variantId: 'large', modifiers: mods }],
    }),
    m,
    ctx,
  );
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const extra = (r: QuoteOk): number => (r.lines[0]?.unitCents ?? 0) - 2199;
const kitchen = (r: QuoteOk): string[] =>
  r.lines[0]?.kitchen.modifiers.map((k) => `${k.action}:${k.label}`) ?? [];
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);

describe('specialty recipes (M2-T06)', () => {
  it('a plain specialty costs its base price; included toppings are silent and count 0', () => {
    const r = ok(combo([]));
    expect(r.lines[0]?.unitCents).toBe(2199);
    expect(r.lines[0]?.toppingCount).toBe(0);
    expect(kitchen(r)).toEqual([]);
    expect(r.explanation[0]).toBe('Large Combination $21.99');
  });

  it('adding a topping that is already included changes nothing', () => {
    const r = ok(combo([{ modifierId: 'pepperoni' }]));
    expect(extra(r)).toBe(0);
    expect(kitchen(r)).toEqual([]);
  });

  it('removing an included topping prints NO and credits removalCreditCents (0 by default)', () => {
    const r = ok(combo([{ modifierId: 'black_olive', action: 'REMOVE' }]));
    expect(extra(r)).toBe(0);
    expect(kitchen(r)).toEqual(['REMOVE:NO BLK OLV']);

    const credit = ok(
      combo([{ modifierId: 'black_olive', action: 'REMOVE' }], menu({ removalCreditCents: 50 })),
    );
    expect(extra(credit)).toBe(-50);
    expect(credit.explanation).toContain('  No Black Olive −$0.50');
  });

  it('EXTRA and DOUBLE on an included topping charge only the additional portions', () => {
    expect(extra(ok(combo([{ modifierId: 'pepperoni', action: 'EXTRA' }])))).toBe(200);
    expect(extra(ok(combo([{ modifierId: 'mushroom', action: 'DOUBLE' }])))).toBe(125);
    expect(ok(combo([{ modifierId: 'pepperoni', action: 'EXTRA' }])).lines[0]?.toppingCount).toBe(
      1,
    );
    expect(extra(ok(combo([{ modifierId: 'pepperoni', action: 'EXTRA', portion: 'LEFT' }])))).toBe(
      100,
    );
  });

  it('LIGHT on an included topping is free and prints', () => {
    const r = ok(combo([{ modifierId: 'black_olive', action: 'LIGHT' }]));
    expect(extra(r)).toBe(0);
    expect(kitchen(r)).toEqual(['LIGHT:LIGHT BLK OLV']);
  });

  it('added toppings beyond the recipe are charged normally', () => {
    const r = ok(combo([{ modifierId: 'sausage' }, { modifierId: 'chicken', portion: 'RIGHT' }]));
    expect(extra(r)).toBe(200 + 138); // 275 / 2 = 137.5 → 138
    expect(r.lines[0]?.toppingCount).toBe(1.5);
  });

  describe('substitutions (Q-04)', () => {
    const sub = (newId: string, oldId: string, m?: MenuDocument) =>
      combo([{ modifierId: newId, action: 'SUBSTITUTE', replacesModifierId: oldId }], m);

    it('equal or lower tier is free by default and prints NO old / SUB new', () => {
      const r = ok(sub('sausage', 'black_olive'));
      expect(extra(r)).toBe(0);
      expect(kitchen(r)).toEqual(['REMOVE:NO BLK OLV', 'SUBSTITUTE:SUB Sausage']);
      expect(r.lines[0]?.toppingCount).toBe(0);
      expect(r.explanation).toContain('  Substitute Sausage for Black Olive no charge');
    });

    it('higher tier: full price by default, or the difference, or not allowed', () => {
      expect(extra(ok(sub('chicken', 'black_olive')))).toBe(275);
      expect(
        extra(
          ok(sub('chicken', 'black_olive', menu({ substitutionHigherTier: 'CHARGE_DIFFERENCE' }))),
        ),
      ).toBe(175);
      expect(
        extra(
          ok(sub('artichoke', 'pepperoni', menu({ substitutionHigherTier: 'CHARGE_DIFFERENCE' }))),
        ),
      ).toBe(125);
      expect(
        errs(sub('chicken', 'black_olive', menu({ substitutionHigherTier: 'NOT_ALLOWED' }))),
      ).toEqual([
        'INVALID_ACTION: Chicken cannot replace Black Olive on Combination (higher tier); add it instead',
      ]);
    });

    it('equal/lower tier can be charged full price by policy', () => {
      expect(
        extra(
          ok(sub('sausage', 'black_olive', menu({ substitutionEqualOrLowerTier: 'FULL_PRICE' }))),
        ),
      ).toBe(200);
    });

    it('rejects malformed substitutions', () => {
      expect(errs(combo([{ modifierId: 'sausage', action: 'SUBSTITUTE' }]))[0]).toMatch(
        /^INVALID_ACTION: .*which topping/,
      );
      expect(errs(sub('sausage', 'chicken'))[0]).toMatch(
        /^INVALID_ACTION: Chicken is not part of Combination/,
      );
      expect(errs(sub('pepperoni', 'black_olive'))[0]).toMatch(
        /^INVALID_ACTION: Pepperoni is already on Combination/,
      );
      expect(
        errs(
          combo([
            {
              modifierId: 'sausage',
              action: 'SUBSTITUTE',
              replacesModifierId: 'black_olive',
              portion: 'LEFT',
            },
          ]),
        )[0],
      ).toMatch(/^INVALID_PORTION/);
    });
  });

  it('still rejects removing a topping that is neither included nor a default', () => {
    expect(errs(combo([{ modifierId: 'sausage', action: 'REMOVE' }]))[0]).toMatch(
      /nothing to remove/,
    );
  });
});
