import { describe, expect, it } from 'vitest';
import { cassidysMenu } from '../../src/menu/index';
import { menuBuilder } from '../../src/menu/builder';

/**
 * Owner, 2026-11-14 (the trifold flyer): "LUNCH SPECIALS. Only available on Mondays - Fridays
 * 11am-4pm", four combos at the flyer's prices plus tax, pastrami $1 more.
 */
const menu = cassidysMenu();
const combo = (id: string) => menu.combos.find((c) => c.id === id);
const SANDWICHES = [
  'sandwich_pastrami',
  'sandwich_salami',
  'sandwich_ham',
  'sandwich_turkey',
  'sandwich_combo',
  'sandwich_pizza',
];

describe('the four lunch specials', () => {
  it('are on the menu at the flyer prices, in the flyer order', () => {
    expect(menu.combos.map((c) => [c.id, c.priceCents])).toEqual([
      ['lunch_pizza_soda', 899],
      ['lunch_sandwich_soda', 1149],
      ['lunch_pizza_salad_soda', 1399],
      ['lunch_sandwich_salad_soda', 1459],
    ]);
    for (const c of menu.combos) expect(c.name.startsWith('Lunch special: ')).toBe(true);
  });

  it('are Monday to Friday, 11:00 until 16:00, at the counter and on the phone, never suggested', () => {
    for (const c of menu.combos) {
      expect(c.days).toEqual(['MON', 'TUE', 'WED', 'THU', 'FRI']);
      expect(c.startTime).toBe('11:00');
      expect(c.endTime).toBe('16:00');
      expect(c.channels).toEqual(['COUNTER', 'PHONE']);
      expect(c.autoSuggest).toBe(false);
      expect(c.active).toBe(true);
    }
  });

  it('take a Personal build-your-own pizza with one topping included, never a specialty', () => {
    for (const id of ['lunch_pizza_soda', 'lunch_pizza_salad_soda']) {
      const slot = combo(id)?.slots.find((s) => s.id === 'pizza');
      expect(slot).toMatchObject({
        eligibleItemIds: ['pizza_cheese'],
        eligibleCategoryIds: [],
        sizeKeys: ['personal'],
        includedToppingCount: 1,
        upgrades: [],
      });
    }
  });

  it('take any of the six sandwiches, the pastrami $1.00 more', () => {
    for (const id of ['lunch_sandwich_soda', 'lunch_sandwich_salad_soda']) {
      const slot = combo(id)?.slots.find((s) => s.id === 'sandwich');
      expect(slot?.eligibleItemIds).toEqual(SANDWICHES);
      expect(slot?.upgrades).toEqual([{ itemId: 'sandwich_pastrami', extraCents: 100 }]);
    }
    for (const id of SANDWICHES) expect(menu.items.some((i) => i.id === id)).toBe(true);
  });

  it('one soda is the 16 oz bottle or a fountain soda, not the 2 liter; the salad is a single serving', () => {
    for (const c of menu.combos) {
      const soda = c.slots.find((s) => s.id === 'soda');
      expect(soda?.eligibleItemIds).toEqual(['soda_16oz', 'fountain_soda']);
      expect(soda?.eligibleCategoryIds).toEqual([]);
    }
    for (const id of ['lunch_pizza_salad_soda', 'lunch_sandwich_salad_soda']) {
      const salad = combo(id)?.slots.find((s) => s.id === 'salad');
      expect(salad).toMatchObject({
        name: 'Single serving salad',
        eligibleItemIds: ['salad'],
        lineName: 'Single serving salad',
      });
    }
  });

  it('ask their slots in the flyer order: food, salad, soda', () => {
    expect(menu.combos.map((c) => c.slots.map((s) => s.id))).toEqual([
      ['pizza', 'soda'],
      ['sandwich', 'soda'],
      ['pizza', 'salad', 'soda'],
      ['sandwich', 'salad', 'soda'],
    ]);
  });
});

describe('the menu builder', () => {
  it('takes a combo window and its days', () => {
    const doc = menuBuilder('loc_test')
      .taxCategory('food', 0)
      .category('drinks')
      .item('soda', { categoryId: 'drinks', prices: { regular: 100 } })
      .combo('deal', 50, [{ id: 'drink', name: 'Drink', eligibleItemIds: ['soda'] }], {
        days: ['MON'],
        startTime: '11:00',
        endTime: '16:00',
      })
      .build();
    expect(doc.combos[0]).toMatchObject({ days: ['MON'], startTime: '11:00', endTime: '16:00' });
  });
});
