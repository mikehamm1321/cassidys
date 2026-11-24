import { expect, it } from 'vitest';
import type { DispatchOrder } from '@cassidys/contracts';
import { amount, number, promised } from '../src/format';

it('says what to collect only when the whole total is owed', () => {
  const order = (paymentStatus: DispatchOrder['paymentStatus']) =>
    ({ paymentStatus, totalCents: 2450 }) as DispatchOrder;
  expect(amount(order('UNPAID'))).toBe('Collect $24.50');
  expect(amount(order('PAID'))).toBe('Paid');
  expect(amount(order('COMPED'))).toBe('No charge');
  for (const status of ['PARTIALLY_PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'] as const) {
    expect(amount(order(status))).toMatch(/: check with the shop what to collect$/);
    expect(amount(order(status))).not.toContain('$');
  }
});
it('writes a thousands comma, like every other screen', () => {
  expect(amount({ paymentStatus: 'UNPAID', totalCents: 120450 } as DispatchOrder)).toBe(
    'Collect $1,204.50',
  );
});

/** Source text of every file in src, so a second formatter cannot slip in unseen. */
const sources = () =>
  Object.entries(
    import.meta.glob<string>('../src/*.{ts,tsx}', {
      query: '?raw',
      import: 'default',
      eager: true,
    }),
  ).map(([name, text]) => ({ name, text }));
it('has no money or phone formatter of its own: it uses @cassidys/domain', () => {
  for (const { name, text } of sources()) {
    expect(text, `${name} formats money itself`).not.toMatch(/toFixed\(2\)/);
    expect(text, `${name} builds a $ amount by hand`).not.toMatch(
      /`-?\$\$?\{[^}]*(\/ ?100|% ?100)/,
    );
    expect(text, `${name} pads cents by hand`).not.toMatch(/padStart\(2, '0'\)/);
    expect(text, `${name} writes its own phone format`).not.toMatch(/\(\\d\{3\}\)\(\\d\{3\}\)/);
  }
});

// R-90: an order without a number was "Order 3f9a2c" (six letters of its id).
it('names an order as the shop does: its number, else when it is promised and who it is for', () => {
  const order = (over: Partial<DispatchOrder>) =>
    ({
      id: '019a4b2c-0000-7000-8000-0000003f9a2c',
      displayNumber: null,
      promisedAt: '2026-11-22T02:00:00.000Z',
      customer: { name: 'Dana' },
      ...over,
    }) as DispatchOrder;
  expect(number(order({ displayNumber: 6 }))).toBe('#6');
  expect(number(order({}))).toMatch(/^[A-Z][a-z]{2} \d{1,2}:\d{2} [AP]M · Dana$/);
  expect(number(order({}))).not.toContain('3f9a2c');
  expect(number(order({ promisedAt: null, customer: null }))).toBe('Order without a number');
});
// Walk-through 2026-11-23: the phone showed "Promised 11/23/2026, 4:08:07 AM".
it('says when a delivery is promised as a clock time: no seconds, no date in numbers', () => {
  const now = new Date('2026-11-22T01:10:00.000Z');
  const line = promised({ promisedAt: '2026-11-22T02:08:07.000Z' } as DispatchOrder, now);
  expect(line).toMatch(/^Promised \d{1,2}:\d{2} [AP]M$/);
  // Another day: the day is named.
  const later = promised({ promisedAt: '2026-11-25T02:08:07.000Z' } as DispatchOrder, now);
  expect(later).toMatch(/^Promised [A-Z][a-z]{2} \d{1,2}:\d{2} [AP]M$/);
  expect(promised({ promisedAt: null } as DispatchOrder, now)).toBeUndefined();
});
