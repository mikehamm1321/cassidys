import { expect, it } from 'vitest';
import type { DispatchOrder } from '@cassidys/contracts';
import { amount } from '../src/format';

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
