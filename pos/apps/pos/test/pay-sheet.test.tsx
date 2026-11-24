import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { PaySheet, cashSuggestions } from '../src/order/PaySheet';
import { DOWN, envelope, FakeHub } from './fake-hub';

const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const PAYMENT = '019a4b2c-0000-7000-8000-0000000000cc';
const TENDERS = '/v1/tenders';
const LIST = `/v1/orders/${ORDER}/tenders`;
/** The hub's answer to "what is still due, and at which revision" (M6-T07b). */
const owed = (dueCents: number, orderRevision: number) => ({
  status: 200,
  body: { payments: [], dueCents, orderRevision },
});

const saved = (tender: 'CASH' | 'CREDIT', changeCents = 0) => ({
  status: 201,
  body: {
    paymentId: PAYMENT,
    orderId: ORDER,
    orderRevision: 4,
    tender,
    amountCents: 2189,
    changeCents,
  },
});

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().on('GET', LIST, owed(2189, 3));
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

async function renderSheet(props: Partial<React.ComponentProps<typeof PaySheet>> = {}) {
  const onPaid = vi.fn();
  const onClose = vi.fn();
  render(
    <ToastProvider>
      <PaySheet
        orderId={ORDER}
        displayNumber={12}
        dueCents={2189}
        delivery={false}
        onPaid={onPaid}
        onClose={onClose}
        {...props}
      />
    </ToastProvider>,
  );
  const sheet = screen.getByRole('dialog', { name: 'Payment · order #12' });
  // M6-T07b: nothing is offered until the hub has said what is due.
  expect(within(sheet).queryByRole('button', { name: 'Credit' })).toBeNull();
  await waitFor(() => {
    expect(within(sheet).queryByText(/Asking the hub what is still due/)).toBeNull();
  });
  return { onPaid, onClose, sheet };
}
const button = (root: HTMLElement, name: string) =>
  within(root).getByRole<HTMLButtonElement>('button', { name });
const headerClose = (root: HTMLElement) => {
  const first = within(root).getAllByRole('button', { name: 'Close' })[0];
  if (!first) throw new Error('no close button');
  return first;
};
const names = (root: HTMLElement) =>
  within(root)
    .getAllByRole('button')
    .map((b) => b.textContent);

describe('cash amounts offered', () => {
  it('suggests the next bills above the amount, never the amount itself, never repeats', () => {
    expect(cashSuggestions(2189)).toEqual([2200, 2500, 3000, 4000]);
    expect(cashSuggestions(2000)).toEqual([5000, 10000]);
    expect(cashSuggestions(450)).toEqual([500, 1000, 2000, 5000]);
    expect(cashSuggestions(9999)).toEqual([10000]);
  });
});

describe('recording how an order was paid (M6-T06)', () => {
  it('cash in two taps: the amount handed over, then the change the hub worked out', async () => {
    hub.on('POST', TENDERS, saved('CASH', 1811)).install();
    const { onPaid, onClose, sheet } = await renderSheet();
    expect(within(sheet).getByText('$21.89')).toBeTruthy();
    expect(names(sheet)).toEqual([
      '✕Close',
      'Exact $21.89',
      '$22.00',
      '$25.00',
      '$30.00',
      '$40.00',
      'Other amount',
      'Credit',
      'Split',
      'Close',
    ]);
    fireEvent.click(within(sheet).getByRole('button', { name: '$40.00' }));
    expect(await within(sheet).findByText('$18.11')).toBeTruthy();
    expect(within(sheet).getByText('Paid in cash. Recorded.')).toBeTruthy();
    const call = hub.callsTo('POST', TENDERS)[0];
    // The terminal sends what it showed; the hub decides whether that is still what is due.
    expect(call?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 3,
      tender: 'CASH',
      amountCents: 2189,
      tenderedCents: 4000,
      dueCents: 2189,
    });
    expect(onPaid).toHaveBeenCalledTimes(1);
    // Recorded: only Done is left, and Enter presses it.
    expect(within(sheet).queryByRole('button', { name: '$40.00' })).toBeNull();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(1);
  });

  it('credit records a card charged on the shop terminal, with no cash amount', async () => {
    hub.on('POST', TENDERS, saved('CREDIT')).install();
    const { sheet } = await renderSheet();
    expect(
      within(sheet).getByText('Charge $21.89 on the card terminal first, then press Credit.'),
    ).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Credit' }));
    expect(await within(sheet).findByText('Paid by credit card. Recorded.')).toBeTruthy();
    expect(hub.callsTo('POST', TENDERS)[0]?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 3,
      tender: 'CREDIT',
      amountCents: 2189,
      dueCents: 2189,
    });
  });

  it('another cash amount is typed, and less than the amount due cannot be recorded', async () => {
    hub.on('POST', TENDERS, saved('CASH', 2811)).install();
    const { sheet } = await renderSheet();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Other amount' }));
    for (const digit of ['2', '0', '0', '0'])
      fireEvent.click(within(sheet).getByRole('button', { name: digit }));
    expect(within(sheet).getByText(/at least \$21\.89/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Record cash' }));
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(0);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Clear' }));
    for (const digit of ['5', '0', '0', '0'])
      fireEvent.click(within(sheet).getByRole('button', { name: digit }));
    expect(within(sheet).getByText('Change due $28.11')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Record cash' }));
    await within(sheet).findByText('Paid in cash. Recorded.');
    expect(hub.callsTo('POST', TENDERS)[0]?.body).toMatchObject({
      tender: 'CASH',
      tenderedCents: 5000,
    });
  });

  it('a delivery offers credit only: its cash is the driver`s', async () => {
    hub.install();
    const { sheet } = await renderSheet({ delivery: true });
    expect(names(sheet)).toEqual(['✕Close', 'Credit', 'Split', 'Close']);
    expect(within(sheet).getByText(/Cash for a delivery is collected by the driver/)).toBeTruthy();
  });

  it('a delivery on no run: the hub says the counter may take its cash, so Cash is offered (Q-83)', async () => {
    hub
      .on('GET', LIST, {
        status: 200,
        body: { payments: [], dueCents: 2189, orderRevision: 3, counterCashAllowed: true },
      })
      .on('POST', TENDERS, saved('CASH', 0))
      .install();
    const { sheet } = await renderSheet({ delivery: true });
    expect(names(sheet)).toEqual([
      '✕Close',
      'Exact $21.89',
      '$22.00',
      '$25.00',
      '$30.00',
      '$40.00',
      'Other amount',
      'Credit',
      'Split',
      'Close',
    ]);
    expect(within(sheet).queryByText(/driver/)).toBeNull();
    fireEvent.click(button(sheet, 'Exact $21.89'));
    expect(await within(sheet).findByText('Paid in cash. Recorded.')).toBeTruthy();
    expect(hub.callsTo('POST', TENDERS)[0]?.body).toMatchObject({ tender: 'CASH' });
  });

  it('a delivery a driver has: the hub says no, so Credit only, with one plain line why', async () => {
    hub
      .on('GET', LIST, {
        status: 200,
        body: { payments: [], dueCents: 2189, orderRevision: 3, counterCashAllowed: false },
      })
      .install();
    const { sheet } = await renderSheet({ delivery: true });
    expect(names(sheet)).toEqual(['✕Close', 'Credit', 'Split', 'Close']);
    expect(
      within(sheet).getByText('This delivery has left with its driver, who collects its cash.'),
    ).toBeTruthy();
  });

  it('the driver left with the delivery meanwhile: the hub`s refusal is shown and Cash goes away', async () => {
    const refusal =
      "This delivery is out with a driver or planned for one, so the driver collects its cash. Take Credit here, or record the cash on the driver's stop";
    hub
      .on('GET', LIST, {
        status: 200,
        body: { payments: [], dueCents: 2189, orderRevision: 3, counterCashAllowed: true },
      })
      .on('POST', TENDERS, envelope(409, 'TENDER_DRIVER_COLLECTS', refusal))
      .install();
    const { sheet } = await renderSheet({ delivery: true });
    hub.on('GET', LIST, {
      status: 200,
      body: { payments: [], dueCents: 2189, orderRevision: 3, counterCashAllowed: false },
    });
    fireEvent.click(button(sheet, 'Exact $21.89'));
    expect(await within(sheet).findByText(refusal)).toBeTruthy();
    await waitFor(() => {
      expect(within(sheet).queryByRole('button', { name: 'Exact $21.89' })).toBeNull();
    });
    // The sheet says "Asking the hub what is still due…" while its second read is on the way:
    // wait for that read's answer before counting it (on a busy PC the line below was looked
    // for a moment too early and the test failed, 2026-11-24; nothing it checks has changed).
    expect(
      await within(sheet).findByText(
        'This delivery has left with its driver, who collects its cash.',
      ),
    ).toBeTruthy();
    expect(hub.callsTo('GET', LIST)).toHaveLength(2);
    expect(button(sheet, 'Credit').disabled).toBe(false);
  });

  it('after a lost reply only the same press can be sent again, and it records once', async () => {
    hub.on('POST', TENDERS, DOWN).install();
    const { onPaid, onClose, sheet } = await renderSheet();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Exact $21.89' }));
    expect(await within(sheet).findByText(/this payment may not be recorded yet/)).toBeTruthy();
    // No other kind of payment can be chosen while the first one is unknown.
    for (const name of ['$40.00', 'Credit', 'Other amount'])
      expect(button(sheet, name).disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    // The hub is back but still finishing the first request: that is not a refusal either.
    hub.on('POST', TENDERS, {
      status: 409,
      body: {
        error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'Still working', retryable: true },
      },
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', TENDERS)).toHaveLength(2);
    });
    expect(await within(sheet).findByText(/this payment may not be recorded yet/)).toBeTruthy();
    expect(button(sheet, 'Credit').disabled).toBe(true);
    // So is a session that ended meanwhile.
    hub.on('POST', TENDERS, envelope(401, 'UNAUTHENTICATED', 'Sign in again'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', TENDERS)).toHaveLength(3);
    });
    expect(button(sheet, 'Credit').disabled).toBe(true);
    hub.on('POST', TENDERS, saved('CASH', 0));
    // An answer to a press sent again may be an old one: the sheet asks what is due now.
    hub.on('GET', LIST, owed(0, 4));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again' }));
    await within(sheet).findByText('Paid in cash. Recorded.');
    expect(hub.callsTo('GET', LIST)).toHaveLength(2);
    const calls = hub.callsTo('POST', TENDERS);
    expect(calls).toHaveLength(4);
    for (const call of calls.slice(1)) {
      expect(call.headers['idempotency-key']).toBe(calls[0]?.headers['idempotency-key']);
      expect(call.body).toEqual(calls[0]?.body);
    }
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('with the hub away the cashier can always leave: the order screen shows what was recorded', async () => {
    hub.on('POST', TENDERS, DOWN).install();
    const { onPaid, onClose, sheet } = await renderSheet();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Exact $21.89' }));
    expect(
      await within(sheet).findByText(
        /press Pay again later: the screen asks the hub what is still due/,
      ),
    ).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close and check the order' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPaid).not.toHaveBeenCalled();
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(1);
  });

  it('one press sends one request, however fast it is tapped or typed again', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    hub.on('POST', TENDERS, saved('CASH', 0)).install();
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      // Only the record is held back; the sheet's first question (what is due) is answered.
      if (args[1]?.method === 'POST') await held;
      return realFetch(...args);
    });
    const { onPaid, onClose, sheet } = await renderSheet();
    const exact = within(sheet).getByRole('button', { name: 'Exact $21.89' });
    fireEvent.click(exact);
    fireEvent.click(exact);
    fireEvent.click(within(sheet).getByRole('button', { name: '$40.00' }));
    // Closing waits for the answer too.
    fireEvent.click(headerClose(sheet));
    expect(onClose).not.toHaveBeenCalled();
    release?.();
    await within(sheet).findByText('Paid in cash. Recorded.');
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(1);
    // Enter twice closes once more at most; nothing more is recorded.
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(1);
  });

  it('a clear refusal records nothing, says why, and lets the cashier choose again', async () => {
    hub
      .on('POST', TENDERS, envelope(409, 'TENDER_CONFLICT', 'The order changed; reload it'))
      .install();
    const { onPaid, onClose, sheet } = await renderSheet();
    // M6-T07b: after a refusal the sheet asks the hub again what is due, and at which revision.
    hub.on('GET', LIST, owed(2189, 5));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Exact $21.89' }));
    expect(
      await within(sheet).findByText(/The order changed since this screen opened/),
    ).toBeTruthy();
    expect(onPaid).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(button(sheet, 'Exact $21.89').disabled).toBe(false);
    });
    hub.on('POST', TENDERS, envelope(409, 'TENDER_ORDER_UNAVAILABLE', 'Not now'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Credit' }));
    expect(await within(sheet).findByText(/already paid or closed/)).toBeTruthy();
    // A new choice is a new press: its own key, and the revision the hub just gave.
    const calls = hub.callsTo('POST', TENDERS);
    expect(calls[0]?.body).toMatchObject({ expectedRevision: 3 });
    expect(calls[1]?.body).toMatchObject({ expectedRevision: 5, amountCents: 2189 });
    expect(calls[1]?.headers['idempotency-key']).not.toBe(calls[0]?.headers['idempotency-key']);
    fireEvent.click(headerClose(sheet));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('records nothing while the order has changes the hub has not seen', async () => {
    hub.install();
    const { sheet } = await renderSheet({
      blocked: 'This order has changes still waiting for the hub.',
    });
    expect(within(sheet).getByRole('alert').textContent).toContain('still waiting for the hub');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Exact $21.89' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Credit' }));
    expect(hub.callsTo('POST', TENDERS)).toHaveLength(0);
    // Nobody to tell: no "taken" buttons without somewhere to keep the reminder.
    expect(within(sheet).queryByRole('button', { name: 'Cash taken' })).toBeNull();
  });

  // R-76 (independent review, 2026-11-23): this is the common outage case. The sheet tells
  // the cashier to take the payment and record it later; it now also lets them say so, so
  // the terminal keeps a reminder. Nothing is recorded and no amount is made up.
  it.each([
    ['Cash taken', 'CASH'],
    ['Credit taken', 'CREDIT'],
  ] as const)(
    'while changes wait for the hub, "%s" tells the terminal and closes the sheet',
    async (button, method) => {
      hub.install();
      const onTaken = vi.fn();
      const { sheet, onClose, onPaid } = await renderSheet({
        blocked:
          'This order has changes still waiting for the hub. Take the payment, and record it here once they are sent.',
        onTaken,
      });
      expect(
        within(sheet).getByText(
          'If you take the payment now, press what you took. This terminal keeps a reminder until it is recorded.',
        ),
      ).toBeTruthy();
      fireEvent.click(within(sheet).getByRole('button', { name: button }));
      expect(onTaken).toHaveBeenCalledTimes(1);
      expect(onTaken).toHaveBeenCalledWith(method);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onPaid).not.toHaveBeenCalled();
      expect(hub.callsTo('POST', TENDERS)).toHaveLength(0);
    },
  );

  it('offers no "taken" buttons when payments can be recorded', async () => {
    hub.install();
    const { sheet } = await renderSheet({ onTaken: vi.fn() });
    expect(within(sheet).queryByRole('button', { name: 'Cash taken' })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: 'Credit taken' })).toBeNull();
  });
});
