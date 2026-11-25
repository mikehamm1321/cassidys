import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  PricedOrderSnapshot as OrderSnapshot,
  OrderSummary,
  Permission,
} from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { FakeHub, draftSnapshot, envelope } from './fake-hub';

/**
 * Note 12 (owner, 2026-11-25): "it said 'ready' then 'picked up' but it needs to be simpler -
 * it should be complete ticket-cash/credit, amount, done then the ticket prints." On a pickup
 * or dine-in order the board's step buttons give way to one "Complete ticket".
 */
const ID = '019a4b2c-0000-7000-8000-0000000000f1';
const CASHIER: Permission[] = ['ORDER_CREATE', 'ORDER_EDIT', 'PAYMENT_RECORD', 'KITCHEN_BUMP'];
const COMPLETE = `/v1/tenders/complete-ticket`;
const TENDERS = `/v1/orders/${ID}/tenders`;

function summary(over: Partial<OrderSummary>): OrderSummary {
  return {
    id: ID,
    revision: 4,
    channel: 'COUNTER',
    fulfillmentStatus: 'READY',
    paymentStatus: 'UNPAID',
    displayNumber: 52,
    businessDate: '2026-11-25',
    createdAt: '2026-11-25T18:00:00.000Z',
    updatedAt: '2026-11-25T18:05:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 932,
    lineCount: 0,
    ...over,
  };
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function snapshotOf(order: OrderSummary): OrderSnapshot {
  const base = draftSnapshot(
    order.fulfillmentType === 'DINE_IN'
      ? { type: 'DINE_IN', tableNumber: '4' }
      : { type: order.fulfillmentType },
    order.revision,
  ) as unknown as OrderSnapshot;
  return {
    ...base,
    id: order.id,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    displayNumber: order.displayNumber,
  };
}

async function openAs(
  order: OrderSummary,
  opts: { permissions?: Permission[]; canSeePayments?: boolean; after?: OrderSnapshot } = {},
) {
  let reads = 0;
  const snapshot = snapshotOf(order);
  hub
    .on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [order] } }))
    .on('GET', `/v1/orders/${ID}`, () => {
      reads += 1;
      return { status: 200, body: reads > 1 && opts.after ? opts.after : snapshot };
    })
    .on('GET', TENDERS, () => ({
      status: 200,
      body: {
        payments: [],
        dueCents: order.totalCents,
        orderRevision: order.revision,
      },
    }));
  hub.install();
  render(
    <ToastProvider>
      <OrdersBoard
        refreshKey={0}
        initialFilter="ALL"
        onOpenOrder={vi.fn()}
        onBack={vi.fn()}
        permissions={opts.permissions ?? CASHIER}
        canSeePayments={opts.canSeePayments ?? true}
      />
    </ToastProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /#52/ }));
  const sheet = await screen.findByRole('dialog', { name: /Order #52/ });
  return within(sheet);
}

const STEP_NAMES = ['Ready', 'Picked up', 'Served', 'Complete'];

describe('Complete ticket on the Orders board (note 12)', () => {
  it('a pickup that is ready and unpaid: one Complete ticket, no Ready, Picked up or Complete', async () => {
    const sheet = await openAs(summary({}));
    expect(await sheet.findByRole('button', { name: 'Complete ticket' })).toBeTruthy();
    for (const name of STEP_NAMES) expect(sheet.queryByRole('button', { name })).toBeNull();
  });

  it('a dine-in in the kitchen: Complete ticket, no Served', async () => {
    const sheet = await openAs(
      summary({ fulfillmentType: 'DINE_IN', fulfillmentStatus: 'IN_PRODUCTION' }),
    );
    expect(await sheet.findByRole('button', { name: 'Complete ticket' })).toBeTruthy();
    for (const name of STEP_NAMES) expect(sheet.queryByRole('button', { name })).toBeNull();
  });

  it('Cash, amount, Done: one press posts the payment and the completion together', async () => {
    const done = {
      ...snapshotOf(summary({})),
      fulfillmentStatus: 'COMPLETED' as const,
      revision: 6,
    };
    hub.on('POST', COMPLETE, () => ({
      status: 201,
      body: {
        orderId: ID,
        orderRevision: 6,
        completed: true,
        remainingCents: 0,
        payment: {
          paymentId: '019a4b2c-0000-7000-8000-0000000000f2',
          orderId: ID,
          orderRevision: 5,
          tender: 'CASH',
          amountCents: 932,
          changeCents: 1068,
          remainingCents: 0,
        },
      },
    }));
    const sheet = await openAs(summary({}), { after: done });
    fireEvent.click(await sheet.findByRole('button', { name: 'Complete ticket' }));
    const pay = within(await screen.findByRole('dialog', { name: /Complete ticket/ }));
    fireEvent.click(await pay.findByRole('button', { name: /^Cash/ }));
    fireEvent.click(pay.getByRole('button', { name: '$20.00' }));
    fireEvent.click(pay.getByRole('button', { name: /^Done/ }));
    await waitFor(() => {
      expect(hub.callsTo('POST', COMPLETE)).toHaveLength(1);
    });
    const post = hub.callsTo('POST', COMPLETE)[0];
    expect(post?.body).toEqual({
      orderId: ID,
      expectedRevision: 4,
      payment: { tender: 'CASH', amountCents: 932, tenderedCents: 2000 },
    });
    expect(post?.headers['idempotency-key']).toBeTruthy();
    expect(await screen.findByText(/Change due \$10\.68/)).toBeTruthy();
    // Nothing else was sent: no separate payment, no step.
    expect(hub.calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([COMPLETE]);
  });

  it('Credit for part of it: the rest stays due on the sheet', async () => {
    hub.on('POST', COMPLETE, () => ({
      status: 201,
      body: {
        orderId: ID,
        orderRevision: 5,
        completed: false,
        remainingCents: 432,
        payment: {
          paymentId: '019a4b2c-0000-7000-8000-0000000000f3',
          orderId: ID,
          orderRevision: 5,
          tender: 'CREDIT',
          amountCents: 500,
          changeCents: 0,
          remainingCents: 432,
        },
      },
    }));
    const sheet = await openAs(summary({}));
    fireEvent.click(await sheet.findByRole('button', { name: 'Complete ticket' }));
    const pay = within(await screen.findByRole('dialog', { name: /Complete ticket/ }));
    fireEvent.click(await pay.findByRole('button', { name: /^Credit/ }));
    for (const digit of ['5', '0', '0']) fireEvent.click(pay.getByRole('button', { name: digit }));
    fireEvent.click(pay.getByRole('button', { name: /^Done/ }));
    await waitFor(() => {
      expect(hub.callsTo('POST', COMPLETE)).toHaveLength(1);
    });
    expect(hub.callsTo('POST', COMPLETE)[0]?.body).toEqual({
      orderId: ID,
      expectedRevision: 4,
      payment: { tender: 'CREDIT', amountCents: 500, dueCents: 932 },
    });
    expect(await screen.findByText(/Still due \$4\.32/)).toBeTruthy();
  });

  it('already paid: one tap completes, no sheet', async () => {
    hub.on('POST', COMPLETE, () => ({
      status: 201,
      body: { orderId: ID, orderRevision: 5, completed: true, remainingCents: 0 },
    }));
    const sheet = await openAs(summary({ paymentStatus: 'PAID', fulfillmentStatus: 'PICKED_UP' }));
    fireEvent.click(await sheet.findByRole('button', { name: 'Complete ticket' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', COMPLETE)).toHaveLength(1);
    });
    expect(hub.callsTo('POST', COMPLETE)[0]?.body).toEqual({ orderId: ID, expectedRevision: 4 });
    expect(screen.queryByRole('dialog', { name: /Complete ticket/ })).toBeNull();
    expect(await screen.findByText('Order #52 completed')).toBeTruthy();
  });

  it("the hub's refusal is shown in plain words", async () => {
    hub.on(
      'POST',
      COMPLETE,
      envelope(409, 'TENDER_TICKET_NOT_SENT', 'This order has not gone to the kitchen yet.'),
    );
    const sheet = await openAs(summary({ paymentStatus: 'PAID' }));
    fireEvent.click(await sheet.findByRole('button', { name: 'Complete ticket' }));
    expect(await screen.findByText('This order has not gone to the kitchen yet.')).toBeTruthy();
  });

  it('a delivery keeps its own steps and gets no Complete ticket', async () => {
    const sheet = await openAs(summary({ fulfillmentType: 'DELIVERY' }), {
      permissions: [...CASHIER, 'DELIVERY_DISPATCH'],
    });
    expect(await sheet.findByRole('button', { name: 'Out for delivery' })).toBeTruthy();
    expect(sheet.queryByRole('button', { name: 'Complete ticket' })).toBeNull();
  });

  it('someone who cannot take payments keeps the old steps (nothing to pay with)', async () => {
    const sheet = await openAs(summary({}), {
      permissions: ['ORDER_EDIT', 'KITCHEN_BUMP'],
      canSeePayments: false,
    });
    expect(await sheet.findByRole('button', { name: 'Picked up' })).toBeTruthy();
    expect(sheet.queryByRole('button', { name: 'Complete ticket' })).toBeNull();
  });
});
