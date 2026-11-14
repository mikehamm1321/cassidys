import { describe, expect, it } from 'vitest';
import type {
  CartLine,
  OrderLineInput,
  PricedOrderSnapshot as OrderSnapshot,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { menuView } from '../../src/order/menuView';
import { ticketLines } from '../../src/order/ticketView';
import type { LocalOrder } from '../../src/outbox/types';
import { foldCart, localFromSnapshot, startedLocally } from '../../src/sync';
import { draftSnapshot, pricedLine } from '../fake-hub';

const menu = cassidysMenu('loc_hub');
const view = menuView(menu);

const sticks: OrderLineInput = {
  lineId: 'l-1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};
const pizza: OrderLineInput = {
  lineId: 'l-2',
  itemId: 'pizza_cheese',
  variantId: 'large',
  quantity: 1,
  modifiers: [{ modifierId: 'pepperoni', action: 'ADD', portion: 'LEFT', quantity: 1 }],
};

/** A hub snapshot that priced exactly these lines. */
function confirmedOrder(lines: CartLine[], revision = 2): LocalOrder {
  const base = draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot;
  const priced = lines.map((l) => pricedLine(menu, l, l.itemId === 'breadsticks' ? 849 : 2189));
  return localFromSnapshot({
    ...base,
    cart: { ...base.cart, lines },
    quote: {
      ...base.quote,
      lines: priced,
      subtotalCents: priced.reduce((s, l) => s + l.extendedCents, 0),
    },
  });
}

describe('ticket lines (M3-T13): hub prices only for what the hub has', () => {
  it('shows every line priced when the hub has the whole cart', () => {
    const lines = ticketLines(confirmedOrder([sticks, pizza]), view);
    expect(lines.map((l) => [l.name, l.priced?.extendedCents])).toEqual([
      ['Bread Sticks', 849],
      ['Large Cheese Pizza', 2189],
    ]);
    expect(lines[1]?.modifiers).toBe('Pepperoni (left)');
  });

  it('carries each line’s note, trimmed, priced or not; none when blank (wave 17)', () => {
    const noted = [
      { ...sticks, note: '  extra crispy ' },
      { ...pizza, note: '   ' },
    ];
    const confirmed = ticketLines(confirmedOrder(noted), view);
    expect(confirmed.map((l) => l.note)).toEqual(['extra crispy', undefined]);
    const started = startedLocally('o-local', { type: 'PICKUP' }, '2026-11-07T18:00:00.000Z');
    const local = ticketLines({ ...started, cart: { ...started.cart, lines: noted } }, view);
    expect(local.map((l) => l.note)).toEqual(['extra crispy', undefined]);
  });

  it('shows the kitchen words once (the hub label already says NO / XTRA)', () => {
    // Found by hand in the browser: "no NO MUSHROOM (right)" on a half-and-half.
    const combo: OrderLineInput = {
      lineId: 'l-3',
      itemId: 'pizza_combination',
      variantId: 'large',
      quantity: 1,
      modifiers: [
        { modifierId: 'black_olives', action: 'REMOVE', portion: 'RIGHT', quantity: 1 },
        { modifierId: 'pepperoni', action: 'EXTRA', portion: 'WHOLE', quantity: 1 },
        { modifierId: 'white_onion', action: 'DOUBLE', portion: 'WHOLE', quantity: 1 },
      ],
    };
    const [line] = ticketLines(confirmedOrder([combo]), view);
    expect(line?.modifiers).toBe('NO BLACK OLIVES (right), XTRA Pepperoni, DBL DICED ONION');
  });

  it('keeps prices on untouched lines and drops them from a line the cashier changed since', () => {
    const order = confirmedOrder([sticks, pizza]);
    const cart = foldCart(order, [
      { type: 'LineChanged', lineId: 'l-2', line: { ...pizza, quantity: 2 } },
    ]);
    const queued: LocalOrder = { ...order, cart, queued: 1, nextExpectedRevision: 3 };
    const lines = ticketLines(queued, view);
    expect(lines[0]?.priced?.extendedCents).toBe(849);
    expect(lines[1]?.priced).toBeUndefined();
    expect(lines[1]).toMatchObject({ quantity: 2, name: 'Large Cheese Pizza' });
  });

  it('names lines from the menu for an order the hub has not seen, split pizzas included', () => {
    const order = startedLocally('o-local', { type: 'PICKUP' }, '2026-11-07T18:00:00.000Z');
    const cart = foldCart(order, [
      { type: 'LineAdded', line: sticks },
      {
        type: 'LineAdded',
        line: {
          lineId: 'l-3',
          itemId: 'pizza_cheese',
          variantId: 'large',
          quantity: 1,
          modifiers: [],
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
              {
                portion: 'RIGHT',
                itemId: 'pizza_cheese',
                modifiers: [
                  { modifierId: 'pepperoni', action: 'ADD', portion: 'RIGHT', quantity: 1 },
                ],
              },
            ],
          },
        },
      },
    ]);
    const lines = ticketLines({ ...order, cart, queued: 3 }, view);
    expect(lines.every((l) => l.priced === undefined)).toBe(true);
    expect(lines[0]?.name).toBe('Bread Sticks');
    expect(lines[1]?.name).toBe('Large Cheese Pizza · halves: Combination / Cheese Pizza');
    expect(lines[1]?.modifiers).toBe('Pepperoni (right)');
  });
});
