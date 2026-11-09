import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot } from '@cassidys/contracts';
import { Ticket } from '../src/order/Ticket';
import type { TicketLineView } from '../src/order/ticketView';
import { localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

const noop = () => undefined;
const line = (lineId: string, name: string): TicketLineView => ({
  lineId,
  quantity: 2,
  name,
  modifiers: 'XTRA Pepperoni',
  priced: undefined,
});

function ticket(lines: TicketLineView[], draft: TicketLineView) {
  const order = localFromSnapshot(draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot);
  render(
    <Ticket
      order={order}
      lines={lines}
      draft={draft}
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

describe('the pizza being built on the ticket', () => {
  // Found by hand: editing a pizza showed the old line and a second copy below the fold.
  it('replaces the line being edited in place, not as a second copy at the bottom', () => {
    const t = ticket(
      [line('l-1', 'Large Combination'), line('l-2', 'Regular 2 Liter Soda')],
      line('l-1', 'Extra Large Combination'),
    );
    const rows = within(t).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute('aria-label')).toBe('Being changed: Extra Large Combination');
    expect(within(t).queryByText('Large Combination')).toBeNull();
  });

  it('scrolls the pizza being built into sight (a long ticket hid it below the fold)', () => {
    const scrolled: Element[] = [];
    // jsdom has no scrollIntoView: lend one for this test only.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      const t = ticket([line('l-1', 'Large Combination')], line('draft', 'Medium Cheese Pizza'));
      expect(scrolled).toEqual([within(t).getByLabelText('Being added: Medium Cheese Pizza')]);
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('adds a new pizza at the bottom', () => {
    const t = ticket([line('l-1', 'Large Combination')], line('draft', 'Medium Cheese Pizza'));
    const rows = within(t).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.getAttribute('aria-label')).toBe('Being added: Medium Cheese Pizza');
  });
});
