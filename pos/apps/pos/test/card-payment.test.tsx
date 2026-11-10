import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CheckoutStatus } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { CardPaymentSheet } from '../src/order/CardPaymentSheet';
import { isStale } from '../src/order/cardStatus';
import { DOWN, envelope, FakeHub, type FakeResponse } from './fake-hub';

const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const ATTEMPT = '019a4b2c-0000-7000-8000-0000000000bb';
const LOOKUP = `/v1/orders/${ORDER}/card-checkouts`;
const START = '/v1/card-checkouts';
const POLL = `/v1/card-checkouts/${ATTEMPT}`;
const TAKE_CASH = /Take cash/;
const MAYBE_LIVE = /reader may still be asking for the card, so do not take cash/;

function status(over: Partial<CheckoutStatus> = {}): CheckoutStatus {
  return {
    attemptId: ATTEMPT,
    orderId: ORDER,
    state: 'RESERVED',
    phase: 'WAITING',
    presentations: 1,
    generation: 1,
    baseCents: 2189,
    tipCents: 0,
    cancelRequested: false,
    readerHeld: true,
    canRetry: false,
    canCancel: true,
    exception: null,
    lastObservedAt: '2026-11-11T19:00:00.000Z',
    ...over,
  };
}
const ok = (body: unknown): FakeResponse => ({ status: 200, body });
const none = ok({ checkouts: [] });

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

function sheet(props: { noStart?: string } = {}, onPaid = vi.fn(), onClose = vi.fn()) {
  return (
    <ToastProvider>
      <CardPaymentSheet
        orderId={ORDER}
        revision={3}
        pollMs={10}
        onPaid={onPaid}
        onClose={onClose}
        {...props}
      />
    </ToastProvider>
  );
}
function renderSheet(props: { noStart?: string } = {}, onPaid = vi.fn(), onClose = vi.fn()) {
  const view = render(sheet(props, onPaid, onClose));
  return { ...view, onPaid, onClose };
}
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));

describe('card payment sheet (M6-T05b)', () => {
  it('starts a card payment the hub prices, follows it, and reports it paid once', async () => {
    let phase: CheckoutStatus['phase'] = 'WAITING';
    hub
      .on('GET', LOOKUP, none)
      .on('POST', START, { status: 201, body: status() })
      .on('GET', POLL, () =>
        ok(
          phase === 'CAPTURED'
            ? status({ phase, state: 'CAPTURED', canCancel: false })
            : status({ phase }),
        ),
      )
      .install();
    const { onPaid } = renderSheet();
    expect(await screen.findByText(/Ask the customer to tap/)).toBeTruthy();
    expect(screen.getByText('$21.89')).toBeTruthy();
    const start = hub.callsTo('POST', START)[0];
    // The terminal never sends an amount or tip, only the order, revision and its attempt id.
    expect(Object.keys(start?.body as object).sort()).toEqual([
      'attemptId',
      'expectedRevision',
      'orderId',
    ]);
    expect(start?.body).toMatchObject({ orderId: ORDER, expectedRevision: 3 });
    expect(start?.headers['idempotency-key']).toBeTruthy();
    phase = 'CAPTURED';
    await screen.findByText('Paid.');
    await settle();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
    // Finished: polling stops.
    const polls = hub.callsTo('GET', POLL).length;
    await settle();
    expect(hub.callsTo('GET', POLL)).toHaveLength(polls);
  });

  it('starts exactly once under StrictMode', async () => {
    hub
      .on('GET', LOOKUP, none)
      .on('POST', START, { status: 201, body: status() })
      .on('GET', POLL, ok(status()))
      .install();
    render(<StrictMode>{sheet()}</StrictMode>);
    await screen.findByText(/Ask the customer to tap/);
    await settle();
    expect(hub.callsTo('POST', START)).toHaveLength(1);
  });

  it('after a lost start reply never says take cash and resends the same attempt id', async () => {
    let reachable = false;
    hub
      .on('GET', LOOKUP, none)
      .on('POST', START, () => (reachable ? { status: 201, body: status() } : DOWN))
      .on('GET', POLL, ok(status()))
      .install();
    renderSheet();
    expect(await screen.findByText(MAYBE_LIVE)).toBeTruthy();
    expect(screen.queryByText(TAKE_CASH)).toBeNull();
    reachable = true;
    expect(await screen.findByText(/Ask the customer to tap/)).toBeTruthy();
    expect(screen.queryByText(MAYBE_LIVE)).toBeNull();
    const ids = new Set(
      hub.callsTo('POST', START).map((c) => (c.body as { attemptId: string }).attemptId),
    );
    expect(hub.callsTo('POST', START).length).toBeGreaterThan(1);
    expect(ids.size).toBe(1);
  });

  it('keeps checking, and never says take cash, when the hub drops out while the reader waits', async () => {
    let reachable = true;
    hub
      .on('GET', LOOKUP, ok({ checkouts: [status()] }))
      .on('GET', POLL, () => (reachable ? ok(status()) : DOWN))
      .install();
    renderSheet();
    await screen.findByText(/Ask the customer to tap/);
    reachable = false;
    expect(await screen.findByText(MAYBE_LIVE)).toBeTruthy();
    expect(screen.queryByText(TAKE_CASH)).toBeNull();
    reachable = true;
    await waitFor(() => {
      expect(screen.queryByText(MAYBE_LIVE)).toBeNull();
    });
  });

  it('does not report paid while the capture is seen but not booked', async () => {
    const pending = status({
      phase: 'CAPTURED',
      exception: 'CAPTURE_NOT_APPLIED',
      canCancel: false,
    });
    hub
      .on('GET', LOOKUP, ok({ checkouts: [pending] }))
      .on('GET', POLL, ok(pending))
      .install();
    const { onPaid } = renderSheet();
    expect(await screen.findByText(/still booking the payment/)).toBeTruthy();
    expect(screen.getByText(/do not take cash; ask a manager/)).toBeTruthy();
    expect(screen.queryByText('Paid.')).toBeNull();
    await settle();
    expect(onPaid).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('resumes an open payment instead of starting a second one, and presents it again', async () => {
    hub
      .on('GET', LOOKUP, ok({ checkouts: [status({ phase: 'DECLINED', canRetry: true })] }))
      .on('GET', POLL, () =>
        hub.callsTo('POST', `${POLL}/retry`).length > 0
          ? ok(status({ phase: 'WAITING', generation: 2, presentations: 2 }))
          : ok(status({ phase: 'DECLINED', canRetry: true })),
      )
      .on('POST', `${POLL}/retry`, {
        status: 200,
        body: {
          retried: true,
          status: status({ phase: 'WAITING', generation: 2, presentations: 2 }),
        },
      })
      .install();
    renderSheet();
    expect(await screen.findByText(/Card declined/)).toBeTruthy();
    expect(hub.callsTo('POST', START)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Present again' }));
    await screen.findByText(/presented 2 times/);
    expect(hub.callsTo('POST', `${POLL}/retry`)[0]?.body).toEqual({ generation: 1 });
  });

  it('follows the payment another start opened when the hub says nothing is left to pay', async () => {
    hub
      .on('GET', LOOKUP, () =>
        hub.callsTo('POST', START).length === 0 ? none : ok({ checkouts: [status()] }),
      )
      .on('POST', START, envelope(409, 'CARD_NOTHING_DUE', 'Nothing is left to pay on this order'))
      .on('GET', POLL, ok(status()))
      .install();
    renderSheet();
    expect(await screen.findByText(/Ask the customer to tap/)).toBeTruthy();
    expect(screen.queryByText(/Nothing is left to pay/)).toBeNull();
    await settle();
    expect(hub.callsTo('POST', START)).toHaveLength(1);
  });

  it('cancels only after a confirmation, can keep the payment, and shows a hub refusal plainly', async () => {
    let refuse = true;
    hub
      .on('GET', LOOKUP, ok({ checkouts: [status()] }))
      .on('GET', POLL, () =>
        refuse || hub.callsTo('POST', `${POLL}/cancel`).length < 2
          ? ok(status())
          : ok(status({ phase: 'CANCELLED', state: 'CANCELLED', canCancel: false })),
      )
      .on('POST', `${POLL}/cancel`, () =>
        refuse
          ? envelope(409, 'CARD_CONFLICT', 'The card payment changed; look again')
          : ok(status({ phase: 'CANCELLED', state: 'CANCELLED', canCancel: false })),
      )
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel payment' }));
    expect(screen.getByRole('alert').textContent).toMatch(/hub checks the reader first/);
    fireEvent.click(screen.getByRole('button', { name: 'Keep payment' }));
    expect(screen.queryByRole('button', { name: 'Yes, cancel it' })).toBeNull();
    expect(hub.callsTo('POST', `${POLL}/cancel`)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel payment' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, cancel it' }));
    expect(await screen.findByText(/The card payment changed; look again/)).toBeTruthy();
    // Polls keep running; the refusal stays until the payment changes or staff act again.
    await settle();
    expect(screen.getByText(/The card payment changed; look again/)).toBeTruthy();

    refuse = false;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel payment' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, cancel it' }));
    expect(await screen.findByText(/Nothing was charged/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('never says take cash without a hub answer, and never starts later when the hub returns', async () => {
    let reachable = false;
    hub
      .on('GET', LOOKUP, () => (reachable ? none : DOWN))
      .on('POST', START, { status: 201, body: status() })
      .install();
    const first = renderSheet();
    // An earlier sheet or another terminal may have a payment on the reader.
    expect(
      await screen.findByText(/If the card reader shows an amount, do not take cash/),
    ).toBeTruthy();
    expect(screen.queryByText(TAKE_CASH)).toBeNull();
    reachable = true;
    await settle();
    expect(hub.callsTo('POST', START)).toHaveLength(0);
    first.unmount();

    hub
      .on('GET', LOOKUP, envelope(503, 'CARD_PAYMENTS_OFF', 'Card payments are not set up'))
      .install();
    renderSheet();
    expect(await screen.findByText(/not set up on this hub. Take cash/)).toBeTruthy();
    expect(hub.callsTo('POST', START)).toHaveLength(0);
  });

  it('never says take cash when card payments are switched off during an open payment', async () => {
    let off = false;
    hub
      .on('GET', LOOKUP, ok({ checkouts: [status()] }))
      .on('GET', POLL, () =>
        off ? envelope(503, 'CARD_PAYMENTS_OFF', 'Card payments are not set up') : ok(status()),
      )
      .install();
    renderSheet();
    await screen.findByText(/Ask the customer to tap/);
    off = true;
    expect(
      await screen.findByText(/turned off on the hub while this payment was open/),
    ).toBeTruthy();
    expect(screen.queryByText(TAKE_CASH)).toBeNull();
  });

  it('with changes waiting in the outbox, resumes an open payment but starts none', async () => {
    hub.on('GET', LOOKUP, none).install();
    renderSheet({ noStart: 'Wait for the changes to reach the hub.' });
    expect(await screen.findByText('Wait for the changes to reach the hub.')).toBeTruthy();
    expect(hub.callsTo('POST', START)).toHaveLength(0);
  });

  it('stops asking the hub once the sheet closes', async () => {
    hub
      .on('GET', LOOKUP, ok({ checkouts: [status()] }))
      .on('GET', POLL, ok(status()))
      .install();
    const view = renderSheet();
    await screen.findByText(/Ask the customer to tap/);
    view.unmount();
    const calls = hub.calls.length;
    await settle();
    expect(hub.calls).toHaveLength(calls);
  });

  it('tells the cashier not to charge again when the hub needs reconciliation', async () => {
    const odd = status({ exception: 'RECONCILE_REQUIRED' });
    hub
      .on('GET', LOOKUP, ok({ checkouts: [odd] }))
      .on('GET', POLL, ok(odd))
      .install();
    renderSheet();
    expect(await screen.findByText(/Do not charge the card again/)).toBeTruthy();
  });

  it('says the reader is busy with another payment and lets the cashier cancel to take cash (M6-T10b)', async () => {
    const queued = status({ phase: 'READER_BUSY', presentations: 0, readerHeld: false });
    hub
      .on('GET', LOOKUP, none)
      .on('POST', START, { status: 201, body: queued })
      .on('GET', POLL, ok(queued))
      .install();
    renderSheet();
    expect(
      await screen.findByText(
        'The card reader is busy with another payment. This one starts when the reader is free. To take cash instead, cancel the card payment.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel payment' })).toBeTruthy();
    expect(screen.queryByText(TAKE_CASH)).toBeNull();
  });
});

describe('late card status replies (M6-T05b)', () => {
  const at = (iso: string, over: Partial<CheckoutStatus> = {}) =>
    status({ lastObservedAt: iso, ...over });
  it('ignores an older reply for the same attempt and accepts newer or other attempts', () => {
    const now = at('2026-11-11T19:00:05.000Z');
    expect(isStale(null, now)).toBe(false);
    expect(isStale(now, at('2026-11-11T19:00:04.000Z'))).toBe(true);
    expect(isStale(now, at('2026-11-11T19:00:06.000Z'))).toBe(false);
    expect(isStale(at('2026-11-11T19:00:05.000Z', { state: 'CAPTURED' }), now)).toBe(true);
    expect(isStale(at('2026-11-11T19:00:05.000Z', { generation: 2 }), now)).toBe(true);
    expect(
      isStale(
        now,
        at('2026-11-11T19:00:01.000Z', { attemptId: '019a4b2c-0000-7000-8000-0000000000cc' }),
      ),
    ).toBe(false);
  });
});
