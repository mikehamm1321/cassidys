import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { Shell } from '../src/shell/Shell';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore, TakenPayment } from '../src/outbox/types';
import { localFromSnapshot } from '../src/sync';
import {
  DEVICE_TOKEN,
  DOWN,
  FakeHub,
  ORDER_ID,
  PRINCIPAL,
  draftSnapshot,
  loginResponse,
  pricedLine,
} from './fake-hub';

/**
 * R-76: Cash or Credit taken while the hub was away used to be said once, in a toast or on a
 * sheet. The terminal now keeps saying it, on every screen and across a reload, until a
 * person removes the reminder. It records nothing itself and never removes a reminder
 * itself: an order the hub shows paid may have been paid twice (independent review).
 */
const DEVICE_KEY = 'cassidys.pos.deviceToken';
const menu = cassidysMenu('loc_hub');
const SUBMIT = `/v1/orders/${ORDER_ID}/submit`;
const sticks = {
  lineId: 'l1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

/** A priced pickup draft: one bread sticks at $8.49, tax $0.83, total $9.32. */
function order(over: Partial<OrderSnapshot> = {}): OrderSnapshot {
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
/** The order as the hub has it once it was sent: order #7, in the kitchen. */
const sent = (over: Partial<OrderSnapshot> = {}) =>
  order({ fulfillmentStatus: 'IN_PRODUCTION', displayNumber: 7, ...over });

const note: TakenPayment = {
  orderId: ORDER_ID,
  method: 'CASH',
  amountCents: 932,
  takenAt: '2026-11-24T02:42:00.000Z',
  takenBy: 'Dana',
  items: ['Bread Sticks'],
};

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A cashier: may record payments (the plain test sign-in may not). */
function asCashier(): void {
  const permissions = ['ORDER_CREATE', 'ORDER_EDIT', 'PAYMENT_RECORD'];
  const login = loginResponse();
  const body = login.body as { session: object };
  hub.on('POST', '/v1/auth/pin', {
    ...login,
    body: { ...body, session: { ...body.session, permissions } },
  });
  hub.on('GET', '/v1/auth/session', { status: 200, body: { ...PRINCIPAL, permissions } });
}

async function signedIn(outbox: OutboxStore) {
  const view = render(
    <ToastProvider>
      <Shell outbox={outbox} />
    </ToastProvider>,
  );
  await screen.findByRole('heading', { name: 'Sign in' });
  for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  return view;
}

const reminder = () => screen.findByRole('region', { name: 'Payments taken, not recorded' });
const noReminder = () =>
  screen.queryByRole('region', { name: 'Payments taken, not recorded' }) === null;
/** The hub is reached with the order standing as given: the reminder as it then reads. */
async function reminderFor(standing: Partial<OrderSnapshot>, outbox = memoryOutbox()) {
  await outbox.noteTakenPayment(note);
  hub.on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: sent(standing) }));
  hub.install();
  await signedIn(outbox);
  const banner = await reminder();
  await waitFor(() => {
    expect(banner.textContent).toContain('order #7');
  });
  return { banner, outbox };
}

describe('a payment taken while the hub was away stays on the terminal (R-76)', () => {
  it('Done with Cash while the send only queues: the reminder appears and outlives a reload', async () => {
    const outbox = memoryOutbox();
    await outbox.saveOpenOrder(localFromSnapshot(order()));
    hub.on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: order() }));
    hub.on('POST', SUBMIT, DOWN);
    asCashier();
    hub.install();
    const first = await signedIn(outbox);
    fireEvent.click(await screen.findByRole('button', { name: /^Finish & pay/ }));
    await screen.findByRole('dialog', { name: 'Finish & pay' });
    fireEvent.click(
      within(screen.getByRole('group', { name: 'How it is paid' })).getByRole('button', {
        name: /^Cash/,
      }),
    );
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Finish & pay' })).getByRole('button', {
        name: /^Done/,
      }),
    );
    const banner = await reminder();
    expect(banner.textContent).toMatch(/Payment taken, not recorded yet\./);
    expect(banner.textContent).toMatch(/Cash, \$9\.32, taken at .* by .*: Bread Sticks/);
    // The order is still waiting on this terminal: nothing to open yet.
    expect(banner.textContent).toMatch(/has not reached the hub yet/);
    expect(within(banner).queryByRole('button', { name: 'Open the order' })).toBeNull();
    expect((await outbox.listTakenPayments()).map((t) => [t.orderId, t.method])).toEqual([
      [ORDER_ID, 'CASH'],
    ]);
    // Nothing was recorded, and nothing was asked of the tenders routes.
    expect(hub.calls.filter((c) => c.url.includes('/tenders'))).toHaveLength(0);

    // A reload (the same store, a new screen): still said.
    first.unmount();
    sessionStorage.clear();
    await signedIn(outbox);
    expect((await reminder()).textContent).toMatch(/Cash, \$9\.32/);
  });

  // The common outage case (independent review): an order with changes still waiting is
  // paid from the Pay sheet, which can only say "take the payment and record it later".
  it('the Pay sheet on an order with changes waiting: "Cash taken" makes the reminder', async () => {
    const outbox = memoryOutbox();
    const waiting = { ...localFromSnapshot(sent()), queued: 1 };
    await outbox.enqueue({
      id: 'e-1',
      orderId: ORDER_ID,
      kind: 'revise',
      path: `/v1/orders/${ORDER_ID}/revise`,
      body: { expectedRevision: 2, events: [] },
      idempotencyKey: 'k-1',
      createdAt: '2026-11-24T02:40:00.000Z',
    });
    await outbox.saveOpenOrder(waiting);
    hub.on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: sent() }));
    hub.on('POST', `/v1/orders/${ORDER_ID}/revise`, DOWN);
    asCashier();
    hub.install();
    await signedIn(outbox);
    fireEvent.click(await screen.findByRole('button', { name: /^Pay\b/ }));
    const sheet = await screen.findByRole('dialog', { name: /^Payment · order/ });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cash taken' }));
    const banner = await reminder();
    // No amount: with changes waiting the sheet does not know what is due.
    expect(banner.textContent).toMatch(
      /Payment taken, not recorded yet\. Cash, taken at .* by .*: Bread Sticks\./,
    );
    expect(banner.textContent).not.toContain('$');
    expect(banner.textContent).toMatch(/has not reached the hub yet/);
    expect((await outbox.listTakenPayments()).map((t) => [t.method, t.amountCents])).toEqual([
      ['CASH', null],
    ]);
    expect(hub.calls.filter((c) => c.method === 'POST' && c.url === '/v1/tenders')).toEqual([]);
  });

  it('once the hub has the order and it still owes: says so, names it by number, and opens it', async () => {
    const { banner, outbox } = await reminderFor({ paymentStatus: 'UNPAID' });
    expect(banner.textContent).toMatch(/order #7: Bread Sticks/);
    expect(banner.textContent).toMatch(/shows unpaid\. Open it and record the payment\./);
    fireEvent.click(within(banner).getByRole('button', { name: 'Open the order' }));
    // The order itself opens (the cashier presses Pay there); the reminder stays.
    await screen.findByRole('complementary', { name: 'Ticket' });
    expect(await outbox.listTakenPayments()).toHaveLength(1);
    expect(await reminder()).toBeTruthy();
  });

  // The reminder used to remove itself here. Paid by whom? Another terminal may have charged
  // the customer again: then the shop holds the money twice, and only a person can tell.
  it.each([
    [
      'PAID',
      /now shows this order paid\. If that is this payment, remove this reminder\. If the customer has paid twice, give one payment back first\./,
    ],
    ['PARTIALLY_PAID', /shows part of this order paid/],
    ['COMPED', /shows no charge on this order\. Give the money back/],
    ['REFUNDED', /a refund or a dispute on this order\. Check its payments with a manager/],
  ] as const)(
    'the hub shows the order %s: the reminder stays and says what that means',
    async (paymentStatus, words) => {
      const { banner, outbox } = await reminderFor({ paymentStatus });
      await waitFor(() => {
        expect(banner.textContent).toMatch(words);
      });
      expect(await outbox.listTakenPayments()).toHaveLength(1);
      expect(within(banner).getByRole('button', { name: 'Open the order' })).toBeTruthy();
    },
  );

  it('a cancelled order: the money is to be given back, and the reminder stays', async () => {
    const { banner, outbox } = await reminderFor({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'UNPAID',
    });
    await waitFor(() => {
      expect(banner.textContent).toMatch(/This order was cancelled\. Give the money back/);
    });
    expect(await outbox.listTakenPayments()).toHaveLength(1);
  });

  it('is removed by a person only after being asked, and "Keep the reminder" keeps it', async () => {
    const { banner, outbox } = await reminderFor({ paymentStatus: 'PAID' });
    fireEvent.click(within(banner).getByRole('button', { name: 'Remove this reminder' }));
    const ask = await screen.findByRole('dialog', { name: 'Remove this payment reminder?' });
    expect(ask.textContent).toMatch(/Cash, \$9\.32/);
    expect(ask.textContent).toMatch(/If the shop has money that is not recorded, keep/);
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep the reminder' }));
    expect(await outbox.listTakenPayments()).toHaveLength(1);
    expect(await reminder()).toBeTruthy();

    fireEvent.click(within(await reminder()).getByRole('button', { name: 'Remove this reminder' }));
    fireEvent.click(
      within(
        await screen.findByRole('dialog', { name: 'Remove this payment reminder?' }),
      ).getByRole('button', { name: 'Remove the reminder' }),
    );
    await waitFor(async () => {
      expect(await outbox.listTakenPayments()).toEqual([]);
    });
    await waitFor(() => {
      expect(noReminder()).toBe(true);
    });
  });

  it('an order the hub never took: the reminder says so, cannot open it, and stays', async () => {
    const outbox = memoryOutbox();
    await outbox.noteTakenPayment(note);
    // Not waiting on this terminal, and the hub does not know it.
    hub.install();
    await signedIn(outbox);
    const banner = await reminder();
    await waitFor(() => {
      expect(banner.textContent).toMatch(
        /The hub did not take this order.*Keep the money aside and tell a manager/,
      );
    });
    expect(within(banner).queryByRole('button', { name: 'Open the order' })).toBeNull();
    expect(await outbox.listTakenPayments()).toHaveLength(1);
  });

  it('asks the hub about an order once, not on every look; the Orders board marks its row', async () => {
    const { outbox } = await reminderFor({ paymentStatus: 'UNPAID' });
    const reads = () => hub.callsTo('GET', `/v1/orders/${ORDER_ID}`).length;
    const before = reads();
    expect(before).toBeGreaterThan(0);
    // The board lists the order: its row carries the same words (the shell hands them down).
    hub.on('GET', '/v1/orders', {
      status: 200,
      body: {
        orders: [
          {
            id: ORDER_ID,
            revision: 3,
            displayNumber: 7,
            businessDate: '2026-11-23',
            channel: 'POS',
            fulfillmentType: 'PICKUP',
            fulfillmentStatus: 'IN_PRODUCTION',
            paymentStatus: 'UNPAID',
            totalCents: 932,
            scheduledAt: null,
            createdAt: '2026-11-24T02:40:00.000Z',
            updatedAt: '2026-11-24T02:41:00.000Z',
            customerName: null,
            counterItems: [],
          },
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Orders/ }));
    const row = await screen.findByRole('button', { name: /^Order #7,/ });
    expect(within(row).getByText(/Cash taken, not recorded/)).toBeTruthy();
    // Moving between screens did not ask the hub about the order again.
    expect(reads()).toBe(before);
    expect(await outbox.listTakenPayments()).toHaveLength(1);
  });
});
