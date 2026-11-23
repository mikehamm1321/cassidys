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
  optionsFor,
  openAt,
  sections,
  setPortion,
  shopLocal,
  slotLabel,
  lastOrderSentence,
  timeSlots,
  toCartLine,
  toE164,
  toggle,
  variantOf,
  withVariant,
  type Group,
  type Menu,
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
  });

  it('starts on the first size with each group`s default, and names what is still to choose', () => {
    const start = initialSelection(MENU, combo);
    expect(start).toMatchObject({ variantId: 'personal', quantity: 1, removed: [], note: '' });
    expect(start.picks).toEqual({
      crust: [{ modifierId: 'regular_crust', portion: 'WHOLE' }],
      toppings: [],
    });
    // D-9: the size shown first is not chosen for the customer.
    expect(missing(MENU, combo, start)).toEqual(['A size']);
    expect(missing(MENU, combo, withVariant(MENU, combo, start, 'personal'))).toEqual([]);
    expect(missing(MENU, soda, initialSelection(MENU, soda))).toEqual(['Flavor']);
    expect(variantOf(combo, 'nope').id).toBe('personal');
  });

  it('an item with more than one size opens with none chosen, and says so first (D-9)', () => {
    // The smallest size used to be chosen already: a customer who did not look added a
    // Personal (interface review 2026-11; owner 2026-11-23).
    const pizza = MENU.items.find((i) => i.variants.length > 1);
    if (pizza === undefined) throw new Error('fixture: no item with sizes');
    const start = initialSelection(MENU, pizza);
    expect(start.sizeChosen).toBe(false);
    expect(missing(MENU, pizza, start)[0]).toBe('A size');
    const second = pizza.variants.slice().sort((a, b) => a.sortOrder - b.sortOrder)[1];
    const chosen = withVariant(MENU, pizza, start, second?.id ?? '');
    expect(chosen.sizeChosen).toBe(true);
    expect(chosen.variantId).toBe(second?.id);
    expect(missing(MENU, pizza, chosen)).not.toContain('A size');
    // Choosing the first size counts as a choice too.
    expect(withVariant(MENU, pizza, start, start.variantId).sizeChosen).toBe(true);
    // An item that comes in one size has nothing to choose.
    const single = MENU.items.find((i) => i.variants.length === 1);
    if (single === undefined) throw new Error('fixture: no one-size item');
    expect(initialSelection(MENU, single).sizeChosen).toBe(true);
    expect(missing(MENU, single, initialSelection(MENU, single))).not.toContain('A size');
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

  describe('times for a later order (M8-T06b)', () => {
    const LA = 'America/Los_Angeles';
    // Tuesday 2026-11-10, 2:07 PM in Los Angeles.
    const NOW = Date.parse('2026-11-10T22:07:00Z');
    const HOURS = {
      TUE: [{ open: '11:00', close: '21:00' }],
      WED: [{ open: '11:00', close: '01:00' }],
    } as Menu['hours'];

    it('reads a moment as the shop`s clock shows it, and knows when the shop is open', () => {
      expect(shopLocal(NOW, LA)).toEqual({ day: 'TUE', time: '14:07', date: '2026-11-10' });
      expect(openAt({}, { day: 'MON', time: '03:00' })).toBe(true);
      expect(openAt(HOURS, { day: 'TUE', time: '11:00' })).toBe(true);
      expect(openAt(HOURS, { day: 'TUE', time: '21:00' })).toBe(false);
      expect(openAt(HOURS, { day: 'MON', time: '12:00' })).toBe(false);
      // Wednesday runs past midnight: Thursday 00:30 is still open, 01:00 is not.
      expect(openAt(HOURS, { day: 'THU', time: '00:30' })).toBe(true);
      expect(openAt(HOURS, { day: 'THU', time: '01:00' })).toBe(false);
    });

    it('offers quarter hours from half an hour from now while the shop is open, today and tomorrow', () => {
      const slots = timeSlots(NOW, HOURS, LA);
      // 2:07 PM + 30 min = 2:37 PM, so the first quarter hour is 2:45 PM.
      expect(slots[0]).toEqual({ iso: '2026-11-10T22:45:00.000Z', label: 'Today 2:45 PM' });
      // The last one today is 8:45 PM (the shop closes at 9), then tomorrow from 11:00 AM.
      const today = slots.filter((slot) => slot.label.startsWith('Today'));
      expect(today.at(-1)?.label).toBe('Today 8:45 PM');
      expect(today).toHaveLength(25);
      expect(slots[25]).toEqual({ iso: '2026-11-11T19:00:00.000Z', label: 'Tomorrow 11:00 AM' });
      // Nothing past tomorrow, and nothing later than 36 hours from now.
      expect(slots.every((slot) => /^(Today|Tomorrow) /.test(slot.label))).toBe(true);
      expect(Date.parse(slots.at(-1)?.iso ?? '')).toBeLessThanOrEqual(NOW + 36 * 3_600_000);
    });

    it('with no hours on the menu only the next eight hours are offered', () => {
      const slots = timeSlots(NOW, {}, LA);
      expect(slots[0]?.label).toBe('Today 2:45 PM');
      expect(slots.at(-1)?.label).toBe('Today 10:00 PM');
    });

    it('last-order times: the sentence, the night before after midnight, and the times offered (w68)', () => {
      const last = {
        TUE: { allOrders: '21:50', delivery: '21:00' },
        WED: { allOrders: '21:50', delivery: '21:00' },
      } as Menu['lastOrder'];
      const at = (day: 'TUE' | 'WED' | 'THU', time: string) => ({ day, time });
      expect(lastOrderSentence(last, at('TUE', '20:59'), 'DELIVERY')).toBeUndefined();
      expect(lastOrderSentence(last, at('TUE', '21:00'), 'DELIVERY')).toBe(
        'We stop taking delivery orders at 9:00 pm',
      );
      expect(lastOrderSentence(last, at('TUE', '21:49'), 'PICKUP')).toBeUndefined();
      expect(lastOrderSentence(last, at('TUE', '21:50'), 'PICKUP')).toBe(
        'We stop taking orders at 9:50 pm',
      );
      // Thursday 00:30 is Wednesday night; 04:00 is Thursday, which has no limit.
      expect(lastOrderSentence(last, at('THU', '00:30'), 'PICKUP')).toBe(
        'We stop taking orders at 9:50 pm',
      );
      expect(lastOrderSentence(last, at('THU', '04:00'), 'PICKUP')).toBeUndefined();
      expect(lastOrderSentence({}, at('TUE', '23:00'), 'PICKUP')).toBeUndefined();
      // Tuesday 23:00 here (07:00Z): with last-order times and no hours, tomorrow is offered
      // (Wednesday until 9:50 pm) and nothing tonight is.
      const night = Date.parse('2026-11-11T07:00:00Z');
      const slots = timeSlots(night, {}, LA, { lastOrder: last, type: 'PICKUP' });
      expect(slots.length).toBeGreaterThan(0);
      expect(slots.every((s) => s.label.startsWith('Tomorrow'))).toBe(true);
      expect(slots.at(-1)?.label).toBe('Tomorrow 9:45 PM'); // 10:00 PM is past 9:50
      expect(slots[0]?.label).toBe('Tomorrow 4:00 AM'); // opening time is unknown (Q-27)
    });

    it('a shop closed for the rest of today and tomorrow offers nothing', () => {
      const closed = { MON: [{ open: '11:00', close: '21:00' }] } as Menu['hours'];
      expect(timeSlots(NOW, closed, LA)).toEqual([]);
    });

    it('names a time in the shop`s day, wherever the phone is', () => {
      expect(slotLabel(Date.parse('2026-11-11T08:15:00Z'), NOW, LA)).toBe('Tomorrow 12:15 AM');
      expect(slotLabel(Date.parse('2026-11-10T20:00:00Z'), NOW, LA)).toBe('Today 12:00 PM');
      expect(slotLabel(Date.parse('2026-11-13T02:30:00Z'), NOW, LA)).toBe('Thursday 6:30 PM');
    });
  });

  it('reads a US phone number however it is typed, and nothing else', () => {
    expect(toE164('(503) 555-0142')).toBe('+15035550142');
    expect(toE164('503.555.0142')).toBe('+15035550142');
    expect(toE164('+1 503 555 0142')).toBe('+15035550142');
    for (const bad of ['', '555-0142', '1234567890', '+44 20 7946 0958', '50355501421'])
      expect(toE164(bad), bad).toBeNull();
  });
});
