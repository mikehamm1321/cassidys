import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { boardActions } from '../src/board/actions';
import type { LocalOrder } from '../src/outbox/types';
import { FakeHub, draftSnapshot, envelope, pricedLine } from './fake-hub';

const menu = cassidysMenu('loc_hub');

function summary(over: Partial<OrderSummary> & { id: string }): OrderSummary {
  return {
    revision: 3,
    channel: 'COUNTER',
    fulfillmentStatus: 'ACCEPTED',
    paymentStatus: 'UNPAID',
    displayNumber: 1,
    businessDate: '2026-11-07',
    createdAt: '2026-11-07T18:00:00.000Z',
    updatedAt: '2026-11-07T18:05:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 987,
    lineCount: 1,
    ...over,
  };
}

const READY = summary({
  id: 'o-ready',
  displayNumber: 12,
  fulfillmentStatus: 'READY',
  totalCents: 3763,
});
const DRAFT = summary({
  id: 'o-draft',
  displayNumber: null,
  fulfillmentStatus: 'DRAFT',
  totalCents: 0,
});
const DONE = summary({
  id: 'o-done',
  displayNumber: 9,
  fulfillmentStatus: 'PICKED_UP',
  totalCents: 800,
});
const COOKING = summary({
  id: 'o-deliv',
  displayNumber: 13,
  fulfillmentType: 'DELIVERY',
  fulfillmentStatus: 'IN_PRODUCTION',
  totalCents: 2500,
});
const ORDERS: OrderSummary[] = [
  READY,
  COOKING,
  summary({
    id: 'o-later',
    displayNumber: 14,
    fulfillmentStatus: 'ACCEPTED',
    scheduledAt: '2026-11-07T23:30:00.000Z',
    totalCents: 1500,
  }),
  DRAFT,
  DONE,
];

/** A hub that filters the list by the `status` query the way the real one does. */
function installList(hub: FakeHub, orders = ORDERS): void {
  hub.on('GET', '/v1/orders', (call) => {
    const query = new URL(call.url, 'http://hub').searchParams.get('status');
    const scheduled = new URL(call.url, 'http://hub').searchParams.get('scheduled');
    const channel = new URL(call.url, 'http://hub').searchParams.get('channel');
    const statuses = query === null || query === '' ? [] : query.split(',');
    return {
      status: 200,
      body: {
        orders: orders.filter(
          (o) =>
            (statuses.length === 0 || statuses.includes(o.fulfillmentStatus)) &&
            (channel === null || o.channel === channel) &&
            (scheduled === 'ONLY'
              ? o.scheduledAt !== null
              : scheduled === 'NONE'
                ? o.scheduledAt === null
                : true),
        ),
      },
    };
  });
}

function snapshotFor(s: OrderSummary): OrderSnapshot {
  const base = draftSnapshot(
    { type: s.fulfillmentType, ...(s.scheduledAt === null ? {} : { scheduledAt: s.scheduledAt }) },
    s.revision,
  ) as unknown as OrderSnapshot;
  const line = {
    lineId: 'l-1',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  const priced = pricedLine(menu, line, 849);
  return {
    ...base,
    id: s.id,
    fulfillmentStatus: s.fulfillmentStatus,
    displayNumber: s.displayNumber,
    cart: { ...base.cart, lines: [line] },
    quote: { ...base.quote, lines: [priced], subtotalCents: 849, taxCents: 83, totalCents: 932 },
  };
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function renderBoard(refreshKey = 0, pollMs?: number) {
  const onOpenOrder = vi.fn();
  const onBack = vi.fn();
  const ui = (key: number) => (
    <ToastProvider>
      <OrdersBoard refreshKey={key} pollMs={pollMs} onOpenOrder={onOpenOrder} onBack={onBack} />
    </ToastProvider>
  );
  const result = render(ui(refreshKey));
  return {
    ...result,
    onOpenOrder,
    onBack,
    bump: (key: number) => {
      result.rerender(ui(key));
    },
  };
}

const rows = () => within(screen.getByRole('list', { name: 'Orders' })).queryAllByRole('button');
const chip = (group: string, label: string) =>
  within(screen.getByRole('group', { name: group })).getByRole('button', { name: label });

describe('a completed order on the board keeps its payment record (M6-T06c2)', () => {
  const done = summary({
    id: '019a4b2c-0000-7000-8000-0000000000d9',
    fulfillmentStatus: 'COMPLETED',
    paymentStatus: 'PAID',
    displayNumber: 41,
  });
  const mount = (
    props: { canSeePayments?: boolean; canRefund?: boolean },
    paymentStatus = 'PAID',
  ) => {
    installList(hub, [{ ...done, paymentStatus: paymentStatus as OrderSummary['paymentStatus'] }]);
    hub
      .on('GET', `/v1/orders/${done.id}`, {
        status: 200,
        body: { ...snapshotFor(done), revision: 5, paymentStatus },
      })
      .on('GET', `/v1/orders/${done.id}/tenders`, {
        status: 200,
        body: {
          payments: [
            {
              paymentId: '019a4b2c-0000-7000-8000-0000000000c1',
              tender: 'CASH',
              amountCents: 932,
              recordedAt: '2026-11-11T19:12:00.000Z',
              recordedBy: 'Sam',
              undone: false,
              canUndo: false,
              refunds: [],
              refundedCents: 0,
              canRefund: true,
            },
          ],
        },
      })
      .install();
    render(
      <ToastProvider>
        <OrdersBoard
          refreshKey={0}
          initialFilter="DONE"
          onOpenOrder={vi.fn()}
          onBack={vi.fn()}
          {...props}
        />
      </ToastProvider>,
    );
  };
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /#41/ }));
    await screen.findByText('Completed');
  };

  it('a manager opens Payment from the completed order and can record a refund there', async () => {
    mount({ canSeePayments: true, canRefund: true });
    await open();
    expect(screen.getByText(/Paid/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Payment' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment record · order #41' });
    expect(await within(sheet).findByRole('button', { name: 'Record a refund' })).toBeTruthy();
  });

  it('a cashier sees the record without the refund button; staff who cannot record payments see no Payment', async () => {
    mount({ canSeePayments: true });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Payment' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment record · order #41' });
    await within(sheet).findByText(/A manager signs in to record a refund/);
    expect(within(sheet).queryByRole('button', { name: 'Record a refund' })).toBeNull();
  });

  it('shows no Payment for staff who cannot record payments, or on an unpaid order', async () => {
    mount({});
    await open();
    expect(screen.queryByRole('button', { name: 'Payment' })).toBeNull();
  });

  it('prints the receipt from the order sheet, one request per press', async () => {
    hub.on('POST', `/v1/orders/${done.id}/receipt`, {
      status: 201,
      body: { jobId: '019a4b2c-0000-7000-8000-0000000000f1', printerName: 'Counter' },
    });
    mount({ canSeePayments: true });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Receipt' }));
    expect(await screen.findByText('Receipt sent to the printer.')).toBeTruthy();
    expect(hub.calls.filter((c) => c.url.endsWith('/receipt'))).toHaveLength(1);
  });

  it('shows no Receipt to staff who cannot take payment', async () => {
    mount({});
    await open();
    expect(screen.queryByRole('button', { name: 'Receipt' })).toBeNull();
  });

  it('shows no Payment on a completed order nothing was recorded on', async () => {
    mount({ canSeePayments: true, canRefund: true }, 'UNPAID');
    await open();
    expect(screen.queryByRole('button', { name: 'Payment' })).toBeNull();
  });
});

describe('board actions follow the lifecycle table', () => {
  it('offers only the steps the hub would accept for the status and type', () => {
    expect(boardActions('ACCEPTED', 'PICKUP').map((a) => a.action)).toEqual(['FIRE']);
    expect(boardActions('READY', 'PICKUP').map((a) => a.action)).toEqual(['PICKED_UP']);
    expect(boardActions('READY', 'DINE_IN').map((a) => a.action)).toEqual(['SERVED']);
    expect(boardActions('READY', 'DELIVERY').map((a) => a.action)).toEqual(['OUT_FOR_DELIVERY']);
    expect(boardActions('OUT_FOR_DELIVERY', 'DELIVERY').map((a) => a.action)).toEqual([
      'DELIVERED',
    ]);
    expect(boardActions('PICKED_UP', 'PICKUP').map((a) => a.action)).toEqual(['COMPLETED']);
    expect(boardActions('DRAFT', 'PICKUP')).toEqual([]);
    expect(boardActions('COMPLETED', 'PICKUP')).toEqual([]);
  });
});

describe('open orders board (M3-T14)', () => {
  it('shows an unpriceable draft without inventing a zero total', async () => {
    const pending = summary({ ...DRAFT, totalCents: null, fulfillmentType: 'DELIVERY' });
    installList(hub, [pending]);
    hub.install();
    renderBoard();
    fireEvent.click(chip('Status', 'Drafts'));
    expect(await screen.findByText('Price not ready')).toBeTruthy();
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(rows()).toHaveLength(1);
  });
  it('shows the persisted hub estimate in the shop timezone', async () => {
    installList(hub, [
      summary({
        id: 'estimate',
        displayNumber: 55,
        promisedAt: '2030-03-10T10:35:00.000Z',
        scheduleTimeZone: 'America/Los_Angeles',
      }),
    ]);
    hub.install();
    renderBoard();
    expect(await screen.findByText(/Estimated by: 3:35 AM/)).toBeTruthy();
  });
  it('does not let an older response replace the newly selected scheduled page', async () => {
    let resolveOld!: (value: Response) => void;
    const old = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    globalThis.fetch = vi
      .fn()
      .mockImplementationOnce(() => old)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ orders: [ORDERS[2]] }), { status: 200 }),
      );
    renderBoard();
    fireEvent.click(chip('Time', 'Scheduled'));
    await screen.findByText('#14');
    resolveOld(new Response(JSON.stringify({ orders: [READY] }), { status: 200 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText('#14')).toBeTruthy();
    expect(screen.queryByText(`#${READY.displayNumber}`)).toBeNull();
  });
  it('requests the scheduled page and shows its date, kitchen start and actionable send problem', async () => {
    installList(hub, [
      summary({
        id: 'o-scheduled',
        displayNumber: 51,
        scheduledAt: '2026-11-07T23:30:00.000Z',
        scheduledFireAt: '2026-11-07T23:15:00.000Z',
        scheduleIssue: 'Kitchen send retrying',
      }),
    ]);
    hub.install();
    renderBoard();
    await screen.findByText('#51');
    fireEvent.click(chip('Time', 'Scheduled'));
    await waitFor(() => {
      expect(hub.calls.some((c) => c.url.includes('scheduled=ONLY'))).toBe(true);
    });
    expect(screen.getByText(/Kitchen start:/)).toBeTruthy();
    expect(screen.getByText(/Nov 7, 2026/)).toBeTruthy();
    expect(screen.getByText('Kitchen send retrying')).toBeTruthy();
  });
  // Q-79: an order taken for a later day has no number until its day.
  it('names an order taken ahead by its day, time and customer until it has a number', async () => {
    installList(hub, [
      summary({
        id: 'o-ahead',
        displayNumber: null,
        businessDate: null,
        // Saturday 21 November 2026, 6:00 PM in Watsonville.
        scheduledAt: '2026-11-22T02:00:00.000Z',
        scheduleTimeZone: 'America/Los_Angeles',
        customerName: 'Dana',
      }),
    ]);
    hub.install();
    renderBoard();
    const row = await screen.findByText('Sat 6:00 PM · Dana');
    expect(row.className).toContain('pos-board-number');
    expect(screen.queryByText(/#null|#—/)).toBeNull();
    expect(screen.getByRole('button', { name: /^Order Sat 6:00 PM · Dana, Pickup/ })).toBeTruthy();
  });
  it('starts on Open orders, asks the hub for those statuses, and filters by type and time on the terminal', async () => {
    installList(hub);
    hub.install();
    renderBoard();
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    expect(
      hub.callsTo(
        'GET',
        '/v1/orders?status=ACCEPTED%2CIN_PRODUCTION%2CREADY%2COUT_FOR_DELIVERY&limit=200',
      ),
    ).toHaveLength(1);
    // Sent and not yet paid: the row says so (wave 18).
    expect(
      screen.getByRole('button', { name: 'Order #12, Pickup, Ready, unpaid, $37.63' }),
    ).toBeTruthy();
    expect(screen.getByText(/for \d{1,2}:30/)).toBeTruthy(); // the scheduled one shows its time

    fireEvent.click(chip('Type', 'Delivery'));
    expect(rows()).toHaveLength(1);
    expect(screen.getByText('#13')).toBeTruthy();
    fireEvent.click(chip('Type', 'All types'));
    fireEvent.click(chip('Time', 'Scheduled'));
    expect(rows().map((r) => r.textContent.slice(0, 3))).toEqual(['#14']);

    fireEvent.click(chip('Status', 'Drafts'));
    await waitFor(() => {
      expect(hub.callsTo('GET', '/v1/orders?status=DRAFT&limit=200&scheduled=ONLY')).toHaveLength(
        1,
      );
    });
    fireEvent.click(chip('Time', 'Any time'));
    await waitFor(() => {
      expect(screen.getByText('—')).toBeTruthy();
    });
  });

  it('offers no Catering filter (Q-62), yet an older catering order still shows and opens with its type in words', async () => {
    const catering = summary({ id: 'o-cater', displayNumber: 21, fulfillmentType: 'CATERING' });
    installList(hub, [...ORDERS, catering]);
    hub.on('GET', `/v1/orders/${catering.id}`, { status: 200, body: snapshotFor(catering) });
    hub.install();
    renderBoard();
    await waitFor(() => {
      expect(rows()).toHaveLength(4);
    });
    const types = within(screen.getByRole('group', { name: 'Type' }));
    expect(types.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'All types',
      'Delivery',
      'Pickup',
      'Dine-in',
    ]);
    expect(types.queryByRole('button', { name: /Catering/ })).toBeNull();
    expect(chip('Type', 'All types').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(
      screen.getByRole('button', { name: 'Order #21, Catering, Accepted, unpaid, $9.87' }),
    );
    const sheet = within(await screen.findByRole('dialog'));
    await sheet.findByText(/Bread Sticks/);
    expect(screen.getByText('Order #21 · Catering')).toBeTruthy();
  });

  it('opens an order: lines, totals, and only the next step; the step posts with the expected revision', async () => {
    installList(hub);
    const ready = READY;
    hub
      .on('GET', `/v1/orders/${ready.id}`, { status: 200, body: snapshotFor(ready) })
      .on('POST', `/v1/orders/${ready.id}/fulfillment`, (call) => ({
        status: 200,
        body: {
          ...snapshotFor(ready),
          revision: (call.body as { expectedRevision: number }).expectedRevision + 1,
          fulfillmentStatus: 'PICKED_UP',
        },
      }))
      .install();
    renderBoard();
    fireEvent.click(await screen.findByRole('button', { name: /Order #12/ }));
    const sheet = within(await screen.findByRole('dialog'));
    await sheet.findByText(/Bread Sticks/);
    expect(sheet.getByText('$9.32')).toBeTruthy();
    expect(sheet.getByRole('button', { name: 'Picked up' })).toBeTruthy();
    expect(sheet.queryByRole('button', { name: 'Served' })).toBeNull();
    expect(sheet.queryByRole('button', { name: 'Fire to kitchen' })).toBeNull();

    fireEvent.click(sheet.getByRole('button', { name: 'Picked up' }));
    await screen.findByText('Order #12: Picked up');
    const post = hub.callsTo('POST', `/v1/orders/${ready.id}/fulfillment`)[0];
    expect(post?.body).toEqual({ expectedRevision: 3, action: 'PICKED_UP' });
    expect(post?.headers['idempotency-key']).toBeTruthy();
    // The sheet now shows the next step and the list was asked again.
    expect(await sheet.findByRole('button', { name: 'Complete' })).toBeTruthy();
    expect(
      hub.calls.filter((c) => c.method === 'GET' && c.url.startsWith('/v1/orders?')).length,
    ).toBe(2);
  });

  it("shows the hub's refusal when a step is not allowed yet, and reloads after a stale revision", async () => {
    installList(hub);
    const done = DONE;
    hub
      .on('GET', `/v1/orders/${done.id}`, { status: 200, body: snapshotFor(done) })
      .on(
        'POST',
        `/v1/orders/${done.id}/fulfillment`,
        envelope(409, 'PAYMENT_REQUIRED', 'Order 9 must be paid before it is completed'),
      )
      .install();
    renderBoard();
    fireEvent.click(chip('Status', 'Done'));
    fireEvent.click(await screen.findByRole('button', { name: /Order #9/ }));
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(await sheet.findByRole('button', { name: 'Complete' }));
    await screen.findByText('Order 9 must be paid before it is completed');
    expect(screen.getByText('Could not mark the order complete')).toBeTruthy();
    // The 409 made the board ask the hub for the order again.
    expect(hub.callsTo('GET', `/v1/orders/${done.id}`)).toHaveLength(2);
  });

  it('opens a draft in the order screen and goes back on Esc', async () => {
    installList(hub);
    const draft = DRAFT;
    hub.on('GET', `/v1/orders/${draft.id}`, { status: 200, body: snapshotFor(draft) }).install();
    const { onOpenOrder, onBack } = renderBoard();
    fireEvent.click(chip('Status', 'Drafts'));
    fireEvent.click(await screen.findByRole('button', { name: /Order —/ }));
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(await sheet.findByRole('button', { name: 'Open draft' }));
    expect(onOpenOrder).toHaveBeenCalledTimes(1);
    const opened = onOpenOrder.mock.calls[0]?.[0] as LocalOrder;
    expect(opened.id).toBe(draft.id);
    expect(opened.queued).toBe(0);
    // The tab it came from, so leaving the order returns there.
    expect(onOpenOrder.mock.calls[0]?.[1]).toBe('DRAFTS');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('also refetches on its own clock, so a missed realtime event is caught up', async () => {
    installList(hub);
    hub.install();
    renderBoard(0, 200);
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    const before = hub.calls.filter((c) => c.url.startsWith('/v1/orders?')).length;
    await waitFor(
      () => {
        expect(hub.calls.filter((c) => c.url.startsWith('/v1/orders?')).length).toBeGreaterThan(
          before,
        );
      },
      { timeout: 1500 },
    );
  });

  it('offers Edit order for an order the kitchen has (M3-T11), opening it in the order screen', async () => {
    installList(hub);
    const cooking = COOKING;
    hub
      .on('GET', `/v1/orders/${cooking.id}`, { status: 200, body: snapshotFor(cooking) })
      .install();
    const { onOpenOrder } = renderBoard();
    fireEvent.click(await screen.findByRole('button', { name: /Order #13/ }));
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(await sheet.findByRole('button', { name: 'Edit order' }));
    expect((onOpenOrder.mock.calls[0]?.[0] as LocalOrder).snapshot?.fulfillmentStatus).toBe(
      'IN_PRODUCTION',
    );
  });

  describe('Pay on an order that still owes (D-6)', () => {
    // Taking payment at pickup was Edit order, then Pay: two screens for the most common
    // thing done from the board (interface review 2026-11; owner 2026-11-23).
    const open = async (
      paymentStatus: OrderSummary['paymentStatus'],
      props: { canSeePayments?: boolean } = { canSeePayments: true },
      order = COOKING,
    ) => {
      installList(hub, [{ ...order, paymentStatus }]);
      hub
        .on('GET', `/v1/orders/${order.id}`, {
          status: 200,
          body: { ...snapshotFor(order), paymentStatus },
        })
        .install();
      const onOpenOrder = vi.fn();
      render(
        <ToastProvider>
          <OrdersBoard refreshKey={0} onOpenOrder={onOpenOrder} onBack={vi.fn()} {...props} />
        </ToastProvider>,
      );
      fireEvent.click(await screen.findByRole('button', { name: /Order #13/ }));
      const sheet = within(await screen.findByRole('dialog'));
      await sheet.findByRole('button', { name: 'Edit order' });
      return { sheet, onOpenOrder };
    };

    it('opens the order with its pay sheet, for staff who may record payments', async () => {
      const { sheet, onOpenOrder } = await open('UNPAID');
      fireEvent.click(sheet.getByRole('button', { name: 'Pay' }));
      expect(onOpenOrder).toHaveBeenCalledTimes(1);
      expect((onOpenOrder.mock.calls[0]?.[0] as LocalOrder).id).toBe(COOKING.id);
      expect(onOpenOrder.mock.calls[0]?.[2]).toBe('pay');
      // Edit order still opens it the plain way.
    });

    it('is offered on a part-paid order too', async () => {
      const { sheet } = await open('PARTIALLY_PAID');
      expect(sheet.getByRole('button', { name: 'Pay' })).toBeTruthy();
    });

    it('is not offered once paid, or to staff who may not record payments', async () => {
      const paid = await open('PAID');
      expect(paid.sheet.queryByRole('button', { name: 'Pay' })).toBeNull();
      cleanup();
      const cook = await open('UNPAID', {});
      expect(cook.sheet.queryByRole('button', { name: 'Pay' })).toBeNull();
    });
  });

  it('refetches when the shell bumps the refresh key, and keeps the list when the hub does not answer', async () => {
    installList(hub);
    hub.install();
    const { bump } = renderBoard();
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    bump(1);
    await waitFor(() => {
      expect(hub.calls.filter((c) => c.url.startsWith('/v1/orders?')).length).toBe(2);
    });
    hub.on('GET', '/v1/orders', { status: 0 }).install();
    bump(2);
    await screen.findByText(/Could not load orders from the hub/);
    expect(rows()).toHaveLength(3);
  });
});

describe('AI phone orders waiting for a check (M7-T05)', () => {
  it('lists only AI phone drafts on the AI orders tab, marked as AI phone orders', async () => {
    const ai = summary({ ...DRAFT, id: 'o-ai', channel: 'AI_PHONE', totalCents: 849 });
    installList(hub, [...ORDERS, ai]);
    hub.on('GET', `/v1/orders/${ai.id}`, { status: 200, body: snapshotFor(ai) }).install();
    const onOpenOrder = vi.fn();
    render(
      <ToastProvider>
        <OrdersBoard refreshKey={0} initialFilter="AI" onOpenOrder={onOpenOrder} onBack={vi.fn()} />
      </ToastProvider>,
    );
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    expect(rows()[0]?.getAttribute('aria-label')).toMatch(/AI phone order, Pickup, Draft/);
    expect(chip('Status', 'AI orders').getAttribute('aria-pressed')).toBe('true');
    // The hub filters by channel, before its row limit (busy counter drafts never hide AI ones).
    const asked = new URL(
      hub.calls.filter((c) => c.method === 'GET').at(-1)?.url ?? '',
      'http://hub',
    );
    expect(asked.searchParams.get('channel')).toBe('AI_PHONE');
    expect(asked.searchParams.get('status')).toBe('DRAFT');
    // Opening one reports the AI tab, so leaving the order comes back to it.
    fireEvent.click(await screen.findByRole('button', { name: /AI phone order, Pickup/ }));
    fireEvent.click(
      await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Open draft' }),
    );
    expect(onOpenOrder.mock.calls[0]?.[1]).toBe('AI');
    // The plain Drafts tab still shows every draft, AI ones marked.
    fireEvent.click(chip('Status', 'Drafts'));
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
  });
});

describe('a partly paid order says so on the board row and its sheet', () => {
  const mount = async (paymentStatus: OrderSummary['paymentStatus']) => {
    const o = summary({
      id: 'o-pp',
      displayNumber: 51,
      fulfillmentStatus: 'ACCEPTED',
      paymentStatus,
    });
    installList(hub, [o]);
    hub.on('GET', `/v1/orders/${o.id}`, {
      status: 200,
      body: { ...snapshotFor(o), paymentStatus },
    });
    hub.install();
    renderBoard();
    const row = await screen.findByRole('button', { name: /#51/ });
    return row;
  };

  it('shows Partly paid on the row and in the sheet', async () => {
    const row = await mount('PARTIALLY_PAID');
    expect(within(row).getByText(/Partly paid/)).toBeTruthy();
    fireEvent.click(row);
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByText('Accepted');
    expect(within(sheet).getByText(/Partly paid/)).toBeTruthy();
  });

  it('a part-paid row and an unpaid row share the owed style family', async () => {
    const row = await mount('PARTIALLY_PAID');
    expect(row.querySelector('.pos-board-owed.pos-board-partpaid')?.textContent).toBe(
      ' · Partly paid',
    );
  });

  it.each(['UNPAID', 'PAID'] as const)('shows nothing of the kind when %s', async (status) => {
    const row = await mount(status);
    expect(within(row).queryByText(/Partly paid/)).toBeNull();
    fireEvent.click(row);
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByText('Accepted');
    expect(within(sheet).queryByText(/Partly paid/)).toBeNull();
  });
});

describe('an order sent unpaid (On hold) says Unpaid on the board', () => {
  const mount = async (
    fulfillmentStatus: OrderSummary['fulfillmentStatus'],
    paymentStatus: OrderSummary['paymentStatus'],
  ) => {
    const o = summary({ id: 'o-hold', displayNumber: 61, fulfillmentStatus, paymentStatus });
    installList(hub, [o]);
    hub.on('GET', `/v1/orders/${o.id}`, {
      status: 200,
      body: { ...snapshotFor(o), paymentStatus },
    });
    hub.install();
    renderBoard();
    // The All filter, so drafts and cancelled orders are listed too.
    fireEvent.click(await screen.findByRole('button', { name: 'All' }));
    return screen.findByRole('button', { name: /Order #61/ });
  };

  it('on the row, in its spoken name and in its sheet', async () => {
    const row = await mount('ACCEPTED', 'UNPAID');
    expect(row.getAttribute('aria-label')).toBe('Order #61, Pickup, Accepted, unpaid, $9.87');
    expect(row.querySelector('.pos-board-owed.pos-board-unpaid')?.textContent).toBe(' · Unpaid');
    fireEvent.click(row);
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByText('Accepted');
    expect(within(sheet).getByText(/Unpaid/)).toBeTruthy();
  });

  it.each([
    ['CANCELLED', 'UNPAID'],
    ['ACCEPTED', 'PAID'],
    ['ACCEPTED', 'COMPED'],
    ['COMPLETED', 'PAID'],
    ['READY', 'REFUNDED'],
  ] as const)('nothing on a %s order that is %s', async (status, payment) => {
    const row = await mount(status, payment);
    expect(within(row).queryByText(/Unpaid/)).toBeNull();
    expect(row.getAttribute('aria-label')).not.toMatch(/unpaid/);
  });
});

// R-76: money taken for an order while the hub was away is said on its row, in words.
describe('an order whose payment was taken and not recorded says so on its row (R-76)', () => {
  it('shows "Cash taken, not recorded" on that row only, and in its spoken name', async () => {
    installList(hub);
    hub.install();
    render(
      <ToastProvider>
        <OrdersBoard
          refreshKey={0}
          onOpenOrder={vi.fn()}
          onBack={vi.fn()}
          takenPayments={[
            {
              orderId: COOKING.id,
              method: 'CASH',
              amountCents: 2000,
              takenAt: '2026-11-07T23:00:00.000Z',
              takenBy: 'Dana',
              items: ['Large Pepperoni'],
            },
          ]}
        />
      </ToastProvider>,
    );
    const row = await screen.findByRole('button', { name: /^Order #13,/ });
    expect(within(row).getByText(/Cash taken, not recorded/)).toBeTruthy();
    expect(row.getAttribute('aria-label')).toMatch(/cash taken, not recorded, /);
    const others = rows().filter((r) => r !== row);
    expect(others.length).toBeGreaterThan(0);
    for (const other of others) {
      expect(within(other).queryByText(/taken, not recorded/)).toBeNull();
      expect(other.getAttribute('aria-label')).not.toMatch(/taken, not recorded/);
    }
  });
});
