import { describe, expect, it } from 'vitest';
import {
  MenuDocumentSchema,
  buildRecipeTable,
  kitchenAmounts,
  type CartLine,
  type PricedLine,
  type RecipePortionRow,
} from '@cassidys/contracts';
import { kitchenTicket, textPreview } from '@cassidys/printing';
import { cassidysMenu } from '@cassidys/testing';

/**
 * Wave 20, owner note 10 (2026-11-25): "when the ticket printed out, there was no weight for
 * the bacon." The order: bacon added to the Hawaiian half of a large half-and-half. Decision
 * D-10: an added topping with no weight for its size is marked (`unweighed`) so the ticket
 * prints "?", never a blank; no weight is made up. Large rows by hand from
 * docs/discovery/recipe-database-2026-11-11.csv (lines 14-27), with the keys the loader
 * stores (recipe-names.ts: Pork Roll is ham, Olives black_olives).
 */
const menu = MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));
const large = (recipeKey: string, list: [string, number][]): RecipePortionRow[] =>
  list.map(([ingredientKey, milliOunces], position) => ({
    recipeKey,
    ingredientKey,
    sizeKey: 'large',
    position,
    milliOunces,
  }));
const table = buildRecipeTable([
  ...large('pizza_hawaiian', [
    ['Dough', 21000],
    ['Pizza Sauce', 7000],
    ['Cheese', 12000],
    ['ham', 4000],
    ['pineapple', 5000],
  ]),
  ...large('byo', [
    ['pepperoni', 4500],
    ['Dough', 21000],
    ['Pizza Sauce', 7000],
    ['Cheese', 12000],
    ['pineapple', 5000],
    ['jalapeno', 5000],
    ['sausage', 4000],
    ['mushroom', 5000],
    ['black_olives', 5000],
  ]),
]);
type Mod = CartLine['modifiers'][number];
type KitchenMod = PricedLine['kitchen']['modifiers'][number];
const mod = (
  modifierId: string,
  action: Mod['action'],
  portion: Mod['portion'] = 'WHOLE',
): Mod => ({
  modifierId,
  action,
  portion,
  quantity: 1,
});
const km = (
  label: string,
  action: KitchenMod['action'],
  portion: KitchenMod['portion'] = 'WHOLE',
) => ({
  label,
  action,
  portion,
});

describe('an added topping with no weight in the recipe file is marked, not made up', () => {
  it('the owner’s pizza: bacon on the Hawaiian half of a large prints "?" under that half', () => {
    const line = {
      itemId: 'pizza_cheese',
      modifiers: [],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni', 'ADD', 'LEFT')] },
          { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [mod('bacon', 'ADD', 'RIGHT')] },
        ],
      },
    } as unknown as CartLine;
    const kitchenModifiers = [km('Pepperoni', 'ADD', 'LEFT'), km('Bacon', 'ADD', 'RIGHT')];
    const amounts = kitchenAmounts({ menu, table, line, sizeKey: 'large', kitchenModifiers });
    // Pepperoni: 4.5 oz build-your-own, half of it on a half. Bacon: none in the file.
    expect(amounts?.modifiers).toEqual([2250, null]);
    expect(amounts?.unweighed).toEqual([1]);
    const ticket = textPreview(
      kitchenTicket(
        {
          displayNumber: 12,
          fulfillment: { type: 'PICKUP' },
          lines: [
            {
              lineId: 'pz',
              quantity: 1,
              kitchen: {
                name: 'Large 1/2 Cheese Pizza / 1/2 Hawaiian',
                modifiers: kitchenModifiers,
              },
              ...(amounts === undefined ? {} : { amounts }),
            },
          ],
          complimentary: [],
        },
        { columns: 42, station: 'Make line', sentAt: '2026-11-25T03:00:00Z', timeZone: 'UTC' },
      ),
    ).split('\n');
    const hawaiian = ticket.slice(ticket.indexOf(' 2nd Half:'));
    expect(hawaiian).toEqual([
      ' 2nd Half:',
      '  HAWAIIAN',
      '    6.00 CHEESE',
      '    2.00 HAM',
      '    2.50 PINEAPPLE',
      '       ? BACON',
    ]);
    expect(ticket).toContain('    2.25 PEPPERONI');
  });

  it('a whole build-your-own: a topping with a weight prints it; one without is marked', () => {
    const amounts = kitchenAmounts({
      menu,
      table,
      line: { itemId: 'pizza_cheese', modifiers: [mod('pepperoni', 'ADD'), mod('bacon', 'ADD')] },
      sizeKey: 'large',
      kitchenModifiers: [km('Pepperoni', 'ADD'), km('Bacon', 'ADD')],
    });
    expect(amounts?.modifiers).toEqual([4500, null]);
    expect(amounts?.unweighed).toEqual([1]);
  });

  it('never marks a removal or a choice that is not a topping (extra cheese, a sauce)', () => {
    const amounts = kitchenAmounts({
      menu,
      table,
      line: {
        itemId: 'pizza_hawaiian',
        modifiers: [mod('ham', 'REMOVE'), mod('extra_cheese', 'ADD'), mod('pesto_sauce', 'ADD')],
      },
      sizeKey: 'large',
      kitchenModifiers: [km('NO HAM', 'REMOVE'), km('Extra cheese', 'ADD'), km('Pesto', 'ADD')],
    });
    expect(amounts?.modifiers).toEqual([null, null, null]);
    expect(amounts?.unweighed).toBeUndefined();
  });

  it('every topping with a weight is not marked', () => {
    const amounts = kitchenAmounts({
      menu,
      table,
      line: { itemId: 'pizza_hawaiian', modifiers: [mod('mushroom', 'ADD'), mod('ham', 'EXTRA')] },
      sizeKey: 'large',
      kitchenModifiers: [km('Mushroom', 'ADD'), km('XTRA Ham', 'EXTRA')],
    });
    // Mushroom 5 oz build-your-own; extra ham 1.5 x the Hawaiian's 4 oz.
    expect(amounts?.modifiers).toEqual([5000, 6000]);
    expect(amounts?.unweighed).toBeUndefined();
  });
});
