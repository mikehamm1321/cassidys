import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PricedOrderSnapshot } from '@cassidys/contracts';
import { cleanup, render, screen, within } from '@testing-library/react';
import { addressLine, Ticket } from '../src/order/Ticket';
import { rowsBelow } from '../src/order/useRowsBelow';
import { localFromSnapshot } from '../src/sync/localOrder';
import type { TicketLineView } from '../src/order/ticketView';
import { draftSnapshot } from './fake-hub';

/**
 * D-5 (interface review 2026-11; owner 2026-11-23): a long name and a three-line address
 * took about 230 px of the ticket, so a 12-line order showed one item, and nothing said
 * that more lines were under the last one in view.
 */
const noop = () => undefined;
const view = (n: number): TicketLineView => ({
  lineId: `l-${String(n)}`,
  quantity: 1,
  name: `Item ${String(n)}`,
  modifiers: '',
  priced: undefined,
});
const ADDRESS = {
  id: '00000000-0000-7000-8000-00000000a001',
  label: 'Home',
  line1: '1234 Synthetic Boulevard',
  line2: 'Apt 12',
  city: 'Exampleville',
  region: 'CA',
  postalCode: '90000',
  country: 'US',
  instructions: 'Gate code 0000, blue door at the back',
  primary: true,
};

const PHONE = { id: '00000000-0000-7000-8000-00000000b001', number: '+15555550100' };

function show(lines: TicketLineView[], withCustomer = true) {
  const snapshot = draftSnapshot({ type: 'DELIVERY' }, 2) as unknown as PricedOrderSnapshot;
  const order = localFromSnapshot(
    withCustomer
      ? ({
          ...snapshot,
          customer: {
            id: '00000000-0000-7000-8000-00000000c001',
            name: 'Synthetic Guest With A Long Name',
            phone: { ...PHONE },
            address: ADDRESS,
            flags: [],
          },
        } as unknown as PricedOrderSnapshot)
      : snapshot,
  );
  render(
    <Ticket
      order={order}
      lines={lines}
      busy={false}
      sent={false}
      onLine={noop}
      onToggleComplimentary={noop}
      onNote={noop}
      onCustomer={noop}
      onHistory={noop}
      onSend={noop}
      onDone={noop}
      onDiscard={noop}
      onCancelOrder={noop}
    />,
  );
  return within(screen.getByRole('complementary', { name: 'Ticket' }));
}

/** What the browser would measure: the list's foot at `viewBottom`, each row `rowHeight` tall. */
function measure(viewBottom: number, rowHeight: number) {
  const rect = (top: number, bottom: number) =>
    ({
      top,
      bottom,
      left: 0,
      right: 300,
      width: 300,
      height: bottom - top,
      x: 0,
      y: top,
    }) as DOMRect;
  const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    if (this.classList.contains('pos-ticket-body')) return rect(100, viewBottom);
    const list = this.parentElement;
    if (list?.classList.contains('pos-ticket-lines')) {
      const at = [...list.children].indexOf(this);
      return rect(100 + at * rowHeight, 100 + (at + 1) * rowHeight);
    }
    return rect(0, 0);
  });
  return () => {
    spy.mockRestore();
  };
}

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup();
  restore?.();
  restore = undefined;
});

describe('the ticket reads at a glance (D-5)', () => {
  it('counts the rows whose foot is under the foot of the list', () => {
    expect(rowsBelow([160, 220, 280], 400)).toBe(0);
    // The third row is cut in half: it counts.
    expect(rowsBelow([160, 220, 280], 250)).toBe(1);
    expect(rowsBelow([160, 220, 280], 100)).toBe(3);
    // A pixel of rounding is not a hidden row.
    expect(rowsBelow([401], 400)).toBe(0);
    expect(rowsBelow([], 400)).toBe(0);
  });

  it('says how many lines are below when the list is longer than its room', () => {
    restore = measure(400, 60);
    const ticket = show(Array.from({ length: 12 }, (_, n) => view(n + 1)));
    // Rows end at 160, 220, 280, 340, 400: five in view, seven below.
    expect(ticket.getByText('7 more below')).toBeTruthy();
  });

  // 2026-11-23, on a second computer at home: the order screen crashed three times
  // ("Maximum update depth exceeded" in Ticket). At that window size the "more below" line
  // itself moved the last row across the edge, so the count went 1, 0, 1, 0 without end.
  it('does not chase its own "more below" line when that line moves a row across the edge', () => {
    const rect = (top: number, bottom: number) =>
      ({
        top,
        bottom,
        left: 0,
        right: 300,
        width: 300,
        height: bottom - top,
        x: 0,
        y: top,
      }) as DOMRect;
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains('pos-ticket-body')) return rect(100, 400);
      const list = this.parentElement;
      if (list?.classList.contains('pos-ticket-lines')) {
        const at = [...list.children].indexOf(this);
        // With the line showing, the rows sit 10 px higher: the last one then fits.
        const lift = document.querySelector('.pos-ticket-more') === null ? 0 : 10;
        return rect(100 + at * 61 - lift, 100 + (at + 1) * 61 - lift);
      }
      return rect(0, 0);
    });
    restore = () => {
      spy.mockRestore();
    };
    // Five rows of 61: the last ends at 405 without the line (one below) and 395 with it (none).
    const ticket = show(Array.from({ length: 5 }, (_, n) => view(n + 1)));
    // It settled, with every line still on the ticket, instead of crashing the screen.
    expect(ticket.getAllByRole('listitem').length).toBeGreaterThanOrEqual(5);
    expect(ticket.getByText('1 more below')).toBeTruthy();
  });

  it('says nothing when every line is in view', () => {
    restore = measure(400, 60);
    const ticket = show([view(1), view(2), view(3)]);
    expect(ticket.queryByText(/more below/)).toBeNull();
  });

  it('writes the address as one line', () => {
    expect(addressLine(ADDRESS)).toBe('1234 Synthetic Boulevard Apt 12, Exampleville, CA 90000');
    expect(addressLine({ ...ADDRESS, line2: '' })).toBe(
      '1234 Synthetic Boulevard, Exampleville, CA 90000',
    );
  });

  it('shows the customer in a few lines: name beside Order history, one line of address', () => {
    const ticket = show([view(1)]);
    const name = ticket.getByRole('button', { name: 'Customer: Synthetic Guest With A Long Name' });
    const history = ticket.getByRole('button', { name: 'Order history' });
    // The two buttons share one row.
    expect(name.parentElement).toBe(history.parentElement);
    // The whole name is in the button, held to two lines by the stylesheet.
    expect(name.textContent).toBe('Synthetic Guest With A Long Name');
    expect(name.parentElement?.className).toBe('pos-ticket-customer-row');
    const address = ticket.getByText('1234 Synthetic Boulevard Apt 12, Exampleville, CA 90000');
    expect(address.className).toBe('pos-ticket-customer-line');
    // Cut with "…" on the screen, whole for a pointer or a screen reader.
    expect(address.getAttribute('title')).toBe(address.textContent);
    expect(ticket.getByText('Gate code 0000, blue door at the back').className).toBe(
      'pos-ticket-customer-line',
    );
    expect(ticket.getByText('(555) 555-0100')).toBeTruthy();
  });

  // Q-94: a customer typed while the hub was away takes the place of the one shown before.
  it('shows a typed customer as typed, and none of the earlier customer`s details under it', () => {
    const snapshot = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as PricedOrderSnapshot;
    const order = {
      ...localFromSnapshot({
        ...snapshot,
        customer: {
          customerId: '00000000-0000-7000-8000-00000000c001',
          customerVersion: 1,
          name: 'Earlier Customer',
          phone: { ...PHONE },
          address: ADDRESS,
          flags: [],
        },
      } as unknown as PricedOrderSnapshot),
      queued: 1,
      customerSelectionPending: true,
      typedCustomer: { name: 'Riley Example', phone: '(831) 555-0177' },
    };
    render(
      <Ticket
        order={order}
        lines={[view(1)]}
        busy={false}
        sent={false}
        onLine={noop}
        onToggleComplimentary={noop}
        onNote={noop}
        onCustomer={noop}
        onSend={noop}
        onDone={noop}
        onDiscard={noop}
        onCancelOrder={noop}
      />,
    );
    const ticket = within(screen.getByRole('complementary', { name: 'Ticket' }));
    // In the words on the button too, not only in its spoken name.
    expect(ticket.getByRole('button', { name: 'Customer: Riley Example' }).textContent).toBe(
      'Riley Example',
    );
    expect(ticket.getByText(/\(831\) 555-0177 · typed/)).toBeTruthy();
    expect(ticket.getByText('Customer change waiting for the hub')).toBeTruthy();
    expect(ticket.queryByText(/Synthetic Boulevard/)).toBeNull();
    expect(ticket.queryByText('(555) 555-0100')).toBeNull();
  });
});
