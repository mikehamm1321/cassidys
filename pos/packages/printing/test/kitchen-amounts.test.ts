import { describe, expect, it } from 'vitest';
import {
  amountColumn,
  kitchenTicket,
  ounceText,
  textPreview,
  type KitchenOrder,
  type KitchenTicketOptions,
} from '../src/index';

type Line = KitchenOrder['lines'][number];
const order = (line: Line): KitchenOrder => ({
  displayNumber: 7,
  fulfillment: { type: 'PICKUP' },
  lines: [line],
  complimentary: [],
});
const options = (columns = 42): KitchenTicketOptions => ({
  columns,
  station: 'MAKE LINE',
  sentAt: '2026-11-07T18:05:00Z',
  timeZone: 'UTC',
});
/** The lines after "SENT hh:mm". */
const body = (line: Line, columns = 42): string[] =>
  textPreview(kitchenTicket(order(line), options(columns)))
    .split('\n')
    .slice(3);

describe('ounce text', () => {
  it('rounds to 0.05 and trims', () => {
    expect(ounceText(1500)).toBe('1.5 oz');
    expect(ounceText(750)).toBe('0.75 oz');
    expect(ounceText(12000)).toBe('12 oz');
    expect(ounceText(1575)).toBe('1.6 oz');
    expect(ounceText(10)).toBeUndefined();
  });
});

describe('amount column', () => {
  it('is six wide, two decimals, no leading zero, blank without an amount', () => {
    expect(amountColumn(6000)).toBe('  6.00');
    expect(amountColumn(750)).toBe('   .75');
    expect(amountColumn(10500)).toBe(' 10.50');
    expect(amountColumn(3250)).toBe('  3.25');
    expect(amountColumn(1125)).toBe('  1.15');
    expect(amountColumn(null)).toBe('      ');
    expect(amountColumn(0)).toBe('      ');
    expect(amountColumn(10)).toBe('      ');
  });
});

describe('kitchen ticket recipe amounts', () => {
  it('(a) a whole specialty prints amount first in a fixed column', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: { name: 'Large Combination', modifiers: [] },
      amounts: {
        recipe: [
          { portion: 'WHOLE', label: 'Cheese', milliOunces: 6000 },
          { portion: 'WHOLE', label: 'Pepperoni', milliOunces: 10000 },
          { portion: 'WHOLE', label: 'Sausage', milliOunces: 1000 },
          { portion: 'WHOLE', label: 'Linguica', milliOunces: 500 },
        ],
        modifiers: [],
      },
    };
    expect(body(line)).toEqual([
      '1x Large Combination',
      '    6.00 CHEESE',
      '   10.00 PEPPERONI',
      '    1.00 SAUSAGE',
      '     .50 LINGUICA',
    ]);
  });

  it('(b) half and half: headed groups, a removal on one half, a paid add on the other', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: {
        name: 'Large Half Combo / Half Italian',
        modifiers: [
          { label: 'NO MUSHROOM', portion: 'LEFT', action: 'REMOVE' },
          { label: 'Bacon', portion: 'RIGHT', action: 'ADD' },
        ],
      },
      amounts: {
        recipe: [
          { portion: 'LEFT', label: 'Cheese', milliOunces: 3000 },
          { portion: 'LEFT', label: 'Pepperoni', milliOunces: 5000 },
          { portion: 'RIGHT', label: 'Cheese', milliOunces: 3000 },
          { portion: 'RIGHT', label: 'Chicken', milliOunces: 1250 },
        ],
        modifiers: [null, 1500],
        sections: [
          { portion: 'LEFT', name: 'Combination' },
          { portion: 'RIGHT', name: 'Italian Delight' },
        ],
      },
    };
    const lines = body(line);
    expect(lines).toEqual([
      '1x Large Half Combo / Half Italian',
      ' 1st Half:',
      '  COMBINATION',
      '    3.00 CHEESE',
      '    5.00 PEPPERONI',
      '         NO MUSHROOM',
      ' 2nd Half:',
      '  ITALIAN DELIGHT',
      '    3.00 CHEESE',
      '    1.25 CHICKEN',
      '    1.50 BACON',
    ]);
    const doc = kitchenTicket(order(line), options());
    expect(doc.lines.find((l) => l.text === '         NO MUSHROOM')).toMatchObject({
      bold: true,
      invert: true,
    });
    expect(doc.lines.find((l) => l.text === '    1.50 BACON')).toMatchObject({
      bold: false,
      invert: false,
    });
    expect(doc.lines.find((l) => l.text === ' 1st Half:')).toMatchObject({ bold: true });
  });

  it('(c) an add on the whole of a split pizza goes in a last Whole pizza group', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: {
        name: 'Large Half / Half',
        modifiers: [{ label: 'Mushroom', portion: 'WHOLE', action: 'ADD' }],
      },
      amounts: {
        recipe: [
          { portion: 'LEFT', label: 'Cheese', milliOunces: 3000 },
          { portion: 'RIGHT', label: 'Cheese', milliOunces: 3000 },
        ],
        modifiers: [2250],
        sections: [
          { portion: 'LEFT', name: 'Cheese Pizza' },
          { portion: 'RIGHT', name: 'Hawaiian' },
        ],
      },
    };
    expect(body(line)).toEqual([
      '1x Large Half / Half',
      ' 1st Half:',
      '  CHEESE PIZZA',
      '    3.00 CHEESE',
      ' 2nd Half:',
      '  HAWAIIAN',
      '    3.00 CHEESE',
      ' Whole pizza:',
      '    2.25 MUSHROOM',
    ]);
  });

  it('thirds and quarters are headed by their own words', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: { name: 'Large Thirds', modifiers: [] },
      amounts: {
        recipe: [
          { portion: 'T1', label: 'Cheese', milliOunces: 2000 },
          { portion: 'T2', label: 'Cheese', milliOunces: 2000 },
          { portion: 'T3', label: 'Cheese', milliOunces: 2000 },
        ],
        modifiers: [],
        sections: [
          { portion: 'T1', name: 'A' },
          { portion: 'T2', name: 'B' },
          { portion: 'T3', name: 'C' },
        ],
      },
    };
    const lines = body(line);
    expect(lines.filter((l) => l.endsWith(':'))).toEqual([
      ' 1st Third:',
      ' 2nd Third:',
      ' 3rd Third:',
    ]);
  });

  it('(d) an ingredient with no amount keeps the column blank so names line up', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: { name: 'Large Chicken Delight', modifiers: [] },
      amounts: {
        recipe: [
          { portion: 'WHOLE', label: 'Cheese', milliOunces: 6000 },
          { portion: 'WHOLE', label: 'Red Onions', milliOunces: 0 },
          { portion: 'WHOLE', label: 'Chicken', milliOunces: 2500 },
        ],
        modifiers: [],
      },
    };
    expect(body(line)).toEqual([
      '1x Large Chicken Delight',
      '    6.00 CHEESE',
      '         RED ONIONS',
      '    2.50 CHICKEN',
    ]);
  });

  it('(e) a long name wraps under the name column and never passes the width', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: { name: 'Pizza', modifiers: [] },
      amounts: {
        recipe: [
          {
            portion: 'WHOLE',
            label: 'Fresh chopped garlic with extra seasoning blend',
            milliOunces: 750,
          },
        ],
        modifiers: [],
      },
    };
    expect(body(line).slice(1)).toEqual([
      '     .75 FRESH CHOPPED GARLIC WITH EXTRA',
      '         SEASONING BLEND',
    ]);
    for (const columns of [42, 48])
      expect(body(line, columns).every((l) => l.length <= columns)).toBe(true);
  });

  it('(f) leaves out Dough and Pizza Sauce, keeps Cheese and a non-standard sauce', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: { name: 'Large Chicken Delight', modifiers: [] },
      amounts: {
        recipe: [
          { portion: 'WHOLE', label: 'Dough', milliOunces: 21000 },
          { portion: 'WHOLE', label: 'Pizza Sauce', milliOunces: 6000 },
          { portion: 'WHOLE', label: 'Cheese', milliOunces: 6000 },
          { portion: 'WHOLE', label: 'Creamy Sauce', milliOunces: 0 },
        ],
        modifiers: [],
      },
    };
    expect(body(line)).toEqual([
      '1x Large Chicken Delight',
      '    6.00 CHEESE',
      '         CREAMY SAUCE',
    ]);
  });

  it('on a whole pizza a change on one half keeps its portion prefix; a whole change has none', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: {
        name: 'Large Combination',
        modifiers: [
          { label: 'NO MUSHROOM', portion: 'WHOLE', action: 'REMOVE' },
          { label: 'Bacon', portion: 'WHOLE', action: 'ADD' },
          { label: 'XTRA Ham', portion: 'RIGHT', action: 'EXTRA' },
          { label: 'LIGHT Mushroom', portion: 'LEFT', action: 'LIGHT' },
        ],
      },
      amounts: {
        recipe: [{ portion: 'LEFT', label: 'Pepperoni', milliOunces: 750 }],
        modifiers: [null, 3000, 3000, 1125],
      },
    };
    expect(body(line)).toEqual([
      '1x Large Combination',
      '     .75 LEFT: PEPPERONI',
      '         NO MUSHROOM',
      '    3.00 BACON',
      '    1.15 LEFT: LIGHT MUSHROOM',
      '    3.00 RIGHT: XTRA HAM',
    ]);
    const doc = kitchenTicket(order(line), options());
    expect(doc.lines.find((l) => l.text.includes('NO MUSHROOM'))).toMatchObject({
      bold: true,
      invert: true,
    });
  });

  it('(g) prints exactly as before when there is no recipe data or no amount', () => {
    const plain: Line = {
      lineId: 'a',
      quantity: 2,
      kitchen: {
        name: 'Large Combination',
        modifiers: [
          { label: 'Bacon', portion: 'WHOLE', action: 'ADD' },
          { label: 'NO ONION', portion: 'LEFT', action: 'REMOVE' },
        ],
      },
    };
    const before = body(plain);
    expect(before).toEqual(['2x Large Combination', '  WHOLE: Bacon', '  LEFT: NO ONION']);
    // Amounts that are all null change nothing, and a missing one never moves a line.
    expect(body({ ...plain, amounts: { recipe: [], modifiers: [null, null] } })).toEqual(before);
    expect(body({ ...plain, amounts: { recipe: [], modifiers: [] } })).toEqual(before);
  });
});
