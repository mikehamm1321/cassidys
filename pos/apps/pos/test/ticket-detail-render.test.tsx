import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot } from '@cassidys/contracts';
import { Ticket } from '../src/order/Ticket';
import type { TicketLineView } from '../src/order/ticketView';
import { localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

const noop = () => undefined;

function ticket(lines: TicketLineView[]) {
  const order = localFromSnapshot(draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot);
  render(
    <Ticket
      order={order}
      lines={lines}
      busy={false}
      sent={false}
      onLine={noop}
      onToggleComplimentary={noop}
      onNote={noop}
      onSend={noop}
      onDone={noop}
      onDiscard={noop}
      onCancelOrder={noop}
    />,
  );
  return screen.getByRole('complementary', { name: 'Ticket' });
}

const base = { lineId: 'l-1', quantity: 1, name: 'Large Combination', priced: undefined };

describe('a pizza line on the ticket', () => {
  it('shows the recipe, minus and plus lines with the hub price, and the half headings', () => {
    const t = ticket([
      {
        ...base,
        modifiers: 'NO MUSHROOM',
        detail: [
          {
            heading: 'Left half: Combination',
            ingredients: ['Salami', 'Pepperoni'],
            changes: [{ sign: '-', text: 'Mushroom' }],
          },
          {
            heading: 'Right half: Italian Delight',
            ingredients: ['Sausage'],
            changes: [{ sign: '+', text: 'Bacon', cents: 310 }],
          },
          { heading: 'Whole pizza', ingredients: [], changes: [{ sign: '', text: 'Light Sauce' }] },
        ],
      },
    ]);
    expect(within(t).getByText('Left half: Combination')).toBeTruthy();
    expect(within(t).getByText('Salami, Pepperoni')).toBeTruthy();
    expect(within(t).getByText('- Mushroom')).toBeTruthy();
    expect(within(t).getByText('+ Bacon $3.10')).toBeTruthy();
    expect(within(t).getByText('Light Sauce')).toBeTruthy();
    expect(within(t).getByText('Whole pizza')).toBeTruthy();
    // The kitchen words are replaced, not shown twice.
    expect(within(t).queryByText('NO MUSHROOM')).toBeNull();
  });

  it('keeps the kitchen words for a line with no detail', () => {
    const t = ticket([{ ...base, name: 'Turkey Sandwich', modifiers: 'Wheat bread, no tomato' }]);
    expect(within(t).getByText('Wheat bread')).toBeTruthy();
    expect(within(t).getByText('no tomato')).toBeTruthy();
  });
});
