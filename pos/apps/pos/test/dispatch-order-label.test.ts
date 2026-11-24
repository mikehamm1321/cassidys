import { expect, it } from 'vitest';
import type { DispatchOrder } from '@cassidys/contracts';
import { dispatchOrderLabel } from '../src/dispatch/orderLabel';

/**
 * R-90: the dispatch board and its assignment panel named an order without a number by six
 * letters of its id. They say what the terminal's order screens say (board/orderName.ts).
 */
const order = (over: Partial<DispatchOrder>) =>
  ({
    id: '019a4b2c-0000-7000-8000-0000003f9a2c',
    displayNumber: null,
    promisedAt: '2026-11-22T02:00:00.000Z',
    customer: { name: 'Dana' },
    ...over,
  }) as DispatchOrder;

it('is the number when there is one', () => {
  expect(dispatchOrderLabel(order({ displayNumber: 13 }))).toBe('#13');
});

it('without a number: when it is promised and who it is for, in the shop`s time zone', () => {
  expect(dispatchOrderLabel(order({}), 'America/Los_Angeles')).toBe('Sat 6:00 PM · Dana');
  expect(dispatchOrderLabel(order({ promisedAt: null, customer: null }))).toBe(
    'Order without a number',
  );
});

it('no dispatch screen builds a name from the order`s id any more', () => {
  const sources = import.meta.glob<string>('../src/dispatch/*.{ts,tsx}', {
    query: '?raw',
    import: 'default',
    eager: true,
  });
  expect(Object.keys(sources).length).toBeGreaterThan(3);
  for (const [name, text] of Object.entries(sources))
    expect(text, `${name} names an order by its id`).not.toMatch(/id\.slice\(-6\)/);
});
