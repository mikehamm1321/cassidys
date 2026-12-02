import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { KitchenTicket } from '@cassidys/contracts';
import { Ticket } from '../src/Ticket';

/**
 * Owner 2026-11-24, about free ranch: "Remove from everything except the delivery receipts".
 * The kitchen screens showed "N × Ranch (free with the order)" under a ticket's food. The hub
 * no longer puts free items on a kitchen order; a ticket stored before that, or one from a
 * hub not yet updated, may still carry some, and the screen shows none of them.
 */
const now = Date.parse('2026-11-24T20:00:00.000Z');
const base: KitchenTicket = {
  id: '00000000-0000-7000-8000-000000000002',
  orderId: '00000000-0000-7000-8000-000000000003',
  stationId: '00000000-0000-7000-8000-000000000001',
  revision: 2,
  version: 1,
  kind: 'ORIGINAL',
  status: 'QUEUED',
  firedAt: new Date(now - 60_000).toISOString(),
  promisedAt: null,
  completedAt: null,
  order: {
    displayNumber: 42,
    fulfillment: { type: 'PICKUP' },
    lines: [
      {
        lineId: 'w',
        quantity: 1,
        kitchen: {
          name: 'Buffalo Wings, 10 pc',
          modifiers: [{ label: 'Regular (sauced)', portion: 'WHOLE', action: 'ADD' }],
        },
      },
    ],
    complimentary: [{ ruleId: 'ranch', label: 'Ranch', quantity: 2, declined: false }],
  },
  changes: [],
};
const show = (ticket: KitchenTicket) =>
  render(
    <Ticket
      ticket={ticket}
      now={now}
      selected={false}
      disabled={false}
      allowed
      select={() => undefined}
      action={() => undefined}
    />,
  );
const details = () => screen.getByRole('region', { name: 'Ticket details #42' });

afterEach(() => {
  cleanup();
});

describe('a kitchen screen ticket shows no free item', () => {
  it.each(['PICKUP', 'DINE_IN', 'DELIVERY', 'CATERING'] as const)(
    'a %s order that earns 2 ranch: the food and its options, nothing about ranch',
    (type) => {
      show({ ...base, order: { ...base.order, fulfillment: { type } } });
      expect(screen.getByRole('heading', { name: '1 × Buffalo Wings, 10 pc' })).toBeTruthy();
      expect(screen.getByText('Regular (sauced)')).toBeTruthy();
      expect(details().textContent).not.toMatch(/ranch|free|complimentary/i);
    },
  );

  it('a declined one is not shown either (no "NO 0 × Ranch")', () => {
    show({
      ...base,
      order: {
        ...base.order,
        complimentary: [{ ruleId: 'ranch', label: 'Ranch', quantity: 0, declined: true }],
      },
    });
    expect(details().textContent).not.toMatch(/ranch|free|NO 0/i);
  });

  it('reads the same as a ticket whose order earns nothing', () => {
    show(base);
    const withFree = details().textContent;
    cleanup();
    show({ ...base, order: { ...base.order, complimentary: [] } });
    expect(details().textContent).toBe(withFree);
  });

  it('a changed ticket with no changed line does not say free items changed', () => {
    show({
      ...base,
      kind: 'MODIFIED',
      order: { ...base.order, fulfillment: { type: 'PICKUP', note: 'Ring the bell' } },
    });
    const changes = screen.getByRole('region', { name: 'Changes' });
    expect(changes.textContent).toBe(
      'ChangesNote or order details changed. Check current instructions below.',
    );
    expect(details().textContent).not.toMatch(/ranch|free|complimentary/i);
    expect(screen.getByText('Ring the bell')).toBeTruthy();
  });

  it('a ticket left with no food for this station still says so, with no free item under it', () => {
    show({ ...base, kind: 'MODIFIED', order: { ...base.order, lines: [] } });
    expect(screen.getByText('No items remain for this station.')).toBeTruthy();
    expect(details().textContent).not.toMatch(/ranch|free with/i);
  });
});
