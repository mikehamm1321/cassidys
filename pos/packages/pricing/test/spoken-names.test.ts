import { describe, expect, it } from 'vitest';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { buildAiMenu, lookupSpokenName } from '../src/index';

function menu(): MenuDocument {
  const m = MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));
  const pepperoni = m.modifiers.find((x) => x.id === 'pepperoni');
  const cheese = m.items.find((x) => x.id === 'pizza_cheese');
  if (!pepperoni || !cheese) throw new Error('fixture changed');
  pepperoni.aliases = ['pep', 'roni'];
  cheese.aliases = ['plain pizza'];
  return MenuDocumentSchema.parse(m);
}

describe('spoken-name lookup (M7-T02)', () => {
  it('finds an option by alias and an item by name, however it is said', () => {
    const m = menu();
    expect(lookupSpokenName(m, 'Roni!', 'option')).toEqual({
      match: { id: 'pepperoni', name: 'Pepperoni', via: 'alias' },
      ambiguous: false,
      suggestions: [],
    });
    expect(lookupSpokenName(m, '  CHEESE   pizza ', 'item').match).toMatchObject({
      id: 'pizza_cheese',
      via: 'name',
    });
    expect(lookupSpokenName(m, 'plain-pizza', 'item').match).toMatchObject({
      id: 'pizza_cheese',
      via: 'alias',
    });
  });

  it('keeps items and options apart, both ways', () => {
    const m = menu();
    expect(lookupSpokenName(m, 'pep', 'item').match).toBeNull();
    expect(lookupSpokenName(m, 'plain pizza', 'option').match).toBeNull();
  });

  it('resolves an option name shared by pizza and sandwich only within the item ordered', () => {
    const m = menu();
    // Jalapeño is a pizza topping and a sandwich extra: two options, one name.
    const anywhere = lookupSpokenName(m, 'jalapeno', 'option');
    expect(anywhere).toMatchObject({ match: null, ambiguous: true });
    expect(anywhere.suggestions).toHaveLength(2);
    expect(lookupSpokenName(m, 'jalapeno', 'option', { itemId: 'pizza_cheese' }).match?.id).toBe(
      'jalapeno',
    );
    expect(lookupSpokenName(m, 'jalapeno', 'option', { itemId: 'sandwich_ham' }).match?.id).toBe(
      'sw_jalapeno',
    );
  });

  it('accepts joined or split words and "and" for "&" when only one entry fits', () => {
    const m = menu();
    const pepperoni = m.modifiers.find((x) => x.id === 'pepperoni');
    if (!pepperoni) throw new Error('fixture changed');
    pepperoni.name = 'Pepper & Oni';
    expect(lookupSpokenName(m, 'pepper and oni', 'option').match?.id).toBe('pepperoni');
    expect(lookupSpokenName(m, 'pepperandoni', 'option').match?.id).toBe('pepperoni');
  });

  it('answers no match with close suggestions, never a guess', () => {
    const m = menu();
    const result = lookupSpokenName(m, 'peperoni', 'option');
    expect(result).toMatchObject({ match: null, ambiguous: false });
    expect(result.suggestions).toContain('Pepperoni');
    expect(lookupSpokenName(m, '', 'option')).toEqual({
      match: null,
      ambiguous: false,
      suggestions: [],
    });
  });

  it('skips inactive entries and items for other channels', () => {
    const m = menu();
    const cheese = m.items.find((x) => x.id === 'pizza_cheese');
    const pepperoni = m.modifiers.find((x) => x.id === 'pepperoni');
    if (!cheese || !pepperoni) throw new Error('fixture changed');
    cheese.channels = ['COUNTER'];
    pepperoni.active = false;
    expect(lookupSpokenName(m, 'plain pizza', 'item', { channel: 'AI_PHONE' }).match).toBeNull();
    expect(lookupSpokenName(m, 'plain pizza', 'item').match?.id).toBe('pizza_cheese');
    expect(lookupSpokenName(m, 'pep', 'option').match).toBeNull();
  });

  // G1 finding 9: the real menu, no aliases added.
  const real = () => MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));

  it.each([
    ['two liter', 'item', undefined, 'soda_2l'],
    ['Two Litre', 'item', undefined, 'soda_2l'],
    ['two liters', 'item', undefined, 'soda_2l'],
    ['ten wings', 'item', undefined, 'wings_10'],
    ['five buffalo wings', 'item', undefined, 'wings_5'],
    ['garlic twist', 'item', undefined, 'garlic_twists'],
    ['salads', 'item', undefined, 'salad'],
    ['olives', 'option', 'pizza_cheese', 'black_olives'],
    ['black olive', 'option', 'pizza_cheese', 'black_olives'],
    ['mushrooms', 'option', 'pizza_cheese', 'mushroom'],
    ['tomato', 'option', 'pizza_cheese', 'tomatoes'],
    ['artichokes', 'option', 'pizza_cheese', 'artichoke_hearts'],
    ['bell peppers', 'option', 'pizza_cheese', 'bell_pepper'],
  ] as const)('matches "%s" (%s) to the one entry it names', (text, kind, itemId, id) => {
    const scope = itemId === undefined ? {} : { itemId };
    expect(lookupSpokenName(real(), text, kind, scope)).toMatchObject({
      match: { id, via: 'name' },
      ambiguous: false,
    });
  });

  it.each([
    ['wings', 'item', undefined, ['Buffalo Wings, 5 pc', 'Buffalo Wings, 10 pc']],
    ['buffalo wing', 'item', undefined, ['Buffalo Wings, 5 pc', 'Buffalo Wings, 10 pc']],
    [
      'sodas',
      'item',
      undefined,
      ['16 oz Bottled Soda', '2 Liter Soda', 'All-You-Can-Drink Fountain Soda'],
    ],
    ['onions', 'option', 'pizza_cheese', ['White Onion', 'Red Onion']],
    [
      'cheeses',
      'option',
      'pizza_cheese',
      ['Extra cheese', 'Light cheese', 'No cheese', 'Cream Cheese'],
    ],
  ] as const)('reports "%s" (%s) as ambiguous, never a guess', (text, kind, itemId, names) => {
    const scope = itemId === undefined ? {} : { itemId };
    const result = lookupSpokenName(real(), text, kind, scope);
    expect(result).toMatchObject({ match: null, ambiguous: true });
    expect([...result.suggestions].sort()).toEqual([...names].sort());
  });

  it('still finds nothing for what no name holds', () => {
    for (const text of ['pepperoni pizza', 'two liter coke', 'twelve inch', 'eleven'])
      expect(lookupSpokenName(real(), text, 'item'), text).toMatchObject({
        match: null,
        ambiguous: false,
      });
  });

  it('matches everything it matched before to the same entry', () => {
    const m = real();
    for (const kind of ['item', 'option'] as const) {
      const entries = kind === 'item' ? m.items : m.modifiers;
      for (const e of entries) {
        // Names and joined names find what they found before; plurals and numbers only add.
        for (const text of [e.name, e.name.replace(/ /g, '')]) {
          const result = lookupSpokenName(m, text, kind);
          const twins = entries.filter(
            (x) =>
              x.name.toLowerCase().replace(/ /g, '') === e.name.toLowerCase().replace(/ /g, ''),
          );
          if (twins.length === 1) expect(result.match?.id, text).toBe(e.id);
          else expect(result.ambiguous, text).toBe(true);
        }
      }
    }
  });

  it('publishes aliases in the AI menu schema', () => {
    const schema = buildAiMenu(menu(), {
      menuVersionId: 'v1',
      version: 1,
      publishedAt: '2026-11-08T12:00:00.000Z',
    });
    const cheese = schema.items.find((i) => i.id === 'pizza_cheese');
    expect(cheese?.aliases).toEqual(['plain pizza']);
    const pep = cheese?.choices.flatMap((c) => c.options).find((o) => o.id === 'pepperoni');
    expect(pep?.aliases).toEqual(['pep', 'roni']);
  });
});
