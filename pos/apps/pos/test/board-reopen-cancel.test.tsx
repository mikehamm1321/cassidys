import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { FakeHub, draftSnapshot, envelope, pricedLine } from './fake-hub';

/**
 * Q-81 (owner, 2026-11-22): a ticket that has left or is completed can be re-opened and
 * cancelled with a manager's PIN. The board offers it on the order sheet; the payment record
 * opens next so the money given back is recorded.
 */
const menu = cassidysMenu('loc_hub');
const ID = '019a4b2c-0000-7000-8000-0000000000d9';
const CANCEL = `/v1/orders/${ID}/cancel-after-sale`;

function summary(over: Partial<OrderSummary>): OrderSummary {
  return {
    id: ID,
    revision: 5,
    channel: 'COUNTER',
    fulfillmentStatus: 'COMPLETED',
    paymentStatus: 'PAID',
    displayNumber: 41,
    businessDate: '2026-11-07',
    createdAt: '2026-11-07T18:00:00.000Z',
    updatedAt: '2026-11-07T18:05:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 932,
    lineCount: 1,
    ...over,
  };
}

function snapshotFor(s: OrderSummary): OrderSnapshot {
  const base = draftSnapshot({ type: s.fulfillmentType }, s.revision) as unknown as OrderSnapshot;
  const line = {
    lineId: 'l-1',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  return {
    ...base,
    id: s.id,
    revision: s.revision,
    fulfillmentStatus: s.fulfillmentStatus,
    paymentStatus: s.paymentStatus,
    displayNumber: s.displayNumber,
    cart: { ...base.cart, lines: [line] },
    quote: {
      ...base.quote,
      lines: [pricedLine(menu, line, 849)],
      subtotalCents: 849,
      taxCents: 83,
      totalCents: 932,
    },
  };
}

const TENDERS = {
  payments: [
    {
      paymentId: '019a4b2c-0000-7000-8000-0000000000c1',
      tender: 'CASH',
      amountCents: 932,
      recordedAt: '2026-11-07T18:04:00.000Z',
      recordedBy: 'Sam',
      undone: false,
      canUndo: true,
      refunds: [],
      refundedCents: 0,
      canRefund: false,
    },
  ],
  dueCents: 0,
  orderRevision: 6,
};

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function mount(
  order: OrderSummary,
  props: { canSeePayments?: boolean } = { canSeePayments: true },
) {
  const snapshot = snapshotFor(order);
  const cancelled = {
    ...snapshot,
    revision: snapshot.revision + 1,
    fulfillmentStatus: 'CANCELLED',
  };
  let current: OrderSnapshot = snapshot;
  hub
    .on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [order] } }))
    .on('GET', `/v1/orders/${ID}`, () => ({ status: 200, body: current }))
    .on('GET', `/v1/orders/${ID}/tenders`, { status: 200, body: TENDERS })
    .install();
  render(
    <ToastProvider>
      <OrdersBoard
        refreshKey={0}
        initialFilter="ALL"
        onOpenOrder={vi.fn()}
        onBack={vi.fn()}
        {...props}
      />
    </ToastProvider>,
  );
  return {
    cancelled,
    becomeCancelled: () => {
      current = cancelled as OrderSnapshot;
    },
  };
}

async function openOrder() {
  fireEvent.click(await screen.findByRole('button', { name: /#41/ }));
  return screen.findByRole('dialog', { name: /Order #41/ });
}

async function chooseReason(reason: string) {
  const sheet = await screen.findByRole('dialog', {
    name: 'Cancel order #41 after it was finished?',
  });
  fireEvent.click(within(sheet).getByRole('button', { name: reason }));
  fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel order' }));
}

describe('cancel an order after it left or was finished (Q-81)', () => {
  it('asks the reason and a manager PIN, cancels, then opens the payment record', async () => {
    const challenge = 'c'.repeat(64);
    const world = mount(summary({}));
    hub
      .on('POST', CANCEL, (call) => {
        if ((call.body as { overrideId?: string }).overrideId !== 'ov-1')
          return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
            details: { permission: 'ORDER_CANCEL', overridable: true, challenge },
          });
        world.becomeCancelled();
        return { status: 200, body: world.cancelled };
      })
      .on('POST', '/v1/auth/override', {
        status: 201,
        body: {
          overrideId: 'ov-1',
          approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
          permission: 'ORDER_CANCEL',
          expiresAt: '2026-11-07T18:20:00.000Z',
        },
      });
    const sheet = await openOrder();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Cancel order (manager)' }));
    await chooseReason('Customer complaint');
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    expect(within(approval).getByText(/order #41.*Customer complaint/)).toBeTruthy();
    for (const d of '2222') fireEvent.click(within(approval).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    // The money given back is recorded next.
    const record = await screen.findByRole('dialog', { name: 'Payment record · order #41' });
    expect(await within(record).findByRole('button', { name: 'Undo this payment' })).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/auth/override')[0]?.body).toMatchObject({
      permission: 'ORDER_CANCEL',
      challenge,
    });
    const [first, second] = hub.callsTo('POST', CANCEL);
    expect(first?.body).toEqual({ expectedRevision: 5, reason: 'Customer complaint' });
    expect(second?.body).toEqual({
      expectedRevision: 5,
      reason: 'Customer complaint',
      overrideId: 'ov-1',
    });
  });

  it('says plainly why the hub refused, and changes nothing on the screen', async () => {
    mount(summary({ fulfillmentType: 'DELIVERY', fulfillmentStatus: 'DELIVERED' }));
    hub.on(
      'POST',
      CANCEL,
      envelope(
        409,
        'ORDER_HOLDS_DRIVER_CASH',
        'A driver collected cash on this order and has not been cashed out yet. Cash the driver out first, then cancel the order and give the money back from the drawer.',
      ),
    );
    const sheet = await openOrder();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Cancel order (manager)' }));
    await chooseReason('Wrong order');
    expect(await screen.findByText(/has not been cashed out yet/)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /Payment record/ })).toBeNull();
    expect(screen.queryByRole('dialog', { name: /Manager approval needed/ })).toBeNull();
  });

  it('a manager`s own session cancels an unpaid picked-up order; nothing to give back', async () => {
    const world = mount(summary({ fulfillmentStatus: 'PICKED_UP', paymentStatus: 'UNPAID' }));
    hub.on('POST', CANCEL, () => {
      world.becomeCancelled();
      return { status: 200, body: world.cancelled };
    });
    const sheet = await openOrder();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Cancel order (manager)' }));
    await chooseReason('Entered by mistake');
    expect(await screen.findByText('Order #41 cancelled')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /Payment record/ })).toBeNull();
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(1);
  });

  it('is offered only once the food left, and never on a cancelled order', async () => {
    for (const status of ['READY', 'IN_PRODUCTION', 'CANCELLED'] as const) {
      hub = new FakeHub();
      mount(summary({ fulfillmentStatus: status }));
      const sheet = await openOrder();
      await waitFor(() => {
        expect(within(sheet).queryByText('Loading…')).toBeNull();
      });
      expect(within(sheet).queryByRole('button', { name: 'Cancel order (manager)' })).toBeNull();
      document.body.innerHTML = '';
    }
  });

  it('a cancelled order still holding money shows Payment, so the money given back can be recorded later', async () => {
    mount(summary({ fulfillmentStatus: 'CANCELLED', paymentStatus: 'PAID' }));
    const sheet = await openOrder();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Payment' }));
    expect(await screen.findByRole('dialog', { name: 'Payment record · order #41' })).toBeTruthy();
  });
});
