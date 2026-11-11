import { describe, expect, it } from 'vitest';
import {
  canHalve,
  describeChoices,
  fromCents,
  groupsOf,
  includedOf,
  initialSelection,
  lineTitle,
  missing,
  money,
  optionsFor,
  sections,
  setPortion,
  toCartLine,
  toE164,
  toggle,
  variantOf,
  withVariant,
  type Group,
  type MenuItem,
} from '../src/menuView';
import { MENU } from './fixtures';

/**
 * M8-T03b: what the storefront shows of the menu and how choices become a cart line. No
 * prices are computed here; these are the rules of choosing.
 */
const item = (id: string): MenuItem => {
  const found = MENU.items.find((i) => i.id === id);
  if (!found) throw new Error(`fixture item ${id}`);
  return found;
};
const group = (id: string): Group => {
  const found = MENU.modifierGroups.find((g) => g.id === id);
  if (!found) throw new Error(`fixture group ${id}`);
  return found;
};
const combo = item('combo');
const soda = item('soda');

describe('the storefront menu (M8-T03b)', () => {
  it('lists active sections in menu order with what can be ordered online', () => {
    const shown = sections(MENU);
    expect(shown.map((s) => s.name)).toEqual(['Pizza', 'Drinks']);
    // Counter-only and retired items are left out; a sold-out one stays, marked by the page.
    expect(shown[1]?.items.map((i) => i.id)).toEqual(['soda', 'water']);
    expect(fromCents(combo)).toBe(1000);
    expect(money(1095)).toBe('$10.95');
    expect(money(-500)).toBe('-$5.00');
    expect(money(5)).toBe('$0.05');
  });

  it('starts on the first size with each group`s default, and names what is still to choose', () => {
    const start = initialSelection(MENU, combo);
    expect(start).toMatchObject({ variantId: 'personal', quantity: 1, removed: [], note: '' });
    expect(start.picks).toEqual({
      crust: [{ modifierId: 'regular_crust', portion: 'WHOLE' }],
      toppings: [],
    });
    expect(missing(MENU, combo, start)).toEqual([]);
    expect(missing(MENU, soda, initialSelection(MENU, soda))).toEqual(['Flavor']);
    expect(variantOf(combo, 'nope').id).toBe('personal');
  });

  it('offers what a size has, without what the pizza already comes with', () => {
    const toppings = group('toppings');
    const names = (variantId: string) =>
      optionsFor(MENU, combo, variantOf(combo, variantId), toppings).map((m) => m.id);
    expect(names('personal')).toEqual(['olives', 'bacon']);
    expect(names('large')).toEqual(['olives', 'bacon', 'strawberry']);
    expect(includedOf(MENU, combo).map((m) => m.name)).toEqual(['Pepperoni', 'Mushroom']);
    expect(groupsOf(MENU, combo).map((g) => g.id)).toEqual(['crust', 'toppings']);
  });

  it('a one-of choice swaps and cannot be emptied when required; an optional one can', () => {
    const crust = group('crust');
    let s = initialSelection(MENU, combo);
    s = toggle(s, crust, 'pan');
    expect(s.picks['crust']).toEqual([{ modifierId: 'pan', portion: 'WHOLE' }]);
    s = toggle(s, crust, 'pan');
    expect(s.picks['crust']).toEqual([{ modifierId: 'pan', portion: 'WHOLE' }]);
    const optional = { ...crust, minSelect: 0 };
    expect(toggle(s, optional, 'pan').picks['crust']).toEqual([]);
  });

  it('a many-of choice adds, takes off, and refuses one more than the group allows', () => {
    const toppings = group('toppings');
    let s = withVariant(MENU, combo, initialSelection(MENU, combo), 'large');
    s = toggle(s, toppings, 'olives');
    s = toggle(s, toppings, 'strawberry');
    const full = toggle(s, toppings, 'bacon');
    expect(full).toBe(s);
    s = toggle(s, toppings, 'olives');
    expect(s.picks['toppings']?.map((p) => p.modifierId)).toEqual(['strawberry']);
  });

  it('halves only where the size, the group and the topping allow; a smaller size drops them', () => {
    const toppings = group('toppings');
    const olives = MENU.modifiers.find((m) => m.id === 'olives');
    const pan = MENU.modifiers.find((m) => m.id === 'pan');
    if (!olives || !pan) throw new Error('fixture');
    expect(canHalve(variantOf(combo, 'large'), toppings, olives)).toBe(true);
    expect(canHalve(variantOf(combo, 'personal'), toppings, olives)).toBe(false);
    expect(canHalve(variantOf(combo, 'large'), group('crust'), pan)).toBe(false);

    let s = withVariant(MENU, combo, initialSelection(MENU, combo), 'large');
    s = toggle(s, toppings, 'olives');
    s = toggle(s, toppings, 'strawberry');
    s = setPortion(s, 'toppings', 'olives', 'LEFT');
    expect(s.picks['toppings']?.[0]).toEqual({ modifierId: 'olives', portion: 'LEFT' });
    // Personal has no halves and no strawberries: olives go back to whole, strawberries go.
    const small = withVariant(MENU, combo, s, 'personal');
    expect(small.variantId).toBe('personal');
    expect(small.picks['toppings']).toEqual([{ modifierId: 'olives', portion: 'WHOLE' }]);
    expect(small.picks['crust']).toEqual(s.picks['crust']);
  });

  it('sends the service what was chosen: no defaults, removals as REMOVE, the note trimmed', () => {
    let s = withVariant(MENU, combo, initialSelection(MENU, combo), 'large');
    // Only the default crust and nothing else: no modifiers at all.
    expect(toCartLine(MENU, combo, s, 'line-1')).toEqual({
      lineId: 'line-1',
      itemId: 'combo',
      variantId: 'large',
      quantity: 1,
      modifiers: [],
    });
    s = toggle(s, group('crust'), 'pan');
    s = toggle(s, group('toppings'), 'olives');
    s = setPortion(s, 'toppings', 'olives', 'RIGHT');
    s = { ...s, removed: ['mushroom'], quantity: 2, note: '  well done  ' };
    const line = toCartLine(MENU, combo, s, 'line-1');
    expect(line).toEqual({
      lineId: 'line-1',
      itemId: 'combo',
      variantId: 'large',
      quantity: 2,
      modifiers: [
        { modifierId: 'pan', action: 'ADD', portion: 'WHOLE', quantity: 1 },
        { modifierId: 'olives', action: 'ADD', portion: 'RIGHT', quantity: 1 },
        { modifierId: 'mushroom', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
      ],
      note: 'well done',
    });
    expect(describeChoices(MENU, line)).toBe('Pan crust, right half: Black Olives, no Mushroom');
    expect(lineTitle(MENU, line)).toBe('Large Combination');
    expect(lineTitle(MENU, toCartLine(MENU, soda, initialSelection(MENU, soda), 'x'))).toBe(
      'Bottled Soda',
    );
    expect(lineTitle(MENU, { ...line, itemId: 'gone' })).toBe('Item');
  });

  it('leaving a default off says so, or the shop would put it back', () => {
    const optional: Group = { ...group('crust'), minSelect: 0 };
    const menu = {
      ...MENU,
      modifierGroups: MENU.modifierGroups.map((g) => (g.id === 'crust' ? optional : g)),
    };
    let s = initialSelection(menu, combo);
    s = toggle(s, optional, 'regular_crust');
    expect(s.picks['crust']).toEqual([]);
    expect(toCartLine(menu, combo, s, 'l').modifiers).toEqual([
      { modifierId: 'regular_crust', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
    ]);
  });

  it('a default the first size does not offer takes no place in the choice', () => {
    const menu = {
      ...MENU,
      modifierGroups: MENU.modifierGroups.map((g) =>
        g.id === 'toppings' ? { ...g, defaultModifierIds: ['strawberry'] } : g,
      ),
    };
    // Strawberries are for the large only; the first size is the personal.
    expect(initialSelection(menu, combo).picks['toppings']).toEqual([]);
  });

  it('reads a US phone number however it is typed, and nothing else', () => {
    expect(toE164('(503) 555-0142')).toBe('+15035550142');
    expect(toE164('503.555.0142')).toBe('+15035550142');
    expect(toE164('+1 503 555 0142')).toBe('+15035550142');
    for (const bad of ['', '555-0142', '1234567890', '+44 20 7946 0958', '50355501421'])
      expect(toE164(bad), bad).toBeNull();
  });
});
