import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  CartSchema,
  groupApplies,
  MenuDocumentSchema,
  PricingContextSchema,
  type MenuDocument,
  type MenuDocumentInput,
} from '@cassidys/contracts';
import { price } from '../src/index';

/**
 * Conditional modifier groups (wave 17; owner, 2026-11-13: "The salad option for the
 * sandwich should have a forced modifier choice for dressing"). A group with
 * `requiresModifierIds` is asked only when the line has one of those choices: not required
 * otherwise and a pick from it is refused (GROUP_NOT_APPLICABLE); when it is asked,
 * minSelect / maxSelect apply as usual. Prices here are fake (a test menu, not Cassidy's).
 */
const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-13T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

type GroupInput = MenuDocumentInput['modifierGroups'][number];

function menu(patch: { side?: Partial<GroupInput>; dressing?: Partial<GroupInput> } = {}) {
  const input: MenuDocumentInput = {
    schemaVersion: 1,
    locationId: 'loc_test',
    currency: 'USD',
    status: 'placeholder',
    taxCategories: [{ id: 'food', name: 'Food', rateBps: 0 }],
    categories: [{ id: 'sandwiches', name: 'Sandwiches', sortOrder: 1 }],
    items: [
      {
        id: 'sub',
        categoryId: 'sandwiches',
        name: 'Sub',
        kind: 'STANDARD',
        taxCategoryId: 'food',
        variants: [{ id: 'regular', sizeKey: 'regular', name: 'Regular', priceCents: 1000 }],
        modifierGroupIds: ['side', 'dressing', 'extras'],
      },
    ],
    modifierGroups: [
      {
        id: 'side',
        name: 'Side',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['chips', 'salad', 'soup'],
        sortOrder: 1,
        ...patch.side,
      },
      {
        id: 'dressing',
        name: 'Dressing',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['ranch', 'italian', 'no_dressing'],
        requiresModifierIds: ['salad'],
        sortOrder: 2,
        ...patch.dressing,
      },
      {
        id: 'extras',
        name: 'Extras',
        minSelect: 0,
        maxSelect: null,
        modifierIds: ['onion', 'pickles'],
        sortOrder: 3,
      },
    ],
    modifiers: [
      { id: 'chips', name: 'Chips' },
      { id: 'salad', name: 'Side salad' },
      { id: 'soup', name: 'Soup' },
      { id: 'ranch', name: 'Ranch', defaultPriceCents: 50 },
      { id: 'italian', name: 'Italian' },
      { id: 'no_dressing', name: 'No dressing' },
      { id: 'onion', name: 'Onion' },
      { id: 'pickles', name: 'Pickles', defaultPriceCents: 25 },
    ],
  };
  return MenuDocumentSchema.parse(input);
}

function quote(doc: MenuDocument, ...modifierIds: string[]) {
  return price(
    CartSchema.parse({
      lines: [
        {
          lineId: 'l1',
          itemId: 'sub',
          variantId: 'regular',
          modifiers: modifierIds.map((modifierId) => ({ modifierId })),
        },
      ],
    }),
    doc,
    ctx,
  );
}
const codes = (q: ReturnType<typeof quote>) => (q.ok ? [] : q.errors.map((e) => e.code));

describe('a conditional group whose condition is not met', () => {
  it('is not required: chips and no dressing prices (1000)', () => {
    const q = quote(menu(), 'chips');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1000);
  });

  it('refuses a pick from it with GROUP_NOT_APPLICABLE at that pick, naming the group', () => {
    const q = quote(menu(), 'chips', 'ranch');
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors).toHaveLength(1);
    expect(q.errors[0]).toMatchObject({
      code: 'GROUP_NOT_APPLICABLE',
      path: 'lines.0.modifiers.1.modifierId',
      lineId: 'l1',
      groupId: 'dressing',
      suggestions: ['salad'],
    });
    expect(q.errors[0]?.message).toMatch(/Ranch goes with Side salad only/);
  });

  it('refuses every pick from it, one error each', () => {
    expect(codes(quote(menu(), 'soup', 'ranch', 'italian'))).toEqual([
      'GROUP_NOT_APPLICABLE',
      'GROUP_NOT_APPLICABLE',
    ]);
  });

  it('brings no defaults: a default dressing is neither priced nor printed', () => {
    const q = quote(menu({ dressing: { defaultModifierIds: ['ranch'] } }), 'chips');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1000);
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toEqual(['Chips']);
  });

  it('still lets the side be missing only as the side group says (the side is required)', () => {
    expect(codes(quote(menu()))).toEqual(['REQUIRED_GROUP_MISSING']);
  });
});

describe('a conditional group whose condition is met', () => {
  it('is required: a salad with no dressing is REQUIRED_GROUP_MISSING on the dressing group', () => {
    const q = quote(menu(), 'salad');
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors.map((e) => [e.code, e.groupId, e.path])).toEqual([
      ['REQUIRED_GROUP_MISSING', 'dressing', 'lines.0'],
    ]);
  });

  it('takes one dressing and prices it (1000 + 50)', () => {
    const q = quote(menu(), 'salad', 'ranch');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1050);
  });

  it('takes "No dressing" as an answer (1000)', () => {
    const q = quote(menu(), 'salad', 'no_dressing');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1000);
  });

  it('keeps maxSelect: two dressings are MAX_SELECTIONS_EXCEEDED', () => {
    expect(codes(quote(menu(), 'salad', 'ranch', 'italian'))).toEqual(['MAX_SELECTIONS_EXCEEDED']);
  });

  it('counts a default side that is still in force as chosen', () => {
    const doc = menu({ side: { defaultModifierIds: ['salad'] } });
    expect(codes(quote(doc))).toEqual(['REQUIRED_GROUP_MISSING']);
    const q = quote(doc, 'italian');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1000);
    // The default replaced by chips: the dressing is no longer asked.
    expect(codes(quote(doc, 'chips', 'italian'))).toEqual(['GROUP_NOT_APPLICABLE']);
  });

  it('applies its default when asked and nothing is picked', () => {
    const q = quote(menu({ dressing: { defaultModifierIds: ['ranch'] } }), 'salad');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1050);
  });

  it('several triggers: any one of them asks the group', () => {
    const doc = menu({ dressing: { requiresModifierIds: ['salad', 'soup'] } });
    expect(codes(quote(doc, 'soup'))).toEqual(['REQUIRED_GROUP_MISSING']);
    expect(codes(quote(doc, 'soup', 'italian'))).toEqual([]);
    expect(codes(quote(doc, 'chips', 'italian'))).toEqual(['GROUP_NOT_APPLICABLE']);
  });
});

describe('any action at a group that is not asked', () => {
  it('a REMOVE of its default is refused like an add, not dropped', () => {
    const doc = menu({ dressing: { defaultModifierIds: ['ranch'] } });
    const q = price(
      CartSchema.parse({
        lines: [
          {
            lineId: 'l1',
            itemId: 'sub',
            variantId: 'regular',
            modifiers: [{ modifierId: 'chips' }, { modifierId: 'ranch', action: 'REMOVE' }],
          },
        ],
      }),
      doc,
      ctx,
    );
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors.map((e) => [e.code, e.path])).toEqual([
      ['GROUP_NOT_APPLICABLE', 'lines.0.modifiers.1.modifierId'],
    ]);
  });
});

/**
 * A conditional pizza group (fake): "Thin-edge toppings" go only on the regular crust. On a
 * split pizza each section decides with the line's own picks: the line chose Pan, so the
 * regular crust (the crust group's default) is not on this pizza, in any section.
 */
describe('a conditional pizza group on a split pizza', () => {
  const pizzaMenu = () =>
    MenuDocumentSchema.parse({
      schemaVersion: 1,
      locationId: 'loc_test',
      currency: 'USD',
      status: 'placeholder',
      taxCategories: [{ id: 'food', name: 'Food', rateBps: 0 }],
      categories: [{ id: 'pizza', name: 'Pizza', sortOrder: 1 }],
      items: ['pizza_cheese', 'pizza_other'].map((id) => ({
        id,
        categoryId: 'pizza',
        name: id === 'pizza_cheese' ? 'Cheese' : 'Other',
        kind: 'PIZZA',
        taxCategoryId: 'food',
        variants: [{ id: 'large', sizeKey: 'large', name: 'Large', priceCents: 2000 }],
        modifierGroupIds: ['crust', 'edge'],
      })),
      modifierGroups: [
        {
          id: 'crust',
          name: 'Crust',
          minSelect: 1,
          maxSelect: 1,
          defaultModifierIds: ['crust_regular'],
          modifierIds: ['crust_regular', 'crust_pan'],
        },
        {
          id: 'edge',
          name: 'Thin-edge toppings',
          minSelect: 0,
          maxSelect: null,
          modifierIds: ['basil'],
          portionable: true,
          requiresModifierIds: ['crust_regular'],
        },
      ],
      modifiers: [
        { id: 'crust_regular', name: 'Regular crust' },
        { id: 'crust_pan', name: 'Pan crust', defaultPriceCents: 300 },
        {
          id: 'basil',
          name: 'Basil',
          defaultPriceCents: 100,
          allowsPortions: true,
          countsAsTopping: true,
        },
      ],
    } satisfies MenuDocumentInput);

  const split = (lineMods: object[]) =>
    price(
      CartSchema.parse({
        lines: [
          {
            lineId: 'p',
            itemId: 'pizza_cheese',
            variantId: 'large',
            modifiers: lineMods,
            sections: {
              style: 'HALVES',
              parts: [
                { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'basil' }] },
                { portion: 'RIGHT', itemId: 'pizza_other' },
              ],
            },
          },
        ],
      }),
      pizzaMenu(),
      ctx,
    );

  it('regular crust by default: basil on a half is taken', () => {
    expect(codes(split([]))).toEqual([]);
  });

  it('the line picked Pan: the default regular crust does not count, basil is refused', () => {
    const q = split([{ modifierId: 'crust_pan' }]);
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors.map((e) => [e.code, e.path])).toEqual([
      ['GROUP_NOT_APPLICABLE', 'lines.0.sections.parts.0.modifiers.0.modifierId'],
    ]);
  });

  it('the line removed nothing and picked the regular crust itself: basil is taken', () => {
    expect(codes(split([{ modifierId: 'crust_regular' }]))).toEqual([]);
  });
});

describe('a menu without the field', () => {
  it('behaves as before: the same dressing group, unconditioned, is always asked', () => {
    const doc = menu();
    const plain = structuredClone(doc);
    const group = plain.modifierGroups.find((g) => g.id === 'dressing');
    if (group !== undefined) delete group.requiresModifierIds;
    expect(codes(quote(plain, 'chips'))).toEqual(['REQUIRED_GROUP_MISSING']);
    const q = quote(plain, 'chips', 'ranch');
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(1050);
  });
});

describe('property: the engine follows groupApplies, and otherwise the old rules', () => {
  const doc = menu();
  const sides = ['chips', 'salad', 'soup'];
  const dressings = ['ranch', 'italian', 'no_dressing'];
  const extras = ['onion', 'pickles'];
  const unit: Record<string, number> = { ranch: 50, pickles: 25 };

  it('for any picks, the outcome is the one the rule predicts', () => {
    fc.assert(
      fc.property(
        fc.subarray(sides),
        fc.subarray(dressings),
        fc.subarray(extras),
        fc.boolean(),
        (side, dressing, extra, plain) => {
          const m = structuredClone(doc);
          const group = m.modifierGroups.find((g) => g.id === 'dressing');
          if (plain && group !== undefined) delete group.requiresModifierIds;
          const picks = [...side, ...dressing, ...extra];
          const q = quote(m, ...picks);
          const asked = group === undefined ? true : groupApplies(group, picks);
          const want: string[] = [];
          if (side.length === 0) want.push('REQUIRED_GROUP_MISSING');
          if (side.length > 1) want.push('MAX_SELECTIONS_EXCEEDED');
          if (!asked) want.push(...dressing.map(() => 'GROUP_NOT_APPLICABLE'));
          if (asked && dressing.length === 0) want.push('REQUIRED_GROUP_MISSING');
          if (asked && dressing.length > 1) want.push('MAX_SELECTIONS_EXCEEDED');
          expect([...codes(q)].sort()).toEqual(want.sort());
          if (q.ok) {
            const expected = 1000 + picks.reduce((sum, id) => sum + (unit[id] ?? 0), 0);
            expect(q.subtotalCents).toBe(expected);
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});
