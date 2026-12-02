import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema, type QuoteResult } from '@cassidys/contracts';
import { cassidysMenu, CASSIDYS_SPECIALTY } from '@cassidys/testing';
import { price } from '../src/index';
import { specialtyOnly } from '../src/engine/validate';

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
interface Half {
  itemId?: string;
  bacon?: string | string[];
  toppings?: string[];
}
const part = (portion: 'LEFT' | 'RIGHT', h: Half) => ({
  portion,
  itemId: h.itemId ?? 'pizza_cheese',
  modifiers: [...[h.bacon ?? []].flat(), ...(h.toppings ?? [])].map((modifierId) => ({
    modifierId,
  })),
});
/** A Large split in halves: the line is the plain pizza, each half its own pizza (ADR-0011). */
const halves = (left: Half, right: Half, lineModifierIds: string[] = []) => ({
  lineId: 'p',
  itemId: 'pizza_cheese',
  variantId: 'large',
  modifiers: lineModifierIds.map((modifierId) => ({ modifierId })),
  sections: { style: 'HALVES', parts: [part('LEFT', left), part('RIGHT', right)] },
});
const PESTO = 'pizza_pesto_chicken';
const kitchenOf = (q: QuoteResult) =>
  q.ok ? (q.lines[0]?.kitchen.modifiers.map((m) => `${m.label}@${m.portion}`) ?? []) : [];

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

  it('cannot go on the line of a plain split pizza (the answer belongs to its half)', () => {
    const q = run([halves({ itemId: 'pizza_pesto_chicken', bacon: 'pc_bacon' }, {}, ['pc_bacon'])]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('MODIFIER_NOT_ALLOWED');
  });

  it('has its recipe: pesto, chicken, tomatoes, red onions, garlic', () => {
    expect(menu.items.find((i) => i.id === 'pizza_pesto_chicken')?.recipe).toEqual({
      includedModifierIds: ['pesto_sauce', 'chicken', 'tomatoes', 'red_onion', 'garlic'],
    });
  });
});

/**
 * Owner, 2026-11-09: "The pesto needs to ask even if it's a half pizza." A specialty's own
 * forced choice (one the plain pizza does not have) is answered on its half, as SP-1 does.
 */
describe('Pesto Chicken as one half', () => {
  it('cannot go on without the bacon answer for its half', () => {
    const q = run([halves({ itemId: PESTO }, {})]);
    expect(q.ok).toBe(false);
    if (q.ok) return;
    const missing = q.errors.find((e) => e.code === 'REQUIRED_GROUP_MISSING');
    expect(missing?.groupId).toBe('pesto_chicken_bacon');
    expect(missing?.path).toBe('lines.0.sections.parts.0');
  });

  it('asks on each Pesto Chicken half', () => {
    const q = run([halves({ itemId: PESTO, bacon: 'pc_bacon' }, { itemId: PESTO })]);
    expect(q.ok).toBe(false);
    if (!q.ok)
      expect(
        q.errors.filter((e) => e.code === 'REQUIRED_GROUP_MISSING').map((e) => e.path),
      ).toEqual(['lines.0.sections.parts.1']);
  });

  it('takes the answer on its half, prints it for that half and keeps the split price', () => {
    const q = run([halves({ itemId: PESTO, bacon: 'pc_bacon' }, { toppings: ['pepperoni'] })]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    // The dearer half sets the price; the bacon answer is free.
    expect(q.subtotalCents).toBe(CASSIDYS_SPECIALTY.large);
    expect(kitchenOf(q)).toContain('BACON@LEFT');
  });

  it('prints NO BACON for that half when the answer is no', () => {
    const q = run([halves({}, { itemId: PESTO, bacon: 'pc_no_bacon' })]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(kitchenOf(q)).toContain('NO BACON@RIGHT');
    expect(q.subtotalCents).toBe(CASSIDYS_SPECIALTY.large);
  });

  it('keeps a different answer on each half', () => {
    const q = run([
      halves({ itemId: PESTO, bacon: 'pc_bacon' }, { itemId: PESTO, bacon: 'pc_no_bacon' }),
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(kitchenOf(q)).toEqual(expect.arrayContaining(['BACON@LEFT', 'NO BACON@RIGHT']));
    expect(q.subtotalCents).toBe(CASSIDYS_SPECIALTY.large);
  });

  it('with Pesto Chicken as the split line, the bacon still belongs to the Pesto half', () => {
    // No pesto half: the bacon answer is no whole-pizza choice (it would print free BACON).
    const noPesto = run([{ ...halves({}, {}, ['pc_bacon']), itemId: PESTO }]);
    expect(noPesto.ok).toBe(false);
    if (!noPesto.ok) expect(noPesto.errors.map((e) => e.code)).toContain('MODIFIER_NOT_ALLOWED');
    // One pesto half: answered in that half, as with the plain pizza as the line.
    const oneHalf = run([{ ...halves({ itemId: PESTO, bacon: 'pc_bacon' }, {}), itemId: PESTO }]);
    if (!oneHalf.ok) throw new Error(JSON.stringify(oneHalf.errors));
    expect(kitchenOf(oneHalf)).toContain('BACON@LEFT');
    expect(oneHalf.subtotalCents).toBe(CASSIDYS_SPECIALTY.large);
    const unanswered = run([{ ...halves({ itemId: PESTO }, {}), itemId: PESTO }]);
    expect(unanswered.ok).toBe(false);
    // Both halves Pesto Chicken: still asked on each half, never once for the whole pizza.
    const onLine = run([
      { ...halves({ itemId: PESTO }, { itemId: PESTO }, ['pc_no_bacon']), itemId: PESTO },
    ]);
    expect(onLine.ok).toBe(false);
    const both = run([
      {
        ...halves({ itemId: PESTO, bacon: 'pc_bacon' }, { itemId: PESTO, bacon: 'pc_no_bacon' }),
        itemId: PESTO,
      },
    ]);
    if (!both.ok) throw new Error(JSON.stringify(both.errors));
    expect(kitchenOf(both)).toEqual(expect.arrayContaining(['BACON@LEFT', 'NO BACON@RIGHT']));
  });

  it('refuses the answer given as a swap for a recipe topping', () => {
    const q = run([
      {
        ...halves({ itemId: PESTO }, {}),
        sections: {
          style: 'HALVES',
          parts: [
            {
              portion: 'LEFT',
              itemId: PESTO,
              modifiers: [
                { modifierId: 'pc_bacon', action: 'SUBSTITUTE', replacesModifierId: 'chicken' },
              ],
            },
            part('RIGHT', {}),
          ],
        },
      },
    ]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('INVALID_ACTION');
  });

  it('takes one answer per half', () => {
    const q = run([halves({ itemId: PESTO, bacon: ['pc_bacon', 'pc_no_bacon'] }, {})]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('MAX_SELECTIONS_EXCEEDED');
  });

  it('is not an option on a half that is not Pesto Chicken', () => {
    const q = run([halves({ bacon: 'pc_bacon' }, {})]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('MODIFIER_NOT_ALLOWED');
  });

  it('still keeps whole-pizza choices (crust) off a half', () => {
    const q = run([halves({ itemId: PESTO, bacon: 'pc_bacon', toppings: ['crust_pan'] }, {})]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('INVALID_PORTION');
  });

  it('charges a priced answer at the half price, like a half topping', () => {
    const priced = structuredClone(menu);
    const bacon = priced.modifiers.find((m) => m.id === 'pc_bacon');
    if (bacon === undefined) throw new Error('pc_bacon missing');
    bacon.defaultPriceCents = 300;
    bacon.pricesBySize = {};
    const q = price(
      CartSchema.parse({ lines: [halves({ itemId: PESTO, bacon: 'pc_bacon' }, {})] }),
      priced,
      ctx,
    );
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(CASSIDYS_SPECIALTY.large + 150);
  });

  it('applies and prints a default answer on its half when the cashier leaves it', () => {
    const defaulted = structuredClone(menu);
    const group = defaulted.modifierGroups.find((g) => g.id === 'pesto_chicken_bacon');
    if (group === undefined) throw new Error('pesto_chicken_bacon missing');
    group.defaultModifierIds = ['pc_bacon'];
    const q = price(CartSchema.parse({ lines: [halves({}, { itemId: PESTO })] }), defaulted, ctx);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(kitchenOf(q)).toContain('BACON@RIGHT');
  });
});

/** Review finding: a menu that cannot show which groups are specialty-only keeps the old rules. */
describe('the specialty-only rule fails safe', () => {
  const panSplit = {
    ...halves({ itemId: PESTO, bacon: 'pc_bacon' }, {}, ['crust_pan']),
  };
  it('reads Pesto Chicken bacon as the only specialty-only group on our menu', () => {
    expect([...specialtyOnly(menu.items)]).toEqual(['pesto_chicken_bacon']);
  });

  it('with no plain pizza, nothing is specialty-only (crust stays a whole-pizza choice)', () => {
    const items = menu.items.map((i) =>
      i.kind === 'PIZZA' && (i.recipe?.includedModifierIds.length ?? 0) === 0
        ? { ...i, recipe: { includedModifierIds: ['pepperoni'] } }
        : i,
    );
    expect(specialtyOnly(items).size).toBe(0);
  });

  it('a group every specialty carries but the plain pizza lacks is not specialty-only', () => {
    const items = menu.items.map((i) =>
      i.kind === 'PIZZA' && (i.recipe?.includedModifierIds.length ?? 0) === 0
        ? { ...i, modifierGroupIds: i.modifierGroupIds.filter((g) => g !== 'crust') }
        : i,
    );
    expect(specialtyOnly(items).has('crust')).toBe(false);
    expect(specialtyOnly(items).has('pesto_chicken_bacon')).toBe(true);
  });

  it('pan crust on a split pizza with a Pesto half costs the whole-pizza price', () => {
    const q = run([panSplit]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    const pan = q.lines[0]?.components.find((c) => c.modifierId === 'crust_pan');
    expect(pan?.portion).toBe('WHOLE');
  });
});
