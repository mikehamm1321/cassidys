import { afterEach, describe, expect, it } from 'vitest';
import type { PricedOrderSnapshot } from '@cassidys/contracts';
import { cleanup, render, screen, within } from '@testing-library/react';
import { Ticket } from '../src/order/Ticket';
import type { TicketLineView } from '../src/order/ticketView';
import { localFromSnapshot } from '../src/sync/localOrder';
import { draftSnapshot } from './fake-hub';

/**
 * Owner, 2026-11-23, on a real delivery (10 wings, a Combo Sandwich, an Extra Large
 * Combination; $68.37, fee $7.00): "Remove the Free ranch notes" from the order screen, and
 * "Within 2 miles of the shop" should not be on it either. The ticket's totals no longer list
 * free items or offer "No ranch"; the hub still knows what the order earns and what was
 * declined (the driver's receipt and the counter list read it from the quote).
 */
const noop = () => undefined;
const lines: TicketLineView[] = [
  { lineId: 'w', quantity: 1, name: 'Buffalo Wings, 10 pc', modifiers: '', priced: undefined },
  { lineId: 'c', quantity: 1, name: 'Extra Large Combination', modifiers: '', priced: undefined },
];

/** The hub's snapshot of that order: the numbers are the hub's, the ticket only shows them. */
function show(complimentary: { quantity: number; declined: boolean }) {
  const base = draftSnapshot({ type: 'DELIVERY' }, 2);
  const snapshot = {
    ...base,
    cart: {
      ...base.cart,
      declinedComplimentary: complimentary.declined ? ['ranch'] : [],
    },
    quote: {
      ...base.quote,
      fees: [
        {
          kind: 'DELIVERY',
          label: 'Delivery fee',
          cents: 700,
          taxable: true,
          taxCategoryId: 'prepared_food',
        },
      ],
      complimentary: [
        {
          ruleId: 'ranch',
          label: 'Ranch',
          quantity: complimentary.quantity,
          declined: complimentary.declined,
          reasons: ['2 with Regular Buffalo Wings, 10 pc'],
        },
      ],
      subtotalCents: 6837,
      feeCents: 700,
      taxCents: 735,
      totalCents: 8272,
    },
  } as unknown as PricedOrderSnapshot;
  render(
    <Ticket
      order={localFromSnapshot(snapshot)}
      lines={lines}
      busy={false}
      sent={false}
      onLine={noop}
      onNote={noop}
      onSend={noop}
      onDone={noop}
      onDiscard={noop}
      onCancelOrder={noop}
    />,
  );
  return within(screen.getByRole('complementary', { name: 'Ticket' }));
}

afterEach(cleanup);

describe('the order screen’s ticket and free items (owner, 2026-11-23)', () => {
  it('shows no "Free: N × Ranch" row and no "No ranch" button for what the order earns', () => {
    const ticket = show({ quantity: 2, declined: false });
    expect(ticket.queryByText(/Free:/)).toBeNull();
    expect(ticket.queryByText(/Ranch/i)).toBeNull();
    expect(ticket.queryByRole('button', { name: /ranch/i })).toBeNull();
    expect(ticket.queryByRole('button', { name: 'Add back' })).toBeNull();
  });

  it('an order that already declined shows nothing either: it stays declined on the hub', () => {
    const ticket = show({ quantity: 0, declined: true });
    expect(ticket.queryByText(/ranch/i)).toBeNull();
    expect(ticket.queryByRole('button', { name: 'Add back' })).toBeNull();
    expect(ticket.queryByRole('button', { name: /ranch/i })).toBeNull();
  });

  it('the totals are the hub’s, and the fee line reads "Delivery fee" and its amount', () => {
    const ticket = show({ quantity: 2, declined: false });
    const rows = [...document.querySelectorAll('.pos-ticket-totals .pos-ticket-row')].map((row) =>
      row.textContent.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toEqual(['Subtotal$68.37', 'Delivery fee$7.00', 'Tax$7.35', 'Total$82.72']);
    expect(ticket.queryByText(/Within 2 miles/)).toBeNull();
  });
});
