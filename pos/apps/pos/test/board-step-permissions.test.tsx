import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within, fireEvent } from '@testing-library/react';
import type {
  PricedOrderSnapshot as OrderSnapshot,
  OrderSummary,
  Permission,
} from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { boardActions, stepsForOthers } from '../src/board/actions';
import { FakeHub, draftSnapshot } from './fake-hub';

/**
 * Q-83 (owner, 2026-11-22): a delivery is marked out or delivered by hand only by a driver or
 * a manager, and finishing an order needs the right to edit orders. The hub refuses anyone
 * else with no PIN to offer, so the board offers each step only to someone who may take it.
 */
const ID = '019a4b2c-0000-7000-8000-0000000000e1';
const CASHIER: Permission[] = ['ORDER_CREATE', 'ORDER_EDIT', 'PAYMENT_RECORD'];
const COOK: Permission[] = ['KITCHEN_BUMP'];
const DRIVER: Permission[] = ['DELIVERY_DISPATCH'];

function summary(over: Partial<OrderSummary>): OrderSummary {
  return {
    id: ID,
    revision: 4,
    channel: 'COUNTER',
    fulfillmentStatus: 'READY',
    paymentStatus: 'PAID',
    displayNumber: 52,
    businessDate: '2026-11-07',
    createdAt: '2026-11-07T18:00:00.000Z',
    updatedAt: '2026-11-07T18:05:00.000Z',
    fulfillmentType: 'DELIVERY',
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
  vi.unstubAllGlobals();
});

async function openAs(order: OrderSummary, permissions?: Permission[]) {
  const base = draftSnapshot({ type: order.fulfillmentType }, order.revision) as unknown;
  const snapshot = {
    ...(base as OrderSnapshot),
    id: order.id,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    displayNumber: order.displayNumber,
  };
  hub
    .on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [order] } }))
    .on('GET', `/v1/orders/${ID}`, () => ({ status: 200, body: snapshot }))
    .install();
  render(
    <ToastProvider>
      <OrdersBoard
        refreshKey={0}
        initialFilter="ALL"
        onOpenOrder={vi.fn()}
        onBack={vi.fn()}
        permissions={permissions}
      />
    </ToastProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /#52/ }));
  const sheet = await screen.findByRole('dialog', { name: /Order #52/ });
  await within(sheet).findByText(STATUS_TEXT[order.fulfillmentStatus] ?? '');
  return sheet;
}
const STATUS_TEXT: Partial<Record<OrderSummary['fulfillmentStatus'], string>> = {
  READY: 'Ready',
  OUT_FOR_DELIVERY: 'Out for delivery',
  PICKED_UP: 'Picked up',
};

describe('board steps follow who may take them (Q-83)', () => {
  it('the step list matches the hub: drivers deliver, cashiers finish, cooks neither', () => {
    expect(boardActions('READY', 'DELIVERY', CASHIER)).toEqual([]);
    expect(stepsForOthers('READY', 'DELIVERY', CASHIER)).toEqual([
      'A driver or a manager marks this out for delivery.',
    ]);
    expect(boardActions('READY', 'DELIVERY', DRIVER).map((s) => s.action)).toEqual([
      'OUT_FOR_DELIVERY',
    ]);
    expect(boardActions('READY', 'PICKUP', COOK)).toEqual([]);
    expect(stepsForOthers('READY', 'PICKUP', COOK)).toEqual([
      'A cashier or a manager marks this picked up.',
    ]);
    expect(boardActions('PICKED_UP', 'PICKUP', CASHIER).map((s) => s.action)).toEqual([
      'COMPLETED',
    ]);
    // Not known (an older shell): every legal step, no lines.
    expect(boardActions('READY', 'DELIVERY').map((s) => s.action)).toEqual(['OUT_FOR_DELIVERY']);
    expect(stepsForOthers('READY', 'DELIVERY')).toEqual([]);
  });

  it('a cashier sees no Out for delivery button, and one line saying who does it', async () => {
    const sheet = await openAs(summary({}), CASHIER);
    expect(within(sheet).queryByRole('button', { name: 'Out for delivery' })).toBeNull();
    expect(
      within(sheet).getByText('A driver or a manager marks this out for delivery.'),
    ).toBeTruthy();
  });

  it('a driver gets Delivered on an order out for delivery', async () => {
    const sheet = await openAs(summary({ fulfillmentStatus: 'OUT_FOR_DELIVERY' }), DRIVER);
    expect(within(sheet).getByRole('button', { name: 'Delivered' })).toBeTruthy();
    expect(within(sheet).queryByText(/marks this/)).toBeNull();
  });

  it('a cook sees no Complete on a picked-up order', async () => {
    const sheet = await openAs(
      summary({ fulfillmentType: 'PICKUP', fulfillmentStatus: 'PICKED_UP' }),
      COOK,
    );
    expect(within(sheet).queryByRole('button', { name: 'Complete' })).toBeNull();
    expect(within(sheet).getByText('A cashier or a manager marks this complete.')).toBeTruthy();
  });
});
