import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { OrderActions } from '../src/order/OrderActions';
import { OnHoldSheet, heldOrders } from '../src/order/OnHold';
import type { LocalOrder } from '../src/outbox/types';
import { FakeHub, draftSnapshot } from './fake-hub';

/**
 * Note 11 (owner, 2026-11-25): "there should be a button on the order taking screen that says
 * 'on hold' that brings up a list of orders on hold, that can be edited without a manager pin."
 */
const TODAY = '2026-11-25';

function summary(over: Partial<OrderSummary> & { id: string }): OrderSummary {
  return {
    revision: 3,
    channel: 'COUNTER',
    fulfillmentStatus: 'IN_PRODUCTION',
    paymentStatus: 'UNPAID',
    displayNumber: 1,
    businessDate: TODAY,
    createdAt: '2026-11-25T18:00:00.000Z',
    updatedAt: '2026-11-25T18:05:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 987,
    lineCount: 1,
    ...over,
  };
}

const HELD = summary({ id: 'o-held', displayNumber: 12, customerName: 'Dana', totalCents: 3763 });
const DINE = summary({
  id: 'o-dine',
  displayNumber: 14,
  fulfillmentType: 'DINE_IN',
  fulfillmentStatus: 'READY',
  paymentStatus: 'PARTIALLY_PAID',
});
const LATER = summary({ id: 'o-later', displayNumber: 15, fulfillmentStatus: 'ACCEPTED' });
const YESTERDAY = summary({ id: 'o-old', displayNumber: 40, businessDate: '2026-11-24' });
const ALL: OrderSummary[] = [
  YESTERDAY,
  HELD,
  summary({ id: 'o-paid', displayNumber: 2, paymentStatus: 'PAID' }),
  summary({ id: 'o-deliv', displayNumber: 3, fulfillmentType: 'DELIVERY' }),
  summary({ id: 'o-draft', displayNumber: null, fulfillmentStatus: 'DRAFT' }),
  summary({ id: 'o-done', displayNumber: 4, fulfillmentStatus: 'COMPLETED' }),
  DINE,
  LATER,
];

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('On hold (note 11)', () => {
  it('lists pickup and dine-in orders that were sent and are not paid in full, today first', () => {
    expect(heldOrders(ALL, TODAY).map((o) => o.id)).toEqual([
      'o-held',
      'o-dine',
      'o-later',
      'o-old',
    ]);
  });

  it('the sheet shows each order once with its number, type, name, time and what is owed; a tap opens it', async () => {
    const snapshot = {
      ...(draftSnapshot({ type: 'PICKUP' }, 3) as unknown as OrderSnapshot),
      id: HELD.id,
      fulfillmentStatus: 'IN_PRODUCTION' as const,
      displayNumber: 12,
    };
    hub
      .on('GET', '/v1/orders', () => ({ status: 200, body: { orders: ALL } }))
      .on('GET', `/v1/orders/${HELD.id}`, { status: 200, body: snapshot })
      .install();
    const onOpen = vi.fn();
    render(
      <ToastProvider>
        <OnHoldSheet
          canComplete
          onOpen={onOpen}
          onClose={vi.fn()}
          now={() => new Date('2026-11-25T20:00:00Z')}
        />
      </ToastProvider>,
    );
    const list = within(await screen.findByRole('list', { name: 'Orders on hold' }));
    const rows = list.getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    const row = (i: number) => {
      const found = rows[i];
      if (found === undefined) throw new Error(`no row ${String(i)}`);
      return within(found);
    };
    const held = row(0);
    expect(held.getByText('#12')).toBeTruthy();
    expect(held.getByText('Pickup')).toBeTruthy();
    expect(held.getByText('Dana')).toBeTruthy();
    expect(held.getByText('$37.63')).toBeTruthy();
    expect(row(1).getByText('Part paid')).toBeTruthy();
    // Complete ticket where the kitchen has the order; not on one for later.
    expect(held.getByRole('button', { name: 'Complete ticket, order #12' })).toBeTruthy();
    expect(row(2).queryByRole('button', { name: /Complete ticket/ })).toBeNull();
    // The list asked the hub for the sent statuses only.
    const listed = hub.calls.find((c) => c.method === 'GET' && c.url.startsWith('/v1/orders?'));
    const query = new URL(listed?.url ?? '', 'http://hub');
    expect(query.searchParams.get('status')).toBe('ACCEPTED,IN_PRODUCTION,READY,PICKED_UP,SERVED');

    fireEvent.click(held.getByRole('button', { name: /^Order #12/ }));
    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledTimes(1);
    });
    expect((onOpen.mock.calls[0]?.[0] as LocalOrder).id).toBe(HELD.id);
  });

  it('Complete ticket on a row opens the pay step for that order', async () => {
    const snapshot = {
      ...(draftSnapshot({ type: 'PICKUP' }, 3) as unknown as OrderSnapshot),
      id: HELD.id,
      fulfillmentStatus: 'IN_PRODUCTION' as const,
      displayNumber: 12,
    };
    hub
      .on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [HELD] } }))
      .on('GET', `/v1/orders/${HELD.id}`, { status: 200, body: snapshot })
      .on('GET', `/v1/orders/${HELD.id}/tenders`, {
        status: 200,
        body: { payments: [], dueCents: 3763, orderRevision: 3 },
      })
      .install();
    render(
      <ToastProvider>
        <OnHoldSheet canComplete onOpen={vi.fn()} onClose={vi.fn()} />
      </ToastProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Complete ticket, order #12' }));
    const pay = within(await screen.findByRole('dialog', { name: /Complete ticket/ }));
    expect(await pay.findByText('Still due $37.63')).toBeTruthy();
  });

  it('nothing on hold: says so', async () => {
    hub.on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [] } })).install();
    render(
      <ToastProvider>
        <OnHoldSheet canComplete onOpen={vi.fn()} onClose={vi.fn()} />
      </ToastProvider>,
    );
    expect(await screen.findByText('No orders on hold.')).toBeTruthy();
  });

  it('the order row has an On hold button beside Finish & pay; not on a sent order', () => {
    const props = {
      busy: false,
      canSend: true,
      onSend: vi.fn(),
      onDone: vi.fn(),
      onDiscard: vi.fn(),
      onCancelOrder: vi.fn(),
      heldOrders: { onOpen: vi.fn(), canComplete: true },
    };
    const view = render(<OrderActions {...props} sent={false} />);
    const row = within(screen.getByRole('group', { name: 'Order actions' }));
    const names = row.getAllByRole('button').map((b) => b.textContent);
    expect(names.some((n) => n.startsWith('On hold'))).toBe(true);
    expect(names.at(-1)).toMatch(/^Finish & pay/);
    view.unmount();
    render(<OrderActions {...props} sent />);
    expect(
      within(screen.getByRole('group', { name: 'Order actions' })).queryByRole('button', {
        name: /^On hold/,
      }),
    ).toBeNull();
  });
});
