import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Audit A4-01: the shop takes cards on its own terminals and the POS records Cash or Credit
 * (ADR-0014). Cancelling a paid order must still lead the cashier to record the money given
 * back: the payment record opens, as the card refund does when the POS takes cards itself.
 */
const menu = cassidysMenu('loc_hub');
const CASH = '019a4b2c-0000-7000-8000-0000000000c1';
const UNDO = '/v1/tenders/undo';

function paidOrder(paymentStatus: OrderSnapshot['paymentStatus']): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }, 4) as unknown as OrderSnapshot;
  const line: CartLine = {
    lineId: 'l-sent',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  return {
    ...base,
    fulfillmentStatus: 'IN_PRODUCTION',
    paymentStatus,
    displayNumber: 5,
    cart: { ...base.cart, lines: [line] },
    quote: {
      ...QuoteOkSchema.parse(base.quote),
      lines: [pricedLine(menu, line, 849)],
      subtotalCents: 849,
      taxCents: 83,
      totalCents: 932,
    },
  };
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

function hubFor(order: OrderSnapshot) {
  // The hub's cancel moves the order on by one revision; it stays paid.
  const cancelled = { ...order, revision: order.revision + 1, fulfillmentStatus: 'CANCELLED' };
  hub
    .on('POST', `/v1/orders/${ORDER_ID}/cancel`, { status: 200, body: cancelled })
    .on('GET', `/v1/orders/${ORDER_ID}`, { status: 200, body: cancelled })
    .on('GET', `/v1/orders/${ORDER_ID}/tenders`, {
      status: 200,
      body: {
        payments: [
          {
            paymentId: CASH,
            tender: 'CASH',
            amountCents: 932,
            recordedAt: '2026-11-19T19:12:00.000Z',
            recordedBy: 'Sam',
            undone: false,
            canUndo: true,
          },
        ],
        dueCents: 0,
        orderRevision: cancelled.revision,
      },
    })
    .on('POST', UNDO, {
      status: 201,
      body: {
        reversalId: '019a4b2c-0000-7000-8000-0000000000d1',
        paymentId: CASH,
        orderId: ORDER_ID,
        orderRevision: cancelled.revision + 1,
        tender: 'CASH',
        amountCents: 932,
      },
    })
    .install();
}

function renderEntry(order: OrderSnapshot) {
  const onDiscarded = vi.fn();
  render(
    <ToastProvider>
      <OrderEntryScreen
        order={localFromSnapshot(order)}
        menu={menu}
        client={createOrderClient(memoryOutbox())}
        canPayByCard={false}
        canRecordPayment
        canRefundPayment
        onOrderChanged={vi.fn()}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={onDiscarded}
      />
    </ToastProvider>,
  );
  return { onDiscarded };
}

async function cancelIt() {
  fireEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
  const reasons = await screen.findByRole('dialog', { name: /Cancel order #5/ });
  fireEvent.click(within(reasons).getByRole('button', { name: 'Duplicate order' }));
  fireEvent.click(within(reasons).getByRole('button', { name: 'Cancel order' }));
}

/**
 * Note 5 (owner, 2026-11-25): "no payment actually transacted through the system". The hub
 * takes the counter Cash and Credit back by itself on a cancel before the food left; the
 * screen says once what to hand back, and no payment record opens.
 */
function hubThatReturns(order: OrderSnapshot) {
  let cancelledYet = false;
  const cancelled = {
    ...order,
    revision: order.revision + 3,
    fulfillmentStatus: 'CANCELLED',
    paymentStatus: 'UNPAID',
  };
  const payment = (paymentId: string, tender: 'CASH' | 'CREDIT', amountCents: number) => ({
    paymentId,
    tender,
    amountCents,
    recordedAt: '2026-11-25T19:12:00.000Z',
    recordedBy: 'Sam',
    undone: cancelledYet,
    canUndo: !cancelledYet,
  });
  hub
    .on('POST', `/v1/orders/${ORDER_ID}/cancel`, () => {
      cancelledYet = true;
      return { status: 200, body: cancelled };
    })
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({
      status: 200,
      body: cancelledYet ? cancelled : order,
    }))
    .on('GET', `/v1/orders/${ORDER_ID}/tenders`, () => ({
      status: 200,
      body: {
        payments: [
          payment(CASH, 'CASH', 500),
          payment('019a4b2c-0000-7000-8000-0000000000c2', 'CREDIT', 432),
        ],
        dueCents: cancelledYet ? 932 : 0,
        orderRevision: cancelledYet ? cancelled.revision : order.revision,
      },
    }))
    .install();
}

describe('note 5: the hub takes the recorded money back on a cancel', () => {
  it('no payment record opens; one notice says what to hand back, cash and card each', async () => {
    const order = paidOrder('PAID');
    hubThatReturns(order);
    const { onDiscarded } = renderEntry(order);
    await cancelIt();
    await waitFor(() => {
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('dialog', { name: /Payment record/ })).toBeNull();
    expect(await screen.findByText('Order #5 cancelled.')).toBeTruthy();
    expect(
      screen.getByText('Give back $5.00 cash. Refund $4.32 on the card terminal.'),
    ).toBeTruthy();
    expect(hub.callsTo('POST', UNDO)).toHaveLength(0);
  });
});

describe('cancelling a paid order the hub could not take the money back from', () => {
  it.each([['PAID'], ['PARTIALLY_PAID']] as const)(
    'a %s order opens the payment record to record the money given back; closing it leaves the order',
    async (status) => {
      const order = paidOrder(status);
      hubFor(order);
      const { onDiscarded } = renderEntry(order);
      await cancelIt();

      const sheet = await screen.findByRole('dialog', { name: 'Payment record · order #5' });
      expect(onDiscarded).not.toHaveBeenCalled();
      fireEvent.click(await within(sheet).findByRole('button', { name: 'Undo this payment' }));
      fireEvent.click(within(sheet).getByRole('button', { name: 'Money given back' }));
      fireEvent.click(within(sheet).getByRole('button', { name: 'Yes, undo it' }));
      expect(await within(sheet).findByText(/^Undone: \$9\.32 cash\./)).toBeTruthy();
      // The undo names the cancelled order's revision, not the one on screen before.
      expect(hub.callsTo('POST', UNDO)[0]?.body).toMatchObject({
        orderId: ORDER_ID,
        expectedRevision: 5,
        reason: 'MONEY_RETURNED',
      });

      fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
      await waitFor(() => {
        expect(onDiscarded).toHaveBeenCalledTimes(1);
      });
    },
  );

  it('an unpaid order just leaves, as before', async () => {
    const order = paidOrder('UNPAID');
    hubFor(order);
    const { onDiscarded } = renderEntry(order);
    await cancelIt();
    await waitFor(() => {
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('dialog', { name: /Payment record/ })).toBeNull();
  });
});
