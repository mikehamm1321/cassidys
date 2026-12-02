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
import { DOWN, FakeHub, ORDER_ID, draftSnapshot, pricedLine, type FakeResponse } from './fake-hub';

/**
 * Job 6 (w84): a refresh that fails after a payment marks the ticket "Not up to date" with
 * Refresh; no new payment is taken against that balance until a refresh succeeds.
 */
const menu = cassidysMenu('loc_hub');
const ORDER = `/v1/orders/${ORDER_ID}`;
const TENDERS = '/v1/tenders';
const LIST = `${ORDER}/tenders`;
const STALE = /^Not up to date\./;

const line: CartLine = {
  lineId: 'l-1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};
function snapshot(over: Partial<OrderSnapshot> = {}): OrderSnapshot {
  const draft = draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot;
  return {
    ...draft,
    revision: 4,
    cart: { ...draft.cart, lines: [line] },
    quote: {
      ...QuoteOkSchema.parse(draft.quote),
      lines: [pricedLine(menu, line, 849)],
      subtotalCents: 849,
      taxCents: 83,
      totalCents: 932,
    },
    ...over,
  };
}
const sent = (over: Partial<OrderSnapshot> = {}) =>
  snapshot({ fulfillmentStatus: 'IN_PRODUCTION', displayNumber: 5, ...over });

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().on('GET', LIST, {
    status: 200,
    body: { payments: [], dueCents: 932, orderRevision: 4 },
  });
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

function renderEntry(first: OrderSnapshot, extra: Record<string, unknown> = {}) {
  const client = createOrderClient(memoryOutbox());
  let props = extra;
  let shown = localFromSnapshot(first);
  const onOrderChanged = vi.fn((next: LocalOrder) => {
    shown = next;
    view.rerender(ui());
  });
  const ui = () => (
    <ToastProvider>
      <OrderEntryScreen
        order={shown}
        menu={menu}
        client={client}
        canRecordPayment
        onOrderChanged={onOrderChanged}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...props}
      />
    </ToastProvider>
  );
  const view = render(ui());
  return {
    onOrderChanged,
    setProps: (next: Record<string, unknown>) => {
      props = { ...props, ...next };
      view.rerender(ui());
    },
  };
}

const answer = (body: OrderSnapshot): FakeResponse => ({ status: 200, body });

describe('a ticket the hub could not refresh', () => {
  it('after cash is recorded and the refresh fails: marked, Pay waits for Refresh, Refresh clears it', async () => {
    hub
      .on('GET', ORDER, DOWN)
      .on('POST', TENDERS, {
        status: 201,
        body: {
          paymentId: 'p-1',
          orderId: ORDER_ID,
          orderRevision: 5,
          tender: 'CASH',
          amountCents: 932,
          changeCents: 68,
        },
      })
      .install();
    const view = renderEntry(sent());
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment · order #5' });
    fireEvent.click(await within(sheet).findByRole('button', { name: '$10.00' }));
    expect(await within(sheet).findByText('$0.68')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: /Done/ }));
    // The old balance stays on screen, but it says so.
    expect(await screen.findByText(STALE)).toBeTruthy();
    expect(view.onOrderChanged).not.toHaveBeenCalled();

    // No new payment against it: Pay explains and opens nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    expect(await screen.findByText(/Press Refresh on the ticket, then Pay\./)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Payment · order #5' })).toBeNull();
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(1);

    // Refresh fails again: still marked.
    const before = hub.callsTo('GET', ORDER).length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(hub.callsTo('GET', ORDER)).toHaveLength(before + 1);
    });
    expect(screen.getByText(STALE)).toBeTruthy();

    // The hub answers: the paid order shows and the mark is gone.
    hub.on('GET', ORDER, answer(sent({ revision: 5, paymentStatus: 'PAID' })));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.queryByText(STALE)).toBeNull();
    });
    expect(view.onOrderChanged.mock.calls.at(-1)?.[0].snapshot?.paymentStatus).toBe('PAID');
  });

  it('tries again by itself when the hub next answers a health check', async () => {
    hub.on('GET', ORDER, DOWN).install();
    const view = renderEntry(sent(), { hubAnswered: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment · order #5' });
    const [headerClose] = within(sheet).getAllByRole('button', { name: 'Close' });
    if (headerClose === undefined) throw new Error('no close button');
    fireEvent.click(headerClose);
    expect(await screen.findByText(STALE)).toBeTruthy();
    // The hub is back and answers a health check: the ticket refreshes with no tap.
    hub.on('GET', ORDER, answer(sent({ revision: 5 })));
    view.setProps({ hubAnswered: 7 });
    await waitFor(() => {
      expect(screen.queryByText(STALE)).toBeNull();
    });
    expect(view.onOrderChanged).toHaveBeenCalledTimes(1);
  });

  it('the live feed said the order moved on and it could not be fetched: Finish & pay waits', async () => {
    hub.on('GET', ORDER, DOWN).install();
    const view = renderEntry(snapshot(), { hubMoved: 3 });
    // A value from before this screen opened says nothing.
    expect(screen.queryByText(STALE)).toBeNull();
    view.setProps({ hubMoved: 4 });
    expect(await screen.findByText(STALE)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Finish & pay/ }));
    expect(
      await screen.findByText(/Press Refresh on the ticket, then Finish & pay\./),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: /Finish order/ })).toBeNull();
  });
});
