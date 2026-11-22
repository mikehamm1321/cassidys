import { describe, expect, it } from 'vitest';
import {
  fromCents,
  initialSelection,
  itemInStock,
  sizeInStock,
  soldOutNotes,
  toCartLine,
  variantOf,
  type Menu,
  type MenuItem,
} from '../src/menuView';
import { MENU } from './fixtures';

/**
 * Q-80 (owner, 2026-11-22): a size or a topping sold out in one tap at the shop. The website
 * does not offer an out size, does not pre-pick an out default, and says what is left off.
 */
function menuWith(change: (m: Menu) => void): Menu {
  const m = structuredClone(MENU);
  change(m);
  return m;
}
const itemOf = (m: Menu, id: string): MenuItem => {
  const found = m.items.find((i) => i.id === id);
  if (!found) throw new Error(id);
  return found;
};

describe('sold-out sizes and toppings on the website (Q-80)', () => {
  it('an absent flag means in stock; false is sold out', () => {
    const combo = itemOf(MENU, 'combo');
    expect(combo.variants.every(sizeInStock)).toBe(true);
    const first = combo.variants[0];
    if (first === undefined) throw new Error('no size');
    expect(sizeInStock({ ...first, available: false })).toBe(false);
  });

  it('starts on a size in stock and prices "from" the sizes in stock', () => {
    const m = menuWith((doc) => {
      const v = itemOf(doc, 'combo').variants.find((x) => x.id === 'personal');
      if (v) v.available = false;
    });
    const combo = itemOf(m, 'combo');
    expect(initialSelection(m, combo).variantId).toBe('large');
    expect(fromCents(combo)).toBe(3000);
    expect(itemInStock(combo)).toBe(true);
  });

  it('an item with every size out cannot be ordered', () => {
    const m = menuWith((doc) => {
      for (const v of itemOf(doc, 'combo').variants) v.available = false;
    });
    expect(itemInStock(itemOf(m, 'combo'))).toBe(false);
    expect(itemInStock(itemOf(MENU, 'combo'))).toBe(true);
  });

  it('a default sold out today is not pre-picked, so the hub leaves it off', () => {
    const m = menuWith((doc) => {
      const crust = doc.modifiers.find((x) => x.id === 'regular_crust');
      if (crust) crust.available = false;
    });
    const combo = itemOf(m, 'combo');
    const start = initialSelection(m, combo);
    expect(start.picks['crust']).toEqual([]);
    // The line says plainly the default is not wanted, never that it was picked.
    const line = toCartLine(m, combo, start, 'l1');
    expect(line.modifiers.some((x) => x.modifierId === 'regular_crust' && x.action === 'ADD')).toBe(
      false,
    );
    expect(variantOf(combo, line.variantId).id).toBe(start.variantId);
  });

  it("keeps only the quote's sold-out notes for the customer", () => {
    expect(
      soldOutNotes([
        'Menu prices are placeholders (not yet verified by the owner)',
        'No Mushroom today: it is sold out, so it is left off the Large Combination',
      ]),
    ).toEqual(['No Mushroom today: it is sold out, so it is left off the Large Combination']);
  });
});
