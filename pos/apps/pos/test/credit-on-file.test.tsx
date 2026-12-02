import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { DOWN, draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * ADR-0019, "so it is not forgotten": where the order's customer is shown on the ticket, one
 * short line says what credit is on their file. Read once when the customer is attached and
 * again after credit is given in their file; nothing when the hub does not answer.
 */
const menu = cassidysMenu('loc_hub');
const CUSTOMER = '019a4b2c-0000-7000-8000-000000000101';
const CREDITS = `/v1/customers/${CUSTOMER}/credits`;
const OVERRIDE_ID = '019a4b2c-0000-7000-8000-00000000f001';
const LARGE: CartLine = {
  lineId: 'lg',
  itemId: 'pizza_cheese',
  variantId: 'large',
  quantity: 1,
  modifiers: [],
};

function orderFor(customer: boolean): LocalOrder {
  const base = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot;
  const priced = [pricedLine(menu, LARGE, 2189)];
  return localFromSnapshot({
    ...base,
    cart: { ...base.cart, lines: [LARGE] },
    ...(customer
      ? { customer: { customerId: CUSTOMER, customerVersion: 1, name: 'Dana R.', flags: [] } }
      : {}),
    quote: {
      ...QuoteOkSchema.parse(base.quote),
      lines: priced,
      subtotalCents: 2189,
      totalCents: 2189,
    },
  });
}
const credits = (balanceCents: number) => ({
  status: 200,
  body: { customerId: CUSTOMER, balanceCents, entries: [], maxGrantCents: 10_000 },
});

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderEntry(
  order: LocalOrder,
  props: { hubAway?: boolean; canPayByCard?: boolean; canRecordPayment?: boolean } = {},
) {
  const client = createOrderClient(memoryOutbox());
  const ui = () => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        sp1
        customerAccess={{ employeeId: 'e-owner', deviceId: 'd-test', canEdit: true }}
        onOrderChanged={vi.fn()}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...props}
      />
    </ToastProvider>
  );
  const result = render(ui());
  return {
    rerender: () => {
      result.rerender(ui());
    },
  };
}
const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));

describe('"Credit on file" under the order’s customer', () => {
  it('one line in the customer block, read once, not on every render', async () => {
    hub.on('GET', CREDITS, credits(1200)).install();
    const view = renderEntry(orderFor(true));
    const note = await ticket().findByText('Credit on file: $12.00');
    expect(note.className).toContain('pos-ticket-customer-line');
    expect(note.closest('.pos-ticket-customer')).not.toBeNull();
    // Text only: no new control in the block.
    expect(note.closest('button')).toBeNull();
    view.rerender();
    view.rerender();
    expect(hub.callsTo('GET', CREDITS)).toHaveLength(1);
  });

  it('nothing when the file holds no credit', async () => {
    hub.on('GET', CREDITS, credits(0)).install();
    renderEntry(orderFor(true));
    await waitFor(() => {
      expect(hub.callsTo('GET', CREDITS)).toHaveLength(1);
    });
    expect(ticket().queryByText(/Credit on file/)).toBeNull();
  });

  it('no customer: no read and no line', () => {
    hub.on('GET', CREDITS, credits(1200)).install();
    renderEntry(orderFor(false));
    expect(hub.callsTo('GET', CREDITS)).toHaveLength(0);
    expect(ticket().queryByText(/Credit on file/)).toBeNull();
  });

  it('the hub does not answer, or is known to be away: no line', async () => {
    hub.on('GET', CREDITS, DOWN).install();
    renderEntry(orderFor(true));
    await waitFor(() => {
      expect(hub.callsTo('GET', CREDITS)).toHaveLength(1);
    });
    expect(ticket().queryByText(/Credit on file/)).toBeNull();
  });

  it('with the shell’s hub-away flag the line is not shown', async () => {
    hub.on('GET', CREDITS, credits(1200)).install();
    renderEntry(orderFor(true), { hubAway: true });
    await waitFor(() => {
      expect(hub.callsTo('GET', CREDITS)).toHaveLength(1);
    });
    expect(ticket().queryByText(/Credit on file/)).toBeNull();
  });

  it('is read again after credit is given in the customer’s file', async () => {
    let balance = 0;
    hub
      .on('GET', CREDITS, () => credits(balance))
      .on('GET', `/v1/customers/${CUSTOMER}`, {
        status: 200,
        body: {
          id: CUSTOMER,
          locationId: '019a4b2c-0000-7000-8000-000000000104',
          version: 1,
          createdAt: '2026-11-08T08:00:00Z',
          updatedAt: '2026-11-08T08:00:00Z',
          details: { name: 'Dana R.', notes: '', flags: [], phones: [], addresses: [] },
        },
      })
      .on('POST', CREDITS, (call) => {
        const body = call.body as { cents: number; overrideId?: string };
        if (body.overrideId !== OVERRIDE_ID)
          return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
            details: {
              permission: 'CUSTOMER_CREDIT',
              overridable: true,
              challenge: 'c'.repeat(64),
            },
          });
        balance += body.cents;
        return { status: 201, body: { entryId: OVERRIDE_ID, balanceCents: balance } };
      })
      .on('POST', '/v1/auth/override', {
        status: 201,
        body: {
          overrideId: OVERRIDE_ID,
          approvedBy: { id: 'e-mgr', displayName: 'Riley', roleId: 'MANAGER' },
          permission: 'CUSTOMER_CREDIT',
          expiresAt: '2026-11-24T19:01:30.000Z',
        },
      })
      .install();
    renderEntry(orderFor(true));
    await waitFor(() => {
      expect(hub.callsTo('GET', CREDITS)).toHaveLength(1);
    });
    expect(ticket().queryByText(/Credit on file/)).toBeNull();
    fireEvent.click(ticket().getByRole('button', { name: 'Customer: Dana R.' }));
    const sheet = await screen.findByRole('dialog', { name: 'Customer' });
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Add credit' }));
    const add = screen.getByRole('dialog', { name: 'Add credit' });
    const pad = within(add)
      .getAllByRole('group')
      .find((g) => g.className.includes('ui-numpad'));
    if (pad === undefined) throw new Error('no pad');
    for (const d of '1200') fireEvent.click(within(pad).getByRole('button', { name: d }));
    fireEvent.click(within(add).getByRole('button', { name: 'Wrong order' }));
    fireEvent.click(within(add).getByRole('button', { name: 'Continue' }));
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    const pin = await within(approval).findByRole('group', { name: 'Manager PIN' });
    for (const d of '2468') fireEvent.click(within(pin).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    expect(await ticket().findByText('Credit on file: $12.00')).toBeTruthy();
  });
  it('is read again after a cancel: the hub put the credit that paid for the order back', async () => {
    // Browser check, 2026-11-24: the line kept the balance from before the cancel.
    localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
    sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
    const base = orderFor(true).snapshot;
    if (base === undefined) throw new Error('no snapshot');
    const sent: OrderSnapshot = {
      ...base,
      fulfillmentStatus: 'IN_PRODUCTION',
      paymentStatus: 'PARTIALLY_PAID',
      displayNumber: 5,
    };
    const cancelled = { ...sent, revision: sent.revision + 1, fulfillmentStatus: 'CANCELLED' };
    let balance = 200;
    hub
      .on('GET', CREDITS, () => credits(balance))
      .on('POST', `/v1/orders/${ORDER_ID}/cancel`, () => {
        // The hub takes back the $10.00 paid by credit as part of the cancel.
        balance += 1000;
        return { status: 200, body: cancelled };
      })
      .on('GET', `/v1/orders/${ORDER_ID}`, { status: 200, body: cancelled })
      .on('GET', `/v1/orders/${ORDER_ID}/tenders`, {
        status: 200,
        body: { payments: [], dueCents: 0, orderRevision: cancelled.revision },
      })
      .install();
    renderEntry(localFromSnapshot(sent), { canPayByCard: false, canRecordPayment: true });
    expect(await ticket().findByText('Credit on file: $2.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
    const reasons = await screen.findByRole('dialog', { name: /Cancel order #5/ });
    fireEvent.click(within(reasons).getByRole('button', { name: 'Duplicate order' }));
    fireEvent.click(within(reasons).getByRole('button', { name: 'Cancel order' }));
    expect(await ticket().findByText('Credit on file: $12.00')).toBeTruthy();
    localStorage.clear();
    sessionStorage.clear();
  });
});
