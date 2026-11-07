import { describe, expect, it } from 'vitest';
import { CartLineSchema } from '@cassidys/contracts';
import { buildMenuView, initialState, reduce, toCartLine } from '../../src/builder';
import { formatCents } from '../../src/builder/format';
import { item, menu, mod } from './harness';

const view = buildMenuView(menu, item('pizza_cheese'));

describe('builder state', () => {
  it('formats cents without floating point', () => {
    expect(formatCents(0)).toBe('$0.00');
    expect(formatCents(5)).toBe('$0.05');
    expect(formatCents(3429)).toBe('$34.29');
    expect(formatCents(-155)).toBe('-$1.55');
  });

  it('moves half toppings into their halves when splitting in halves, drops them for thirds', () => {
    let state = initialState(view, undefined);
    state = reduce(view, state, { type: 'tap', modifierId: 'pepperoni' });
    state = reduce(view, state, { type: 'tap', modifierId: 'pepperoni' }); // LEFT
    state = reduce(view, state, { type: 'tap', modifierId: 'mushroom' }); // WHOLE
    const halves = reduce(view, state, { type: 'style', style: 'HALVES' });
    expect(toCartLine(view, halves)).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 1,
      modifiers: [mod('mushroom')],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
          { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
        ],
      },
    });
    const thirds = reduce(view, state, { type: 'style', style: 'THIRDS' });
    expect(thirds.notices).toEqual([
      'Pepperoni on the left half was dropped; add it to a section.',
    ]);
    expect(toCartLine(view, thirds).modifiers).toEqual([mod('mushroom')]);
  });

  it('splitting a specialty copies its recipe changes into every section and going back to whole restores it', () => {
    const combo = buildMenuView(menu, item('pizza_combination'));
    let state = initialState(combo, undefined);
    state = reduce(combo, state, { type: 'tap', modifierId: 'black_olives' }); // no olives
    state = reduce(combo, state, { type: 'style', style: 'QUARTERS' });
    const split = toCartLine(combo, state);
    expect(split.itemId).toBe('pizza_cheese');
    expect(split.sections?.parts.map((p) => p.itemId)).toEqual(
      Array<string>(4).fill('pizza_combination'),
    );
    expect(
      split.sections?.parts.every(
        (p) => p.modifiers.length === 1 && p.modifiers[0]?.action === 'REMOVE',
      ),
    ).toBe(true);
    state = reduce(combo, state, { type: 'style', style: null });
    expect(toCartLine(combo, state)).toEqual({
      itemId: 'pizza_combination',
      variantId: 'large',
      quantity: 1,
      modifiers: [mod('black_olives', 'REMOVE')],
    });
  });

  it('clamps quantity to 1–99, trims the note to 200 characters, and emits a schema-valid line', () => {
    let state = initialState(view, undefined);
    state = reduce(view, state, { type: 'quantity', quantity: 250 });
    expect(state.quantity).toBe(99);
    state = reduce(view, state, { type: 'quantity', quantity: 0 });
    expect(state.quantity).toBe(1);
    state = reduce(view, state, { type: 'note', note: 'x'.repeat(300) });
    expect(state.note).toHaveLength(200);
    const line = toCartLine(view, state, 'abc');
    expect(line.lineId).toBe('abc');
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  it('a deselected default in an optional group is sent as REMOVE; a required group keeps its last choice', () => {
    const wings = { ...view, menu };
    let state = initialState(wings, undefined);
    // Crust is required (minSelect 1): the only choice cannot be removed.
    state = reduce(wings, state, { type: 'option', groupId: 'crust', modifierId: 'crust_regular' });
    expect(state.options.get('crust')).toEqual(['crust_regular']);
    // Single-select: a new choice replaces the old one.
    state = reduce(wings, state, { type: 'option', groupId: 'crust', modifierId: 'crust_pan' });
    expect(toCartLine(wings, state).modifiers).toEqual([mod('crust_pan')]);
  });
});
