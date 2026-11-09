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
