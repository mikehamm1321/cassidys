import { describe, expect, it } from 'vitest';
import { CartLineSchema, type CartLine, type MenuDocument } from '@cassidys/contracts';
import {
  buildMenuView,
  initialState,
  reduce,
  toCartLine,
  type BuilderState,
} from '../../src/builder';
import { item, menu, mod } from './harness';

/**
 * Owner, 2026-11-23: "When selecting half and half on the pizza it didn't let me de select the
 * combo on one half, it defaulted to half combo half combo and only let me select other
 * specialties."
 *
 * A tap on the specialty tile that is already chosen (`tapPizza`) takes the specialty off: the
 * section is the plain pizza again, exactly as the Cheese Pizza tile leaves it. Expected lines
 * are written out by hand from that rule, never read back from the builder.
 */
const view = buildMenuView(menu, item('pizza_cheese'));
const BASE = 'pizza_cheese';
const COMBO = 'pizza_combination';
const PESTO = 'pizza_pesto_chicken';
/** Seven of the Combination's eight toppings: what the owner took off by hand (onion was left). */
const SEVEN = [
  'salami',
  'pepperoni',
  'mushroom',
  'bell_pepper',
  'black_olives',
  'linguica',
  'sausage',
] as const;

type Scope = 'WHOLE' | 'LEFT' | 'RIGHT' | 'T1' | 'T2' | 'T3';
const at = (s: BuilderState, scope: Scope) => reduce(view, s, { type: 'scope', scope });
const tapPizza = (s: BuilderState, itemId: string) => reduce(view, s, { type: 'tapPizza', itemId });
const choose = (s: BuilderState, itemId: string) => reduce(view, s, { type: 'pizza', itemId });
const tap = (s: BuilderState, modifierId: string) => reduce(view, s, { type: 'tap', modifierId });
const parts = (s: BuilderState) => toCartLine(view, s).sections?.parts;

/** As the owner: Extra Large, Combination on the whole pizza, Split in halves, the right half. */
function ownersHalves(): BuilderState {
  let state = initialState(view, undefined);
  state = reduce(view, state, { type: 'size', sizeKey: 'xlarge' });
  state = tapPizza(state, COMBO);
  state = reduce(view, state, { type: 'style', style: 'HALVES' });
  return at(state, 'RIGHT');
}

describe('taking a specialty off a half (tapping the tile that is already chosen)', () => {
  it('splitting a whole Combination still starts both halves as Combination', () => {
    expect(toCartLine(view, ownersHalves())).toEqual({
      itemId: BASE,
      variantId: 'xlarge',
      quantity: 1,
      modifiers: [],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: COMBO, modifiers: [] },
          { portion: 'RIGHT', itemId: COMBO, modifiers: [] },
        ],
      },
    });
  });

  it('the half becomes the plain pizza; the other half is still Combination', () => {
    const line = toCartLine(view, tapPizza(ownersHalves(), COMBO));
    expect(line).toEqual({
      itemId: BASE,
      variantId: 'xlarge',
      quantity: 1,
      modifiers: [],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: COMBO, modifiers: [] },
          { portion: 'RIGHT', itemId: BASE, modifiers: [] },
        ],
      },
    });
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  const prepared: { name: string; build: () => BuilderState; own: string }[] = [
    { name: 'an untouched Combination half', build: ownersHalves, own: COMBO },
    {
      name: 'a Combination half with seven toppings taken off by hand',
      build: () => SEVEN.reduce(tap, ownersHalves()),
      own: COMBO,
    },
    {
      name: 'a Combination half with extra mushroom, light pepperoni and no olives',
      build: () => {
        let state = reduce(view, ownersHalves(), {
          type: 'set',
          modifierId: 'mushroom',
          action: 'EXTRA',
        });
        state = reduce(view, state, { type: 'set', modifierId: 'pepperoni', action: 'LIGHT' });
        return tap(state, 'black_olives');
      },
      own: COMBO,
    },
    {
      name: 'a Combination half with pineapple and extra ham added to it',
      build: () =>
        reduce(view, tap(ownersHalves(), 'pineapple'), {
          type: 'set',
          modifierId: 'ham',
          action: 'EXTRA',
        }),
      own: COMBO,
    },
    {
      name: 'the left half, with ham on the whole pizza',
      build: () => at(tap(at(ownersHalves(), 'WHOLE'), 'ham'), 'LEFT'),
      own: COMBO,
    },
    {
      name: 'a Pesto Chicken half with its bacon answered and pineapple added',
      build: () => {
        let state = choose(ownersHalves(), PESTO);
        state = reduce(view, state, {
          type: 'option',
          groupId: 'pesto_chicken_bacon',
          modifierId: 'pc_bacon',
        });
        return tap(state, 'pineapple');
      },
      own: PESTO,
    },
  ];

  it.each(prepared)(
    'is the same as choosing Cheese Pizza for that half: $name',
    ({ build, own }) => {
      const state = build();
      const off = tapPizza(state, own);
      // The whole state, not only the line: one code path.
      expect(off).toEqual(choose(state, BASE));
      expect(off.parts.get(off.scope)?.itemId).toBe(BASE);
      expect(CartLineSchema.safeParse(toCartLine(view, off)).success).toBe(true);
    },
  );

  it('leaves none of the specialty’s toppings and no "NO" marks; the other half keeps its own', () => {
    let state = tap(at(ownersHalves(), 'LEFT'), 'black_olives'); // left half: no olives
    state = SEVEN.reduce(tap, at(state, 'RIGHT'));
    expect(parts(state)?.[1]?.modifiers).toEqual(SEVEN.map((id) => mod(id, 'REMOVE')));
    state = tapPizza(state, COMBO);
    expect(parts(state)).toEqual([
      { portion: 'LEFT', itemId: COMBO, modifiers: [mod('black_olives', 'REMOVE')] },
      { portion: 'RIGHT', itemId: BASE, modifiers: [] },
    ]);
    // A plain half: a tap adds the topping (on the Combination it would have said "no").
    state = tap(state, 'pepperoni');
    expect(parts(state)?.[1]).toEqual({
      portion: 'RIGHT',
      itemId: BASE,
      modifiers: [mod('pepperoni')],
    });
    expect(state.notices).toEqual([]);
  });

  it('follows the rule for a half whose pizza changes: a regular added topping stays, the rest goes', () => {
    // state.ts choosePizza: "ADD toppings outside the new recipe survive, nothing else".
    let state = tap(ownersHalves(), 'pineapple');
    state = tap(state, 'black_olives'); // no olives
    expect(parts(tapPizza(state, COMBO))?.[1]).toEqual({
      portion: 'RIGHT',
      itemId: BASE,
      modifiers: [mod('pineapple')],
    });
    // The specialty's own answer (Pesto Chicken's bacon) goes with the specialty.
    let pesto = choose(ownersHalves(), PESTO);
    pesto = reduce(view, pesto, {
      type: 'option',
      groupId: 'pesto_chicken_bacon',
      modifierId: 'pc_bacon',
    });
    pesto = tap(pesto, 'pineapple');
    expect(parts(pesto)?.[1]?.modifiers).toEqual([mod('pc_bacon'), mod('pineapple')]);
    expect(parts(tapPizza(pesto, PESTO))?.[1]).toEqual({
      portion: 'RIGHT',
      itemId: BASE,
      modifiers: [mod('pineapple')],
    });
  });

  it('a second tap puts it back; another specialty still replaces it; the plain tile stays plain', () => {
    const off = tapPizza(ownersHalves(), COMBO);
    expect(parts(tapPizza(off, COMBO))?.map((p) => p.itemId)).toEqual([COMBO, COMBO]);
    const hawaiian = tapPizza(ownersHalves(), 'pizza_hawaiian');
    expect(parts(hawaiian)?.map((p) => p.itemId)).toEqual([COMBO, 'pizza_hawaiian']);
    expect(hawaiian).toEqual(choose(ownersHalves(), 'pizza_hawaiian'));
    // Nothing to take off a plain half: its own tile leaves it plain, as before.
    expect(parts(tapPizza(off, BASE))?.map((p) => p.itemId)).toEqual([COMBO, BASE]);
    expect(tapPizza(off, BASE)).toEqual(choose(off, BASE));
  });

  it('works on any section: the middle third', () => {
    let state = tapPizza(initialState(view, undefined), COMBO);
    state = reduce(view, state, { type: 'style', style: 'THIRDS' });
    state = tapPizza(at(state, 'T2'), COMBO);
    expect(parts(state)).toEqual([
      { portion: 'T1', itemId: COMBO, modifiers: [] },
      { portion: 'T2', itemId: BASE, modifiers: [] },
      { portion: 'T3', itemId: COMBO, modifiers: [] },
    ]);
  });

  it('a pizza reopened from the ticket gets the same: only the tapped half changes', () => {
    const left = { portion: 'LEFT' as const, itemId: COMBO, modifiers: [mod('mushroom', 'EXTRA')] };
    const saved: CartLine = {
      lineId: 'line-9',
      itemId: BASE,
      variantId: 'xlarge',
      quantity: 2,
      modifiers: [mod('crust_pan')],
      sections: {
        style: 'HALVES',
        parts: [
          left,
          { portion: 'RIGHT', itemId: COMBO, modifiers: SEVEN.map((id) => mod(id, 'REMOVE')) },
        ],
      },
      note: 'Well done',
    };
    const state = tapPizza(at(initialState(view, saved), 'RIGHT'), COMBO);
    expect(toCartLine(view, state, 'line-9')).toEqual({
      lineId: 'line-9',
      itemId: BASE,
      variantId: 'xlarge',
      quantity: 2,
      modifiers: [mod('crust_pan')],
      sections: {
        style: 'HALVES',
        parts: [left, { portion: 'RIGHT', itemId: BASE, modifiers: [] }],
      },
      note: 'Well done',
    });
  });
});

describe('taking a specialty off a whole pizza', () => {
  it('the same tap leaves the plain pizza, as the Cheese Pizza tile does', () => {
    let state = tapPizza(initialState(view, undefined), COMBO);
    expect(toCartLine(view, state).itemId).toBe(COMBO);
    state = tap(state, 'black_olives'); // no olives
    state = tap(state, 'pineapple');
    const off = tapPizza(state, COMBO);
    expect(toCartLine(view, off)).toEqual({
      itemId: BASE,
      variantId: 'large',
      quantity: 1,
      modifiers: [mod('pineapple')],
    });
    expect(off).toEqual(choose(state, BASE));
    expect(off.style).toBeNull();
  });

  it('a forced answer of the specialty goes with it (Pesto Chicken’s bacon)', () => {
    let state = tapPizza(initialState(view, undefined), PESTO);
    state = reduce(view, state, {
      type: 'option',
      groupId: 'pesto_chicken_bacon',
      modifierId: 'pc_bacon',
    });
    expect(toCartLine(view, state).modifiers).toEqual([mod('pc_bacon')]);
    expect(toCartLine(view, tapPizza(state, PESTO))).toEqual({
      itemId: BASE,
      variantId: 'large',
      quantity: 1,
      modifiers: [],
    });
  });
});

describe('where the tap must change nothing', () => {
  it('a locked builder (a lunch special’s slot) has only the plain tile: it works as before', () => {
    const locked = {
      ...view,
      specialties: [],
      sizes: view.sizes.filter((s) => s.sizeKey === 'personal'),
    };
    const seed: CartLine = { itemId: BASE, variantId: 'personal', quantity: 1, modifiers: [] };
    const state = reduce(locked, initialState(locked, seed), {
      type: 'tap',
      modifierId: 'pepperoni',
    });
    const after = reduce(locked, state, { type: 'tapPizza', itemId: BASE });
    expect(toCartLine(locked, after)).toEqual({
      itemId: BASE,
      variantId: 'personal',
      quantity: 1,
      modifiers: [mod('pepperoni')],
    });
    expect(after).toEqual(reduce(locked, state, { type: 'pizza', itemId: BASE }));
  });

  it('the plain pizza is sold out in this size (Q-80): the specialty stays, and a note says why', () => {
    // The Cheese Pizza tile is disabled then; the tap must not be a way round it.
    const cheeseLargeOut: MenuDocument = {
      ...menu,
      items: menu.items.map((i) =>
        i.id === BASE
          ? {
              ...i,
              variants: i.variants.map((v) =>
                v.sizeKey === 'large' ? { ...v, available: false } : v,
              ),
            }
          : i,
      ),
    };
    const combination = cheeseLargeOut.items.find((i) => i.id === COMBO);
    if (combination === undefined) throw new Error('no Combination in the test menu');
    const out = buildMenuView(cheeseLargeOut, combination);
    const whole = noOlives(out, initialState(out, undefined));
    expect(whole.sizeKey).toBe('large');
    const kept = reduce(out, whole, { type: 'tapPizza', itemId: COMBO });
    expect(toCartLine(out, kept)).toEqual({
      itemId: COMBO,
      variantId: 'large',
      quantity: 1,
      modifiers: [mod('black_olives', 'REMOVE')],
    });
    expect(kept.notices).toEqual(['Cheese Pizza is sold out in Large.']);
    // The same on a half.
    let halves = reduce(out, whole, { type: 'style', style: 'HALVES' });
    halves = reduce(out, halves, { type: 'scope', scope: 'RIGHT' });
    const still = reduce(out, halves, { type: 'tapPizza', itemId: COMBO });
    expect(toCartLine(out, still).sections?.parts.map((p) => p.itemId)).toEqual([COMBO, COMBO]);
    expect(toCartLine(out, still)).toEqual(toCartLine(out, halves));
    expect(still.notices).toEqual(['Cheese Pizza is sold out in Large.']);
  });
});

/** "No olives" on the pizza in view: something a wrongly taken tap would throw away. */
function noOlives(v: ReturnType<typeof buildMenuView>, state: BuilderState): BuilderState {
  return reduce(v, state, { type: 'tap', modifierId: 'black_olives' });
}
