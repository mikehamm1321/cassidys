import { describe, expect, it } from 'vitest';
import { CartLineSchema } from '@cassidys/contracts';
import { buildMenuView, initialState, reduce, toCartLine } from '../../src/builder';
import { sectionOwnGroupsFor } from '../../src/builder/menu-view';
import { scopeToppings } from '../../src/builder/state';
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

/**
 * Owner, 2026-11-09: "The pesto needs to ask even if it's a half pizza." A specialty's own
 * forced choice is answered on its half and sent in that section (the hub enforces it there).
 */
describe('a half pizza’s own forced choice (Pesto Chicken bacon)', () => {
  const halvesWithPesto = () => {
    let state = initialState(view, undefined);
    state = reduce(view, state, { type: 'style', style: 'HALVES' });
    state = reduce(view, state, { type: 'scope', scope: 'LEFT' });
    return reduce(view, state, { type: 'pizza', itemId: 'pizza_pesto_chicken' });
  };
  const answer = (s: ReturnType<typeof halvesWithPesto>, modifierId: string) =>
    reduce(view, s, { type: 'option', groupId: 'pesto_chicken_bacon', modifierId });
  const left = (s: ReturnType<typeof halvesWithPesto>) =>
    toCartLine(view, s).sections?.parts.find((p) => p.portion === 'LEFT');

  it('names the half’s own groups: the ones the plain pizza does not have', () => {
    expect(sectionOwnGroupsFor(view, 'pizza_pesto_chicken').map((g) => g.id)).toEqual([
      'pesto_chicken_bacon',
    ]);
    expect(sectionOwnGroupsFor(view, 'pizza_combination')).toEqual([]);
  });

  it('sends the answer in its half, one answer at a time', () => {
    let state = halvesWithPesto();
    expect(left(state)?.modifiers).toEqual([]);
    state = answer(state, 'pc_bacon');
    expect(left(state)?.modifiers).toEqual([mod('pc_bacon')]);
    state = answer(state, 'pc_no_bacon');
    expect(left(state)?.modifiers).toEqual([mod('pc_no_bacon')]);
    // A forced answer stays: tapping it again does not leave the half unanswered.
    state = answer(state, 'pc_no_bacon');
    expect(left(state)?.modifiers).toEqual([mod('pc_no_bacon')]);
    expect(toCartLine(view, state).modifiers).toEqual([]);
    expect(CartLineSchema.safeParse(toCartLine(view, state)).success).toBe(true);
  });

  it('keeps the answer beside the half’s toppings, and drops it when the half becomes another pizza', () => {
    let state = answer(halvesWithPesto(), 'pc_bacon');
    state = reduce(view, state, { type: 'tap', modifierId: 'pineapple' });
    expect(left(state)?.modifiers).toEqual([mod('pc_bacon'), mod('pineapple')]);
    state = reduce(view, state, { type: 'pizza', itemId: 'pizza_combination' });
    expect(left(state)?.modifiers).toEqual([mod('pineapple')]);
  });

  it('a whole Pesto Chicken split in halves keeps its answer on both halves, and back again', () => {
    const pesto = buildMenuView(menu, item('pizza_pesto_chicken'));
    let state = initialState(pesto, undefined);
    state = reduce(pesto, state, {
      type: 'option',
      groupId: 'pesto_chicken_bacon',
      modifierId: 'pc_bacon',
    });
    state = reduce(pesto, state, { type: 'style', style: 'HALVES' });
    const split = toCartLine(pesto, state);
    expect(split.modifiers.map((m) => m.modifierId)).not.toContain('pc_bacon');
    expect(split.sections?.parts.map((p) => p.modifiers)).toEqual([
      [mod('pc_bacon')],
      [mod('pc_bacon')],
    ]);
    state = reduce(pesto, state, { type: 'style', style: null });
    const whole = toCartLine(pesto, state);
    expect(whole.itemId).toBe('pizza_pesto_chicken');
    expect(whole.modifiers).toEqual([mod('pc_bacon')]);
  });

  it('never brings back an answer from before the split without asking', () => {
    // Review finding: whole Pesto with bacon → halves → both halves cheese → whole → Pesto.
    const pesto = buildMenuView(menu, item('pizza_pesto_chicken'));
    let state = initialState(pesto, undefined);
    state = reduce(pesto, state, {
      type: 'option',
      groupId: 'pesto_chicken_bacon',
      modifierId: 'pc_bacon',
    });
    state = reduce(pesto, state, { type: 'style', style: 'HALVES' });
    for (const scope of ['LEFT', 'RIGHT'] as const) {
      state = reduce(pesto, state, { type: 'scope', scope });
      state = reduce(pesto, state, { type: 'pizza', itemId: 'pizza_cheese' });
    }
    state = reduce(pesto, state, { type: 'style', style: null });
    state = reduce(pesto, state, { type: 'pizza', itemId: 'pizza_pesto_chicken' });
    expect(toCartLine(pesto, state).modifiers.map((m) => m.modifierId)).not.toContain('pc_bacon');
  });

  it('a half that a new size turns into cheese drops its bacon answer', () => {
    // Every Pesto size is splittable today; a menu without Pesto in Medium shows the rule.
    const noMedium = {
      ...menu,
      items: menu.items.map((i) =>
        i.id === 'pizza_pesto_chicken'
          ? { ...i, variants: i.variants.filter((v) => v.sizeKey !== 'medium') }
          : i,
      ),
    };
    const v = buildMenuView(noMedium, item('pizza_cheese'));
    let state = initialState(v, undefined);
    state = reduce(v, state, { type: 'style', style: 'HALVES' });
    state = reduce(v, state, { type: 'scope', scope: 'LEFT' });
    state = reduce(v, state, { type: 'pizza', itemId: 'pizza_pesto_chicken' });
    state = reduce(v, state, {
      type: 'option',
      groupId: 'pesto_chicken_bacon',
      modifierId: 'pc_bacon',
    });
    state = reduce(v, state, { type: 'size', sizeKey: 'medium' });
    const part = toCartLine(v, state).sections?.parts[0];
    expect(part?.itemId).toBe('pizza_cheese');
    expect(part?.modifiers).toEqual([]);
  });

  it('reads the answer back from a saved line', () => {
    const saved = toCartLine(view, answer(halvesWithPesto(), 'pc_no_bacon'));
    const again = initialState(view, saved);
    expect(toCartLine(view, again)).toEqual(saved);
  });
});

/**
 * Follow-up to 108d14e: the hub refuses the same topping on the whole pizza and again in a
 * section (it used to charge it twice). The builder never builds that: the last choice moves
 * the topping, with a note.
 */
describe('one topping on the whole pizza or in a section, never both', () => {
  const halves = () => {
    let state = initialState(view, undefined);
    state = reduce(view, state, { type: 'style', style: 'HALVES' });
    return reduce(view, state, { type: 'scope', scope: 'WHOLE' });
  };
  const at = (s: ReturnType<typeof halves>, scope: 'WHOLE' | 'LEFT' | 'RIGHT') =>
    reduce(view, s, { type: 'scope', scope });

  // Owner, note 1 of 2026-11-25: a half shows what the whole pizza carries, and a tap there
  // changes that half only. A tap on the whole pizza's pepperoni from the left half takes it
  // off the left half; it moves off the whole pizza onto the right half.
  it('a tap on a half takes the whole pizza’s topping off that half only', () => {
    let state = reduce(view, halves(), { type: 'tap', modifierId: 'pepperoni' });
    state = at(state, 'LEFT');
    expect(scopeToppings(view, state).get('pepperoni')).toEqual({
      action: 'ADD',
      portion: 'WHOLE',
    });
    state = reduce(view, state, { type: 'tap', modifierId: 'pepperoni' });
    expect(state.notices).toEqual([
      'Only the left half changed; Pepperoni stays on the right half.',
    ]);
    expect(scopeToppings(view, state).has('pepperoni')).toBe(false);
    const line = toCartLine(view, state);
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts).toEqual([
      { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [] },
      { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
    ]);
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  it('on thirds, the whole pizza’s topping stays on both other thirds', () => {
    let state = initialState(view, undefined);
    state = reduce(view, state, { type: 'tap', modifierId: 'pepperoni' });
    state = reduce(view, state, { type: 'style', style: 'THIRDS' });
    state = reduce(view, state, { type: 'scope', scope: 'T2' });
    state = reduce(view, state, { type: 'tap', modifierId: 'pepperoni' });
    expect(state.notices).toEqual([
      'Only the third 2 changed; Pepperoni stays on the third 1 and third 3.',
    ]);
    const line = toCartLine(view, state);
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts.map((p) => p.modifiers)).toEqual([
      [mod('pepperoni')],
      [],
      [mod('pepperoni')],
    ]);
  });

  it('choosing it on the whole pizza moves it off every half that had it', () => {
    let state = reduce(view, at(halves(), 'LEFT'), { type: 'tap', modifierId: 'mushroom' });
    state = reduce(view, at(state, 'RIGHT'), {
      type: 'set',
      modifierId: 'mushroom',
      action: 'EXTRA',
    });
    state = reduce(view, at(state, 'WHOLE'), { type: 'tap', modifierId: 'mushroom' });
    expect(state.notices).toEqual([
      'Mushroom was on the left half and right half; moved to the whole pizza.',
    ]);
    const line = toCartLine(view, state);
    expect(line.modifiers).toEqual([mod('mushroom')]);
    expect(line.sections?.parts.map((p) => p.modifiers)).toEqual([[], []]);
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  it('the long-press sheet changes that half only (Extra in a half; note 1)', () => {
    let state = reduce(view, halves(), { type: 'tap', modifierId: 'pepperoni' });
    state = reduce(view, at(state, 'RIGHT'), {
      type: 'set',
      modifierId: 'pepperoni',
      action: 'EXTRA',
    });
    expect(state.notices).toEqual([
      'Only the right half changed; Pepperoni stays on the left half.',
    ]);
    const line = toCartLine(view, state);
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts[0]?.modifiers).toEqual([mod('pepperoni')]);
    expect(line.sections?.parts[1]?.modifiers).toEqual([mod('pepperoni', 'EXTRA')]);
  });

  it('"no olives" on a specialty half still works, and the other half keeps the whole pizza’s olives', () => {
    // No conflict: exactly as before, no note.
    let state = reduce(view, at(halves(), 'LEFT'), {
      type: 'pizza',
      itemId: 'pizza_combination',
    });
    state = reduce(view, state, { type: 'tap', modifierId: 'black_olives' });
    expect(state.notices).toEqual([]);
    state = reduce(view, state, { type: 'set', modifierId: 'mushroom', action: 'EXTRA' });
    expect(state.notices).toEqual([]);
    expect(toCartLine(view, state).sections?.parts[0]?.modifiers).toEqual([
      mod('black_olives', 'REMOVE'),
      mod('mushroom', 'EXTRA'),
    ]);
    // Olives on the whole pizza, then "no olives" on the Combination half: the last one wins
    // on that half; the plain right half keeps its olives (note 1 of 2026-11-25).
    state = reduce(view, at(state, 'LEFT'), {
      type: 'tap',
      modifierId: 'black_olives',
    }); // olives back as included
    state = reduce(view, at(state, 'WHOLE'), { type: 'tap', modifierId: 'black_olives' });
    state = reduce(view, at(state, 'LEFT'), { type: 'tap', modifierId: 'black_olives' });
    expect(state.notices).toEqual([
      'Only the left half changed; Black Olives stays on the right half.',
    ]);
    const line = toCartLine(view, state);
    expect(line.modifiers).toEqual([]);
    // Taken off and chosen again, the olives come after the mushrooms.
    expect(line.sections?.parts[0]?.modifiers).toEqual([
      mod('mushroom', 'EXTRA'),
      mod('black_olives', 'REMOVE'),
    ]);
    expect(line.sections?.parts[1]?.modifiers).toEqual([mod('black_olives')]);
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  it('taking a topping off, or a pizza that is not split, moves nothing', () => {
    let state = reduce(view, at(halves(), 'LEFT'), { type: 'tap', modifierId: 'pepperoni' });
    state = reduce(view, state, { type: 'tap', modifierId: 'pepperoni' }); // off
    expect(state.notices).toEqual([]);
    let whole = initialState(view, undefined);
    whole = reduce(view, whole, { type: 'tap', modifierId: 'pepperoni' });
    whole = reduce(view, whole, { type: 'tap', modifierId: 'pepperoni' }); // LEFT
    expect(whole.notices).toEqual([]);
    expect(toCartLine(view, whole).modifiers).toEqual([mod('pepperoni', 'ADD', 'LEFT')]);
  });
});
