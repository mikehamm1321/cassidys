import { describe, expect, it } from 'vitest';
import {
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
const at = (columns: number, left: string, right: string) =>
  left + ' '.repeat(columns - left.length - right.length) + right;

describe('ounce text', () => {
  it('rounds to 0.05 and trims', () => {
    expect(ounceText(1500)).toBe('1.5 oz');
    expect(ounceText(750)).toBe('0.75 oz');
    expect(ounceText(12000)).toBe('12 oz');
    expect(ounceText(1575)).toBe('1.6 oz');
    expect(ounceText(10)).toBeUndefined();
  });
});

describe('kitchen ticket recipe amounts', () => {
  it('a whole specialty prints its recipe with amounts at the right', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: { name: 'Large Combination', modifiers: [] },
      amounts: {
        recipe: [
          { portion: 'WHOLE', label: 'Dough', milliOunces: 21000 },
          { portion: 'WHOLE', label: 'Pepperoni', milliOunces: 1500 },
        ],
        modifiers: [],
      },
    };
    expect(body(line)).toEqual([
      '1x Large Combination',
      at(42, '  Dough', '21 oz'),
      at(42, '  Pepperoni', '1.5 oz'),
    ]);
  });
  it('an added topping carries its amount, a removal stays bold, inverted and bare', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: {
        name: 'Large Combination',
        modifiers: [
          { label: 'NO MUSHROOM', portion: 'WHOLE', action: 'REMOVE' },
          { label: 'Bacon', portion: 'WHOLE', action: 'ADD' },
        ],
      },
      amounts: { recipe: [], modifiers: [null, 3000] },
    };
    const doc = kitchenTicket(order(line), options());
    expect(body(line)).toEqual([
      '1x Large Combination',
      '  WHOLE: NO MUSHROOM',
      at(42, '  WHOLE: Bacon', '3 oz'),
    ]);
    const removal = doc.lines.find((l) => l.text.includes('NO MUSHROOM'));
    expect(removal).toMatchObject({ bold: true, invert: true });
  });
  it('halves print under LEFT and RIGHT at half amounts, extra and light too', () => {
    const line: Line = {
      lineId: 'a',
      quantity: 1,
      kitchen: {
        name: 'Large Half Combination / Half Hawaiian',
        modifiers: [
          { label: 'XTRA Ham', portion: 'RIGHT', action: 'EXTRA' },
          { label: 'LIGHT Mushroom', portion: 'LEFT', action: 'LIGHT' },
        ],
      },
      amounts: {
        recipe: [
          { portion: 'LEFT', label: 'Pepperoni', milliOunces: 750 },
          { portion: 'RIGHT', label: 'Pineapple', milliOunces: 2500 },
        ],
        modifiers: [3000, 1125],
      },
    };
    expect(body(line).slice(1)).toEqual([
      at(42, '  LEFT: Pepperoni', '0.75 oz'),
      at(42, '  RIGHT: Pineapple', '2.5 oz'),
      at(42, '  LEFT: LIGHT Mushroom', '1.15 oz'),
      at(42, '  RIGHT: XTRA Ham', '3 oz'),
    ]);
  });
  it('prints exactly as before when there is no recipe data or no amount', () => {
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
  it('wraps a long name at the printer width with the amount on its last line', () => {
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
    const lines = body(line).slice(1);
    expect(lines.every((l) => l.length <= 42)).toBe(true);
    expect(lines).toEqual([
      '  Fresh chopped garlic with extra',
      at(42, '  seasoning blend', '0.75 oz'),
    ]);
  });
});
