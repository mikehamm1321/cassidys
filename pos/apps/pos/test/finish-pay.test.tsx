import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { FinishPaySheet } from '../src/order/finish/FinishPaySheet';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import type { OrderClient, SendResult } from '../src/sync/orderClient';
import { setStaffToken } from '../src/api/session';
import {
  DOWN,
  draftSnapshot,
  envelope,
  FakeHub,
  ORDER_ID,
  pricedLine,
  type FakeResponse,
} from './fake-hub';

/**
 * Wave 17, the owner (2026-11-13): one "Finish & pay" button. It asks what the order still
 * needs, then shows the order and how it is paid (Cash, Credit or On hold). Nothing goes to
 * the hub until Done; X, Escape and the backdrop go back to the order as it was.
 */
const menu = cassidysMenu('loc_hub');
const SUBMIT = `/v1/orders/${ORDER_ID}/submit`;
const FIRE = `/v1/orders/${ORDER_ID}/fulfillment`;
const TENDERS = `/v1/orders/${ORDER_ID}/tenders`;
const RECORD = '/v1/tenders';
const PAYMENT_ID = '019a4b2c-0000-7000-8000-0000000000cc';
const sticks = {
  lineId: 'l1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
  note: 'cut in half',
};

let hub: FakeHub;
let snapshot: OrderSnapshot;
let recordAnswer: (call: { body: unknown }) => FakeResponse;

/** A priced pickup draft: one bread sticks at $8.49, tax $0.83, total $9.32. */
function startingOrder(over: Partial<OrderSnapshot> = {}): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot;
  const quote = QuoteOkSchema.parse(base.quote);
  return {
    ...base,
    cart: { ...base.cart, lines: [sticks] },
    quote: {
      ...quote,
      lines: [pricedLine(menu, sticks, 849)],
      subtotalCents: 849,
      taxCents: 83,
      totalCents: 932,
    },
    ...over,
  };
}

const saved = (body: { tender: 'CASH' | 'CREDIT'; amountCents: number }, changeCents = 0) => ({
  status: 201,
  body: {
    paymentId: PAYMENT_ID,
    orderId: ORDER_ID,
    orderRevision: snapshot.revision + 1,
    tender: body.tender,
    amountCents: body.amountCents,
    changeCents,
    remainingCents: 0,
  },
});

function install() {
  hub
    .on('POST', SUBMIT, () => {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: 7,
      };
      return { status: 200, body: snapshot };
    })
    .on('POST', FIRE, () => {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'IN_PRODUCTION',
      };
      return { status: 200, body: snapshot };
    })
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
    .on('GET', TENDERS, () => ({
      status: 200,
      body: {
        payments: [],
        dueCents: snapshot.quote.ok ? snapshot.quote.totalCents : 0,
        orderRevision: snapshot.revision,
      },
    }))
    .on('POST', RECORD, (call) => recordAnswer(call))
    .install();
}

beforeEach(() => {
  hub = new FakeHub();
  snapshot = startingOrder();
  recordAnswer = (call) => {
    const body = call.body as { tender: 'CASH' | 'CREDIT'; amountCents: number };
    const tendered = (call.body as { tenderedCents?: number }).tenderedCents;
    snapshot = { ...snapshot, revision: snapshot.revision + 1, paymentStatus: 'PAID' };
    // The hub's change, deliberately not "handed over minus due", so the screen must show
    // the hub's number and cannot have worked one out itself.
    return saved(body, tendered === undefined || tendered === body.amountCents ? 0 : 68);
  };
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.useRealTimers();
  sessionStorage.clear();
});

function renderEntry(extra: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = extra.client ?? createOrderClient(memoryOutbox());
  const onSent = vi.fn();
  const onDone = vi.fn();
  const onDiscarded = vi.fn();
  const onOrderChanged = vi.fn((next: LocalOrder) => {
    result.rerender(ui(next));
  });
  const ui = (order: LocalOrder) => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        canRecordPayment
        onOrderChanged={onOrderChanged}
        onSent={onSent}
        onDone={onDone}
        onDiscarded={onDiscarded}
        {...extra}
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(snapshot)));
  return { ...result, onSent, onDone, onDiscarded, onOrderChanged };
}

const finishButton = () => screen.getByRole('button', { name: /^Finish & pay/ });
const sheet = () => screen.findByRole('dialog', { name: 'Finish & pay' });
const method = (name: 'Cash' | 'Credit' | 'On hold' | 'Cash (driver collects)') =>
  within(screen.getByRole('group', { name: 'How it is paid' })).getByRole('button', {
    // "Cash" alone never matches "Cash (driver collects)" (note 3, 2026-11-25).
    name: new RegExp(`^${name.replace(/[()]/g, '\\$&')}(?! \\()`),
  });
const doneButton = () =>
  within(screen.getByRole('dialog', { name: 'Finish & pay' })).getByRole('button', {
    name: /^Done/,
  });
/** Every call the screen made that is not a read of the order. */
const writes = () =>
  hub.calls.filter((c) => c.method === 'POST' || c.url === TENDERS).map((c) => c.url);
const recordCalls = () => hub.callsTo('POST', RECORD);

describe('Finish & pay: one button (wave 17)', () => {
  it('replaces Send to kitchen and Send & pay on a new order', () => {
    install();
    renderEntry();
    expect(finishButton()).toBeTruthy();
    expect(finishButton().getAttribute('aria-keyshortcuts')).toBe('Ctrl+S');
    expect(screen.queryByRole('button', { name: /Send to kitchen/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Send & pay/ })).toBeNull();
  });

  it('shows the hub`s order: type, lines with notes, tax and total, and sends nothing yet', async () => {
    install();
    renderEntry();
    fireEvent.click(finishButton());
    const open = await sheet();
    const summary = within(within(open).getByRole('region', { name: 'Order summary' }));
    expect(summary.getByText('Pickup')).toBeTruthy();
    expect(summary.getByText(/Bread Sticks/)).toBeTruthy();
    expect(summary.getByText('Note: cut in half')).toBeTruthy();
    expect(summary.getAllByText('$8.49').length).toBeGreaterThan(0);
    expect(summary.getByText('$0.83')).toBeTruthy();
    expect(summary.getByText('$9.32')).toBeTruthy();
    // Done waits for one of the three choices, and says so (D-7).
    expect(within(open).getByText('Choose how it is paid')).toBeTruthy();
    expect(doneButton().hasAttribute('disabled')).toBe(true);
    expect(writes()).toEqual([]);
    // Once a way is chosen the word goes (each way then says what it still needs).
    fireEvent.click(within(open).getByRole('button', { name: /^On hold/ }));
    expect(within(open).queryByText('Choose how it is paid')).toBeNull();
    expect(doneButton().hasAttribute('disabled')).toBe(false);
  });

  it('X, Escape and the backdrop go back to the order exactly as it was, at every step', async () => {
    install();
    const view = renderEntry();
    const back = async (how: 'x' | 'escape' | 'backdrop') => {
      const open = await sheet();
      if (how === 'x') fireEvent.click(within(open).getByRole('button', { name: /Close/ }));
      else if (how === 'escape') fireEvent.keyDown(open, { key: 'Escape' });
      else fireEvent.click(open);
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
      });
    };
    for (const how of ['x', 'escape', 'backdrop'] as const) {
      // Nothing chosen yet.
      fireEvent.click(finishButton());
      await back(how);
      // Cash chosen and an amount typed.
      fireEvent.click(finishButton());
      await sheet();
      fireEvent.click(method('Cash'));
      fireEvent.click(screen.getByRole('button', { name: '2' }));
      fireEvent.click(screen.getByRole('button', { name: '0' }));
      await back(how);
      // Credit, then On hold.
      fireEvent.click(finishButton());
      await sheet();
      fireEvent.click(method('Credit'));
      fireEvent.click(method('On hold'));
      await back(how);
    }
    expect(writes()).toEqual([]);
    expect(view.onSent).not.toHaveBeenCalled();
    expect(view.onDiscarded).not.toHaveBeenCalled();
    expect(view.onDone).not.toHaveBeenCalled();
    const ticket = within(screen.getByRole('complementary', { name: 'Ticket' }));
    expect(ticket.getAllByText(/Bread Sticks/).length).toBeGreaterThan(0);
    expect(ticket.getByText('$9.32')).toBeTruthy();
    expect(finishButton().hasAttribute('disabled')).toBe(false);
  });

  it('a type not chosen yet is asked first; closing that step also sends nothing', async () => {
    install();
    renderEntry({ askOrderType: true });
    fireEvent.click(finishButton());
    const type = await screen.findByRole('dialog', { name: 'Finish order' });
    expect(within(type).getByText(/then finish & pay/i)).toBeTruthy();
    fireEvent.click(within(type).getByRole('button', { name: 'Back to the order' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    fireEvent.click(finishButton());
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: 'Finish order' })).getByRole('button', {
        name: 'Pickup',
      }),
    );
    expect(await sheet()).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it('Cash: Done sends, fires, asks the hub what is due, records once, then shows the hub`s change', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    // The amount handed over starts at the total.
    expect(screen.getByLabelText('Cash handed over', { selector: 'output' }).textContent).toBe(
      '$9.32',
    );
    for (const digit of ['1', '0', '0', '0'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    // A double tap and an Enter: still one send and one record.
    fireEvent.click(doneButton());
    fireEvent.click(doneButton());
    fireEvent.keyDown(window, { key: 'Enter' });
    const open = await sheet();
    expect(await within(open).findByText('$0.68')).toBeTruthy();
    expect(within(open).getByText(/Change due/)).toBeTruthy();
    expect(writes()).toEqual([SUBMIT, FIRE, TENDERS, RECORD]);
    expect(recordCalls()[0]?.body).toEqual({
      orderId: ORDER_ID,
      expectedRevision: 4,
      tender: 'CASH',
      amountCents: 932,
      tenderedCents: 1000,
      dueCents: 932,
    });
    expect(view.onSent).not.toHaveBeenCalled();
    // The change stays until the cashier goes on; Enter goes on, once.
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(recordCalls()).toHaveLength(1);
  });

  it('Cash for the exact total records and leaves at once', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([SUBMIT, FIRE, TENDERS, RECORD]);
    expect(recordCalls()[0]?.body).toMatchObject({ tenderedCents: 932, amountCents: 932 });
  });

  it('Cash below the total cannot be done', async () => {
    install();
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    for (const digit of ['5', '0', '0'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    expect(doneButton().hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/at least \$9\.32/)).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Enter' });
    await act(() => Promise.resolve());
    expect(writes()).toEqual([]);
  });

  it('Credit: Done sends, fires and records the total charged on the terminal, once, then leaves', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    expect(screen.getByLabelText('Credit charged', { selector: 'output' }).textContent).toBe(
      '$9.32',
    );
    fireEvent.click(doneButton());
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([SUBMIT, FIRE, TENDERS, RECORD]);
    expect(recordCalls()[0]?.body).toEqual({
      orderId: ORDER_ID,
      expectedRevision: 4,
      tender: 'CREDIT',
      amountCents: 932,
      dueCents: 932,
    });
    expect(screen.getByText(/Order #7 sent/)).toBeTruthy();
  });

  it('On hold: Done sends and fires, records nothing, and leaves the order unpaid', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('On hold'));
    fireEvent.click(doneButton());
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([SUBMIT, FIRE]);
    const sent = view.onSent.mock.calls[0]?.[0] as LocalOrder;
    expect(sent.snapshot?.paymentStatus).toBe('UNPAID');
    expect(view.onSent.mock.calls[0]?.[1]).toBe(false);
  });

  it('the order put on hold is paid later with Pay, as unpaid orders are', async () => {
    snapshot = startingOrder({
      revision: 4,
      fulfillmentStatus: 'IN_PRODUCTION',
      displayNumber: 7,
    });
    install();
    renderEntry();
    // A sent, unpaid order: Pay, not Finish & pay.
    expect(screen.queryByRole('button', { name: /^Finish & pay/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const pay = await screen.findByRole('dialog', { name: 'Payment · order #7' });
    fireEvent.click(await within(pay).findByRole('button', { name: 'Credit' }));
    expect(await within(pay).findByText('Paid by credit card. Recorded.')).toBeTruthy();
    expect(recordCalls()).toHaveLength(1);
  });

  it('the payment fails after the send: the order stays, sent, and Record payment sends the same record, never the order', async () => {
    install();
    let first = true;
    recordAnswer = (call) => {
      if (first) {
        first = false;
        return DOWN;
      }
      snapshot = { ...snapshot, revision: snapshot.revision + 1, paymentStatus: 'PAID' };
      return saved(call.body as { tender: 'CREDIT'; amountCents: number });
    };
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/payment is not recorded yet/i)).toBeTruthy();
    expect(view.onSent).not.toHaveBeenCalled();
    // The order is sent: the screen shows it in the kitchen.
    expect(screen.getByText(/in the kitchen/)).toBeTruthy();
    fireEvent.click(within(open).getByRole('button', { name: 'Record payment' }));
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    const records = recordCalls();
    expect(records).toHaveLength(2);
    expect(records[1]?.body).toEqual(records[0]?.body);
    expect(records[1]?.headers['idempotency-key']).toBe(records[0]?.headers['idempotency-key']);
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(hub.callsTo('POST', FIRE)).toHaveLength(1);
  });

  it('the payment fails after the send and the cashier closes: the sent order stays on screen with Pay', async () => {
    install();
    recordAnswer = () => DOWN;
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    const open = await sheet();
    await within(open).findByText(/payment is not recorded yet/i);
    fireEvent.keyDown(open, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
    });
    expect(view.onSent).not.toHaveBeenCalled();
    expect(view.onDiscarded).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Pay' })).toBeTruthy();
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
  });

  it('a refused payment after the send: Record payment opens the payment sheet, which asks the hub again', async () => {
    install();
    recordAnswer = () => envelope(409, 'TENDER_CONFLICT', 'The order changed');
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/order changed since this screen opened/)).toBeTruthy();
    fireEvent.click(within(open).getByRole('button', { name: 'Record payment' }));
    expect(await screen.findByRole('dialog', { name: 'Payment · order #7' })).toBeTruthy();
    expect(recordCalls()).toHaveLength(1);
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(view.onSent).not.toHaveBeenCalled();
  });

  it('the hub`s balance is not the total shown: nothing is recorded', async () => {
    install();
    hub.on('GET', TENDERS, () => ({
      status: 200,
      body: { payments: [], dueCents: 1032, orderRevision: snapshot.revision },
    }));
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/hub says \$10\.32 is due/)).toBeTruthy();
    expect(recordCalls()).toHaveLength(0);
    expect(view.onSent).not.toHaveBeenCalled();
  });

  it('the send fails: nothing is recorded and the order stays as it was', async () => {
    install();
    hub.on('POST', SUBMIT, envelope(409, 'ORDER_TRANSITION_INVALID', 'Not now'));
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    expect(await screen.findByText('Could not send the order')).toBeTruthy();
    expect(writes()).toEqual([SUBMIT]);
    expect(view.onSent).not.toHaveBeenCalled();
    expect(finishButton()).toBeTruthy();
  });

  it('with the hub away the send queues, no payment is recorded, and the cashier is told to record it later', async () => {
    install();
    hub.on('POST', SUBMIT, DOWN);
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(view.onSent.mock.calls[0]?.[1]).toBe(true);
    expect(screen.getByText('Payment not recorded yet')).toBeTruthy();
    expect(
      screen.getByText(/Record it from Orders \(F9\) once the order has reached the hub/),
    ).toBeTruthy();
    expect(hub.calls.filter((c) => c.url === RECORD || c.url === TENDERS)).toHaveLength(0);
  });

  // R-76: the toast goes away; the terminal is told, so it can keep saying so.
  it.each([
    ['Cash', 'CASH'],
    ['Credit', 'CREDIT'],
  ] as const)(
    'with the hub away, %s taken at Done is reported so the terminal can keep a reminder',
    async (button, tender) => {
      install();
      hub.on('POST', SUBMIT, DOWN);
      const onPaymentTaken = vi.fn();
      const view = renderEntry({ onPaymentTaken });
      fireEvent.click(finishButton());
      await sheet();
      fireEvent.click(method(button));
      fireEvent.click(doneButton());
      await waitFor(() => {
        expect(view.onSent).toHaveBeenCalledTimes(1);
      });
      expect(onPaymentTaken).toHaveBeenCalledTimes(1);
      // The amount is the hub's quote shown on the sheet, never a sum made here.
      expect(onPaymentTaken.mock.calls[0]?.[0]).toEqual({
        orderId: ORDER_ID,
        method: tender,
        amountCents: 932,
        items: ['Bread Sticks'],
      });
    },
  );

  // Independent review, 2026-11-23: Credit may be for part of the total. The reminder must
  // say what was charged, or "record $9.32" would be read off it when $5.00 was taken.
  it('with the hub away, a Credit for part of the total is reported as that part', async () => {
    install();
    hub.on('POST', SUBMIT, DOWN);
    const onPaymentTaken = vi.fn();
    const view = renderEntry({ onPaymentTaken });
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    for (const digit of ['5', '0', '0'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(onPaymentTaken.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { orderId: ORDER_ID, method: 'CREDIT', amountCents: 500, items: ['Bread Sticks'] },
    ]);
  });

  it('reports no payment taken when the order is put on hold, or when the hub records it', async () => {
    install();
    hub.on('POST', SUBMIT, DOWN);
    const onPaymentTaken = vi.fn();
    const held = renderEntry({ onPaymentTaken });
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('On hold'));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(held.onSent).toHaveBeenCalledTimes(1);
    });
    expect(onPaymentTaken).not.toHaveBeenCalled();
    held.unmount();

    hub = new FakeHub();
    install();
    renderEntry({ onPaymentTaken });
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(recordCalls()).toHaveLength(1);
    });
    expect(onPaymentTaken).not.toHaveBeenCalled();
  });

  // A planted bug survived without this: the same branch handles "queued" and "nothing owed".
  it('reports no payment taken when the hub took the order and nothing is owed on it', async () => {
    install();
    hub.on('POST', SUBMIT, () => {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: 7,
        paymentStatus: 'PAID',
      };
      return { status: 200, body: snapshot };
    });
    const onPaymentTaken = vi.fn();
    const view = renderEntry({ onPaymentTaken });
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    expect(await screen.findByText('Nothing is left to pay on this order.')).toBeTruthy();
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(onPaymentTaken).not.toHaveBeenCalled();
  });

  it('changes still waiting for the hub: only On hold can be chosen', async () => {
    install();
    const client = createOrderClient(memoryOutbox());
    const queued = { ...localFromSnapshot(snapshot), queued: 1 };
    render(
      <ToastProvider>
        <OrderEntryScreen
          order={queued}
          menu={menu}
          client={client}
          canRecordPayment
          onOrderChanged={vi.fn()}
          onSent={vi.fn()}
          onDone={vi.fn()}
          onDiscarded={vi.fn()}
        />
      </ToastProvider>,
    );
    fireEvent.click(finishButton());
    await sheet();
    expect(method('Cash').hasAttribute('disabled')).toBe(true);
    expect(method('Credit').hasAttribute('disabled')).toBe(true);
    expect(method('On hold').hasAttribute('disabled')).toBe(false);
  });

  it('a scheduled order: Done sends without firing, then records the payment', async () => {
    snapshot = startingOrder({
      fulfillment: { type: 'PICKUP', scheduledAt: '2099-11-07T17:30:00-08:00' },
    });
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(writes()).toEqual([SUBMIT, TENDERS, RECORD]);
    expect(recordCalls()[0]?.body).toMatchObject({ expectedRevision: 3, tender: 'CREDIT' });
  });

  // The owner, 2026-11-23: "On hold should only be for carryout or dine in." A delivery sent
  // unpaid is not waiting at the counter: its driver collects it. The same choice (sent
  // unpaid, nothing recorded), under the name that is true for a delivery.
  // Note 3 (2026-11-25): "they still need to collect the cash." On a delivery, Cash means the
  // driver collects it: the first choice, F1, sent unpaid. No counter cash here.
  it('a delivery order: Cash (driver collects) first on F1, then Credit; no counter Cash, never On hold', async () => {
    snapshot = startingOrder({ fulfillment: { type: 'DELIVERY' } });
    install();
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    const group = within(screen.getByRole('group', { name: 'How it is paid' }));
    const names = group.getAllByRole('button').map((b) => b.textContent);
    expect(names[0]).toMatch(/^Cash \(driver collects\)/);
    expect(group.queryByRole('button', { name: /^Cash(?! \()/ })).toBeNull();
    expect(group.getByRole('button', { name: /^Credit/ })).toBeTruthy();
    expect(group.queryByRole('button', { name: /^Driver collects/ })).toBeNull();
    expect(group.queryByRole('button', { name: /^On hold/ })).toBeNull();
    fireEvent.keyDown(window, { key: 'F1' });
    expect(method('Cash (driver collects)').getAttribute('aria-pressed')).toBe('true');
    expect(doneButton().hasAttribute('disabled')).toBe(false);
  });

  it('a delivery sent with Cash (driver collects): sent and fired, nothing recorded, and the screen says who collects', async () => {
    snapshot = startingOrder({ fulfillment: { type: 'DELIVERY' } });
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash (driver collects)'));
    expect(
      screen.getByText('Sent to the kitchen unpaid. The driver collects $9.32 at the door.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Take the payment later from Orders/)).toBeNull();
    fireEvent.click(doneButton());
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    // Sent and fired, no payment written.
    expect(hub.calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([SUBMIT, FIRE]);
    expect(recordCalls()).toHaveLength(0);
    const sent = view.onSent.mock.calls[0]?.[0] as LocalOrder;
    expect(sent.snapshot?.paymentStatus).toBe('UNPAID');
  });

  // Note 11 (owner, 2026-11-25): an On hold button on the order screen, beside Finish & pay.
  it('the order screen row has On hold, which lists the held orders and opens one', async () => {
    install();
    hub.on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [] } }));
    const onOpenOrder = vi.fn();
    renderEntry({ sp1: true, onOpenOrder });
    const row = within(screen.getByRole('group', { name: 'Order actions' }));
    fireEvent.click(row.getByRole('button', { name: /^On hold/ }));
    expect(await screen.findByRole('dialog', { name: 'On hold' })).toBeTruthy();
    expect(await screen.findByText('No orders on hold.')).toBeTruthy();
  });

  it('pickup and dine-in keep Cash and On hold, and are never offered Cash (driver collects)', async () => {
    for (const type of ['PICKUP', 'DINE_IN'] as const) {
      snapshot = startingOrder({
        fulfillment: type === 'DINE_IN' ? { type, tableNumber: '4' } : { type },
      });
      install();
      const view = renderEntry();
      fireEvent.click(finishButton());
      await sheet();
      const group = within(screen.getByRole('group', { name: 'How it is paid' }));
      expect(group.getByRole('button', { name: /^Cash(?! \()/ })).toBeTruthy();
      expect(group.getByRole('button', { name: /^On hold/ })).toBeTruthy();
      expect(group.queryByRole('button', { name: /^Cash \(driver collects\)/ })).toBeNull();
      view.unmount();
    }
  });

  // Note 3 (2026-11-25), replacing Q-83's counter cash in Finish & pay: even when the hub says
  // the counter may take a delivery's cash, Finish & pay sends it for the driver to collect.
  // The Pay sheet on a sent order keeps counter cash (pay-sheet.test.tsx).
  it('a delivery on no run: still no counter Cash, and the hub is not asked; Cash (driver collects) records nothing', async () => {
    snapshot = startingOrder({ fulfillment: { type: 'DELIVERY' } });
    install();
    hub.on('GET', TENDERS, () => ({
      status: 200,
      body: {
        payments: [],
        dueCents: snapshot.quote.ok ? snapshot.quote.totalCents : 0,
        orderRevision: snapshot.revision,
        counterCashAllowed: true,
      },
    }));
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    const group = within(screen.getByRole('group', { name: 'How it is paid' }));
    expect(group.queryByRole('button', { name: /^Cash(?! \()/ })).toBeNull();
    expect(
      screen.queryByText('This delivery has left with its driver, who collects its cash.'),
    ).toBeNull();
    fireEvent.keyDown(window, { key: 'F1' });
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(hub.calls.filter((c) => c.url === TENDERS)).toHaveLength(0);
    expect(recordCalls()).toHaveLength(0);
  });

  it('a delivery: Credit is still recorded at the counter (charged on the shop terminal)', async () => {
    snapshot = startingOrder({ fulfillment: { type: 'DELIVERY' } });
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.keyDown(window, { key: 'F2' });
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(recordCalls()[0]?.body).toMatchObject({ tender: 'CREDIT', amountCents: 932 });
    });
  });

  it('without the payment permission only On hold is offered', async () => {
    install();
    renderEntry({ canRecordPayment: false });
    fireEvent.click(finishButton());
    await sheet();
    const group = within(screen.getByRole('group', { name: 'How it is paid' }));
    expect(group.queryByRole('button', { name: /^Cash/ })).toBeNull();
    expect(group.queryByRole('button', { name: /^Credit/ })).toBeNull();
    expect(group.getByRole('button', { name: /^On hold/ })).toBeTruthy();
  });

  it('while Done is on its way the sheet cannot be closed and nothing can be pressed twice', async () => {
    install();
    const base = createOrderClient(memoryOutbox());
    let finishSend!: (result: SendResult) => void;
    const send = vi.fn(
      () =>
        new Promise<SendResult>((resolve) => {
          finishSend = resolve;
        }),
    );
    const client: OrderClient = { ...base, send };
    const view = renderEntry({ client });
    fireEvent.click(finishButton());
    const open = await sheet();
    fireEvent.click(method('On hold'));
    fireEvent.click(doneButton());
    fireEvent.keyDown(open, { key: 'Escape' });
    fireEvent.click(open);
    fireEvent.click(within(open).getByRole('button', { name: /Close/ }));
    fireEvent.click(doneButton());
    expect(screen.getByRole('dialog', { name: 'Finish & pay' })).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishSend({
        order: localFromSnapshot({ ...snapshot, revision: 4, fulfillmentStatus: 'IN_PRODUCTION' }),
        queued: false,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
  });

  it('keyboard: Ctrl+S opens it, F1 is Cash, digits type the amount, Enter is Done and then goes on', async () => {
    install();
    const view = renderEntry();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await sheet();
    fireEvent.keyDown(document.body, { key: 'F1' });
    expect(method('Cash').getAttribute('aria-pressed')).toBe('true');
    for (const key of ['2', '0', '0', '0']) fireEvent.keyDown(document.body, { key });
    expect(screen.getByLabelText('Cash handed over', { selector: 'output' }).textContent).toBe(
      '$20.00',
    );
    fireEvent.keyDown(document.body, { key: 'Enter' });
    await within(await sheet()).findByText('$0.68');
    fireEvent.keyDown(document.body, { key: 'Enter' });
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(recordCalls()[0]?.body).toMatchObject({ tender: 'CASH', tenderedCents: 2000 });
    // F2 and F3 are Credit and On hold.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keyboard: F2 is Credit and F3 is On hold', async () => {
    install();
    renderEntry();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await sheet();
    fireEvent.keyDown(document.body, { key: 'F2' });
    expect(method('Credit').getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'F3' });
    expect(method('On hold').getAttribute('aria-pressed')).toBe('true');
    expect(method('Credit').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('Finish & pay: review fixes (wave 17)', () => {
  /** Another terminal added a drink: $9.32 becomes $10.32 at the next revision. */
  const grown = (): OrderSnapshot => ({
    ...snapshot,
    revision: snapshot.revision + 1,
    quote: { ...QuoteOkSchema.parse(snapshot.quote), totalCents: 1032 },
  });

  it('the order is replaced while choosing: the choice is cleared, and Done records the new total once', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    expect(method('Credit').getAttribute('aria-pressed')).toBe('true');
    snapshot = grown();
    act(() => {
      view.onOrderChanged(localFromSnapshot(snapshot));
    });
    const open = await sheet();
    expect(
      await within(open).findByText('This order changed. Check the total and choose again.'),
    ).toBeTruthy();
    expect(method('Credit').getAttribute('aria-pressed')).toBe('false');
    expect(doneButton().hasAttribute('disabled')).toBe(true);
    fireEvent.click(method('Credit'));
    expect(screen.getByLabelText('Credit charged', { selector: 'output' }).textContent).toBe(
      '$10.32',
    );
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(recordCalls()).toHaveLength(1);
    expect(recordCalls()[0]?.body).toMatchObject({ amountCents: 1032, dueCents: 1032 });
  });

  it('Cash with the FIRE refused: the payment is recorded, the sheet stays saying the kitchen does not have it, and Send to kitchen again fires only', async () => {
    install();
    let fires = 0;
    hub.on('POST', FIRE, () => {
      fires += 1;
      if (fires === 1) return envelope(409, 'ORDER_TRANSITION_INVALID', 'The kitchen is closed');
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'IN_PRODUCTION',
      };
      return { status: 200, body: snapshot };
    });
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/kitchen does NOT have it yet/)).toBeTruthy();
    expect(within(open).getByText('Paid in cash. Recorded.')).toBeTruthy();
    expect(within(open).queryByText(/The order is in the kitchen/)).toBeNull();
    expect(recordCalls()).toHaveLength(1);
    // A toast does not dismiss it, and Enter does not leave.
    fireEvent.keyDown(window, { key: 'Enter' });
    await act(() => Promise.resolve());
    expect(screen.getByRole('dialog', { name: 'Finish & pay' })).toBeTruthy();
    expect(view.onSent).not.toHaveBeenCalled();
    fireEvent.click(within(open).getByRole('button', { name: 'Send to kitchen again' }));
    expect(await within(open).findByText('The order is in the kitchen.')).toBeTruthy();
    const fireCalls = hub.callsTo('POST', FIRE);
    expect(fireCalls).toHaveLength(2);
    // The retry names the order as it is now (after the payment), not the old revision.
    expect(fireCalls[1]?.body).toEqual({ expectedRevision: 4, action: 'FIRE' });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(recordCalls()).toHaveLength(1);
    fireEvent.click(within(open).getByRole('button', { name: /^Next order/ }));
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
  });

  it('On hold with the FIRE refused also stays up with Send to kitchen again', async () => {
    install();
    hub.on('POST', FIRE, envelope(409, 'ORDER_TRANSITION_INVALID', 'The kitchen is closed'));
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('On hold'));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/kitchen does NOT have it yet/)).toBeTruthy();
    expect(within(open).getByRole('button', { name: 'Send to kitchen again' })).toBeTruthy();
    fireEvent.click(within(open).getByRole('button', { name: 'Send to kitchen again' }));
    expect(await within(open).findByText(/Still not sent/)).toBeTruthy();
    expect(view.onSent).not.toHaveBeenCalled();
    expect(recordCalls()).toHaveLength(0);
  });

  it('a scheduled order is worded as scheduled, never as in the kitchen', async () => {
    snapshot = startingOrder({
      fulfillment: { type: 'PICKUP', scheduledAt: '2099-11-07T17:30:00-08:00' },
    });
    install();
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    for (const digit of ['1', '0', '0', '0'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(
      await within(open).findByText(/^Scheduled for .*; the kitchen gets it then\.$/),
    ).toBeTruthy();
    expect(within(open).queryByText(/in the kitchen/)).toBeNull();
    expect(screen.getByText(/^Order #7 scheduled for .*; the kitchen gets it then$/)).toBeTruthy();
    expect(screen.queryByText(/sent to the kitchen/)).toBeNull();
    expect(hub.callsTo('POST', FIRE)).toHaveLength(0);
  });

  it('a 403 is a refusal in its own words: nothing recorded, no retry of that press', async () => {
    install();
    recordAnswer = () => envelope(403, 'PERMISSION_DENIED', 'Not allowed');
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/may not record payments/)).toBeTruthy();
    expect(within(open).queryByText(/did not answer/)).toBeNull();
    expect(within(open).queryByRole('button', { name: 'Record payment' })).toBeNull();
    expect(recordCalls()).toHaveLength(1);
  });

  it('already paid or closed: one instruction, and no Record payment', async () => {
    install();
    recordAnswer = () => envelope(409, 'TENDER_ORDER_UNAVAILABLE', 'Closed');
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    const alert = await within(open).findByText(/already paid or closed/);
    expect(alert.textContent).not.toMatch(/Record payment|Close this/);
    expect(within(open).queryByRole('button', { name: 'Record payment' })).toBeNull();
  });

  it('Back to the order after no answer keeps the same press: Pay reopens it and Record payment resends it', async () => {
    install();
    let first = true;
    recordAnswer = (call) => {
      if (first) {
        first = false;
        return DOWN;
      }
      snapshot = { ...snapshot, revision: snapshot.revision + 1, paymentStatus: 'PAID' };
      return saved(call.body as { tender: 'CREDIT'; amountCents: number });
    };
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    await within(open).findByText(/payment is not recorded yet/i);
    fireEvent.click(within(open).getByRole('button', { name: 'Back to the order' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Pay' }));
    const again = await sheet();
    fireEvent.click(within(again).getByRole('button', { name: 'Record payment' }));
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    const records = recordCalls();
    expect(records).toHaveLength(2);
    expect(records[1]?.headers['idempotency-key']).toBe(records[0]?.headers['idempotency-key']);
    expect(records[1]?.body).toEqual(records[0]?.body);
    expect(hub.callsTo('GET', TENDERS)).toHaveLength(1);
  });

  it('someone else signed in when the send returns: the payment is NOT recorded, and the toast says where to record it', async () => {
    install();
    setStaffToken('first-cashier'); // secret-scan: allow (a made-up test session)
    const base = createOrderClient(memoryOutbox());
    const client: OrderClient = {
      ...base,
      send: async (order) => {
        const result = await base.send(order);
        setStaffToken('second-cashier'); // secret-scan: allow (a made-up test session)
        return result;
      },
    };
    const onPaymentTaken = vi.fn();
    const view = renderEntry({ client, onPaymentTaken });
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    fireEvent.click(doneButton());
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Payment NOT recorded')).toBeTruthy();
    expect(screen.getByText(/Record the payment from Orders \(F9\)/)).toBeTruthy();
    expect(hub.calls.filter((c) => c.url === RECORD || c.url === TENDERS)).toHaveLength(0);
    // R-76: the money was taken whoever is signed in now, so the terminal is told.
    expect(onPaymentTaken.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { orderId: ORDER_ID, method: 'CASH', amountCents: 932, items: ['Bread Sticks'] },
    ]);
  });

  it('Escape on the change due goes on to the next order, as Next order does', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    for (const digit of ['1', '0', '0', '0'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(doneButton());
    const open = await sheet();
    await within(open).findByText('$0.68');
    fireEvent.keyDown(open, { key: 'Escape' });
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(recordCalls()).toHaveLength(1);
  });

  it('a part payment by Credit keeps the order on screen with Pay for the rest', async () => {
    install();
    recordAnswer = (call) => {
      const body = call.body as { amountCents: number };
      snapshot = { ...snapshot, revision: snapshot.revision + 1, paymentStatus: 'PARTIALLY_PAID' };
      return {
        status: 201,
        body: {
          ...(saved({ tender: 'CREDIT', amountCents: body.amountCents }).body as object),
          remainingCents: 932 - body.amountCents,
        },
      };
    };
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    for (const digit of ['5', '0', '0'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(await within(open).findByText(/Still due \$4\.32/)).toBeTruthy();
    expect(within(open).getByText('Part paid by credit card. Recorded.')).toBeTruthy();
    expect(recordCalls()[0]?.body).toMatchObject({ amountCents: 500, dueCents: 932 });
    // Enter and Escape do not leave an order that still owes money.
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(open, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
    });
    expect(view.onSent).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Pay' })).toBeTruthy();
    expect(recordCalls()).toHaveLength(1);
  });

  it('a retry after a timeout whose first request was recorded: the hub replays it, recorded once', async () => {
    install();
    const ledger = new Map<string, FakeResponse>();
    let answered = false;
    recordAnswer = (call) => {
      const key = (call as { headers?: Record<string, string> }).headers?.['idempotency-key'] ?? '';
      const before = ledger.get(key);
      if (before !== undefined) return before;
      snapshot = { ...snapshot, revision: snapshot.revision + 1, paymentStatus: 'PAID' };
      const recorded = saved(call.body as { tender: 'CREDIT'; amountCents: number });
      ledger.set(key, recorded);
      // Recorded, but the answer is lost on the way back.
      if (!answered) {
        answered = true;
        return DOWN;
      }
      return recorded;
    };
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    fireEvent.click(doneButton());
    const open = await sheet();
    await within(open).findByText(/payment is not recorded yet/i);
    fireEvent.click(within(open).getByRole('button', { name: 'Record payment' }));
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(recordCalls()).toHaveLength(2);
    expect(ledger.size).toBe(1);
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
  });
});

describe('Finish & pay: presses that race the screen (wave 17 review)', () => {
  it('two Done presses in the same tick, before any re-render: one submit, one FIRE, one tender', async () => {
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Cash'));
    const done = doneButton();
    // Both land before React re-renders: the button is still enabled for the second one.
    act(() => {
      done.click();
      done.click();
      fireEvent.keyDown(window, { key: 'Enter' });
    });
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(hub.callsTo('POST', FIRE)).toHaveLength(1);
    expect(recordCalls()).toHaveLength(1);
  });

  it('the order is replaced and Done pressed before the sheet has cleared the choice: nothing is sent or recorded', async () => {
    install();
    let setOrder!: (order: LocalOrder) => void;
    const onSent = vi.fn();
    const client = createOrderClient(memoryOutbox());
    function Harness() {
      const [order, set] = useState(() => localFromSnapshot(snapshot));
      setOrder = set;
      return (
        <ToastProvider>
          <OrderEntryScreen
            order={order}
            menu={menu}
            client={client}
            canRecordPayment
            onOrderChanged={set}
            onSent={onSent}
            onDone={vi.fn()}
            onDiscarded={vi.fn()}
          />
        </ToastProvider>
      );
    }
    render(<Harness />);
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(method('Credit'));
    const done = doneButton();
    snapshot = {
      ...snapshot,
      revision: snapshot.revision + 1,
      quote: { ...QuoteOkSchema.parse(snapshot.quote), totalCents: 1032 },
    };
    // Outside act, so React commits the new order and runs the sheet's effect later, in
    // its own task. The press lands in between: after the new total is on screen, before
    // the effect has cleared the choice. Only the check Done itself makes can stop it.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    let pressedBeforeEffect = false;
    try {
      await new Promise<void>((resolve) => {
        const watch = new MutationObserver(() => {
          const text = document.body.textContent;
          if (!text.includes('$10.32')) return;
          watch.disconnect();
          pressedBeforeEffect = !text.includes('This order changed');
          done.click();
          resolve();
        });
        watch.observe(document.body, { subtree: true, childList: true, characterData: true });
        setOrder(localFromSnapshot(snapshot));
      });
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(pressedBeforeEffect).toBe(true);
    const open = await sheet();
    expect(
      await within(open).findByText('This order changed. Check the total and choose again.'),
    ).toBeTruthy();
    await act(() => Promise.resolve());
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    expect(hub.calls.filter((c) => c.url === RECORD || c.url === TENDERS)).toHaveLength(0);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('the sheet itself refuses Escape, the X and the backdrop while Done is working', () => {
    const onClose = vi.fn();
    render(
      <FinishPaySheet
        order={localFromSnapshot(snapshot)}
        lines={[]}
        offers={{ cash: true, credit: true, card: false }}
        stage={{ kind: 'working' }}
        onDone={vi.fn()}
        onRecordAgain={vi.fn()}
        onSendToKitchen={vi.fn()}
        onNext={vi.fn()}
        onClose={onClose}
      />,
    );
    const open = screen.getByRole('dialog', { name: 'Finish & pay' });
    fireEvent.keyDown(open, { key: 'Escape' });
    fireEvent.click(within(open).getByRole('button', { name: /Close/ }));
    fireEvent.click(open);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Finish & pay' })).toBeTruthy();
  });

  it('Escape and the X while Done is in flight on the screen: the sheet stays up, no extra call', async () => {
    install();
    const base = createOrderClient(memoryOutbox());
    let finishSend!: (result: SendResult) => void;
    const send = vi.fn(
      () =>
        new Promise<SendResult>((resolve) => {
          finishSend = resolve;
        }),
    );
    const view = renderEntry({ client: { ...base, send } });
    fireEvent.click(finishButton());
    const open = await sheet();
    fireEvent.click(method('On hold'));
    fireEvent.click(doneButton());
    const before = hub.calls.length;
    fireEvent.keyDown(open, { key: 'Escape' });
    fireEvent.click(within(open).getByRole('button', { name: /Close/ }));
    expect(screen.getByRole('dialog', { name: 'Finish & pay' })).toBeTruthy();
    expect(hub.calls.length).toBe(before);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishSend({
        order: localFromSnapshot({ ...snapshot, revision: 4, fulfillmentStatus: 'IN_PRODUCTION' }),
        queued: false,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
  });
});
