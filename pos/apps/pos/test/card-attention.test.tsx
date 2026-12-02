import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CardAttentionItem, CheckoutStatus } from '@cassidys/contracts';
import { CardAttention } from '../src/payments/CardAttention';
import { DOWN, FakeHub } from './fake-hub';

const status = (over: Partial<CheckoutStatus> = {}): CheckoutStatus => ({
  attemptId: '019a4b2c-0000-7000-8000-0000000000b1',
  orderId: '019a4b2c-0000-7000-8000-0000000000a1',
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
  lastObservedAt: null,
  ...over,
});
const item = (over: Partial<CardAttentionItem>): CardAttentionItem => ({
  reason: 'OPEN',
  status: status(),
  displayNumber: 12,
  openedAt: '2026-11-11T19:00:00.000Z',
  ...over,
});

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

describe('card payments that need a manager (M6-T10a)', () => {
  it('lists each payment in the hub order with what to do, and offers no payment actions', async () => {
    hub
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: {
          items: [
            item({
              reason: 'EXCEPTION',
              displayNumber: 7,
              status: status({
                attemptId: '019a4b2c-0000-7000-8000-0000000000b7',
                exception: 'RECONCILE_REQUIRED',
              }),
            }),
            item({
              reason: 'WAITING_LONG',
              displayNumber: null,
              status: status({
                attemptId: '019a4b2c-0000-7000-8000-0000000000b8',
                phase: 'DECLINED',
                presentations: 2,
              }),
            }),
          ],
          truncated: true,
          unreadable: 2,
        },
      })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    const list = await screen.findByRole('list', {
      name: 'Card payments open or needing attention',
    });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toMatch(/Needs a manager · order #7 · \$21\.89/);
    expect(rows[0]?.textContent).toMatch(/Do not charge the card again/);
    expect(rows[0]?.textContent).toMatch(/Stripe did not answer in time/);
    expect(rows[1]?.textContent).toMatch(/Waiting a long time · the order · \$21\.89/);
    expect(rows[1]?.textContent).toMatch(/after 3 minutes\. Open the order from Orders \(F9\)/);
    expect(screen.getByText(/2 card payments could not be read/)).toBeTruthy();
    expect(rows[1]?.textContent).toMatch(/declined · presented 2 times/);
    expect(screen.getByText(/Showing the 50 most urgent/)).toBeTruthy();
    // M6-T10b: each open payment can be checked with Stripe or cancelled; neither holds a
    // finished payment's reader, so no release is offered.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Refresh',
      'Back',
      'Check with Stripe',
      'Cancel payment',
      'Check with Stripe',
      'Cancel payment',
    ]);
  });

  it('says so when nothing needs attention, and shows a hub error plainly', async () => {
    hub
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: { items: [], truncated: false, unreadable: 0 },
      })
      .install();
    const first = render(<CardAttention onBack={vi.fn()} />);
    expect(
      await screen.findByText('No card payments or refunds are open or need attention.'),
    ).toBeTruthy();
    first.unmount();

    hub.on('GET', '/v1/card-attention', DOWN).install();
    render(<CardAttention onBack={vi.fn()} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('lists card refunds still open or failed today (M6-T09), never saying to give cash', async () => {
    const refund = (over: Record<string, unknown>) => ({
      refundId: '019a4b2c-0000-7000-8000-0000000000e1',
      orderId: '019a4b2c-0000-7000-8000-0000000000a1',
      displayNumber: 14,
      paymentId: '019a4b2c-0000-7000-8000-0000000000c1',
      amountCents: 1599,
      reason: 'WRONG_ORDER',
      note: null,
      state: 'REQUESTED',
      failure: null,
      needsReview: false,
      moneyReturned: false,
      requestedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d1', name: 'Sam' },
      approvedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d2', name: 'Riley' },
      requestedAt: '2026-11-11T19:00:00.000Z',
      resolvedAt: null,
      ...over,
    });
    hub
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: { items: [], truncated: false, unreadable: 0 },
      })
      .on('GET', '/v1/card-refund-attention', {
        status: 200,
        body: {
          refunds: [
            refund({ needsReview: true }),
            refund({
              refundId: '019a4b2c-0000-7000-8000-0000000000e2',
              state: 'FAILED',
              failure: 'REFUSED',
              resolvedAt: '2026-11-11T19:01:00.000Z',
            }),
            refund({
              refundId: '019a4b2c-0000-7000-8000-0000000000e3',
              state: 'PENDING',
              needsReview: true,
              moneyReturned: true,
            }),
          ],
        },
      })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    const list = await screen.findByRole('list', { name: 'Card refunds open or failed today' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]?.textContent).toMatch(/Refund needs a manager · order #14 · \$15\.99/);
    expect(rows[0]?.textContent).toMatch(/by Sam, approved by Riley/);
    expect(rows[0]?.textContent).toMatch(/Do not refund it again and do not give cash/);
    expect(rows[1]?.textContent).toMatch(/Refund failed.*Stripe refused it/);
    // Stripe returned the money but the books could not record it: say exactly that.
    expect(rows[2]?.textContent).toMatch(/Refund made, not recorded.*Never refund it again/);
    expect(screen.queryByText(/No card payments or refunds/)).toBeNull();
  });
});

describe('manager tools for a stuck card payment (M6-T10b)', () => {
  const ATTEMPT = '019a4b2c-0000-7000-8000-0000000000b9';
  const RECONCILE = `/v1/card-checkouts/${ATTEMPT}/reconcile`;
  const CANCEL = `/v1/card-checkouts/${ATTEMPT}/cancel`;
  const RELEASE = `/v1/card-checkouts/${ATTEMPT}/release-reader`;
  const mine = (over: Partial<CheckoutStatus> = {}) => status({ attemptId: ATTEMPT, ...over });
  const listed = (over: Partial<CheckoutStatus>, reason: CardAttentionItem['reason']) => ({
    status: 200,
    body: {
      items: [item({ reason, displayNumber: 9, status: mine(over) })],
      truncated: false,
      unreadable: 0,
    },
  });
  const paid = mine({
    state: 'CAPTURED',
    phase: 'CAPTURED',
    readerHeld: false,
    canCancel: false,
  });
  const row = async () => {
    const list = await screen.findByRole('list', {
      name: 'Card payments open or needing attention',
    });
    const first = within(list).getAllByRole('listitem')[0];
    if (!first) throw new Error('no row');
    return first;
  };
  const press = async (name: string) => {
    fireEvent.click(within(await row()).getByRole('button', { name }));
  };

  it('check with Stripe: says what Stripe answered and what the hub did with it', async () => {
    hub
      .on('GET', '/v1/card-attention', listed({ exception: 'CONFLICTING_RECEIPTS' }, 'EXCEPTION'))
      .on('POST', RECONCILE, { status: 200, body: { provider: 'CAPTURED', status: paid } })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    await press('Check with Stripe');
    expect(
      await screen.findByText(
        'Order #9: Stripe says this card payment went through. It is recorded on the order now.',
      ),
    ).toBeTruthy();
    const calls = hub.callsTo('POST', RECONCILE);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers['idempotency-key']).toBeTruthy();
    // The list is read again after the action.
    await waitFor(() => {
      expect(hub.callsTo('GET', '/v1/card-attention').length).toBeGreaterThanOrEqual(2);
    });
  });

  it('check with Stripe: silence from Stripe, or from the hub, changes nothing and says so', async () => {
    const stuck = mine({ exception: 'RECONCILE_REQUIRED' });
    hub
      .on('GET', '/v1/card-attention', listed({ exception: 'RECONCILE_REQUIRED' }, 'EXCEPTION'))
      .on('POST', RECONCILE, { status: 200, body: { provider: null, status: stuck } })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    await press('Check with Stripe');
    expect(
      await screen.findByText(
        'Order #9: Stripe did not answer. Nothing was changed; try again in a minute.',
      ),
    ).toBeTruthy();
    hub.on('POST', RECONCILE, DOWN);
    await press('Check with Stripe');
    expect(await screen.findByText(/^Order #9: nothing was changed\. /)).toBeTruthy();
    // Still pending at Stripe: said plainly, never "take cash".
    hub.on('POST', RECONCILE, { status: 200, body: { provider: 'PENDING', status: stuck } });
    await press('Check with Stripe');
    // The answer tells the manager to cancel first; it never says to go ahead with cash.
    const answer = await screen.findByText(
      'Order #9: Stripe says no card has paid this yet. Cancel the payment here before taking another payment for it.',
    );
    expect(answer.getAttribute('role')).toBe('status');
    // Not started yet (it waits for the reader): Stripe was not asked, and that is said.
    const queued = mine({ phase: 'READER_BUSY', presentations: 0, readerHeld: false });
    hub.on('POST', RECONCILE, { status: 200, body: { provider: null, status: queued } });
    await press('Check with Stripe');
    expect(
      await screen.findByText(
        'Order #9: this card payment has not started. It waits for the card reader, which another payment is using. Nothing was charged.',
      ),
    ).toBeTruthy();
  });

  it('cancel asks first, then cancels through the hub; an approved card stands', async () => {
    hub
      .on('GET', '/v1/card-attention', listed({ exception: 'CONFLICTING_RECEIPTS' }, 'EXCEPTION'))
      .on('POST', CANCEL, {
        status: 200,
        body: mine({ state: 'CANCELLED', phase: 'CANCELLED', readerHeld: false, canCancel: false }),
      })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    // An open payment keeps its reader: no release is offered, whatever is wrong with it.
    expect(
      within(await row())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Check with Stripe', 'Cancel payment']);
    await press('Cancel payment');
    expect(
      within(await row()).getByText(/If the card was already approved, the payment stands/),
    ).toBeTruthy();
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(0);
    await press('Keep it');
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(0);
    await press('Cancel payment');
    await press('Yes, cancel it');
    expect(
      await screen.findByText('Order #9: card payment cancelled. Nothing was charged.'),
    ).toBeTruthy();
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(1);
    // The card had been approved before the cancel arrived.
    hub.on('POST', CANCEL, { status: 200, body: paid });
    await press('Cancel payment');
    await press('Yes, cancel it');
    expect(
      await screen.findByText(
        'Order #9: the card had already been approved. The payment stands and is recorded on the order.',
      ),
    ).toBeTruthy();
  });

  it('release the reader: only for a finished payment that still holds it, asks first, explains a refusal', async () => {
    const held = { state: 'CANCELLED', phase: 'CANCELLED', canCancel: false } as const;
    hub
      .on('GET', '/v1/card-attention', listed(held, 'READER_HELD'))
      .on('POST', RELEASE, {
        status: 200,
        body: {
          released: false,
          reason: 'CANCEL_IN_FLIGHT',
          // The hub's time, shown rounded up to the minute so "after" is always late enough.
          retryAt: new Date(2026, 10, 11, 15, 41, 20).toISOString(),
          status: mine(held),
        },
      })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    expect(
      within(await row())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Check with Stripe', 'Release reader']);
    await press('Release reader');
    expect(
      within(await row()).getByText(/Only release it when the reader shows no payment/),
    ).toBeTruthy();
    expect(hub.callsTo('POST', RELEASE)).toHaveLength(0);
    await press('Yes, release it');
    const after = new Date(2026, 10, 11, 15, 42).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
    expect(
      await screen.findByText(
        `Order #9: not released yet. A cancel sent to the reader may still arrive. The hub has stopped sending it; press Release reader again after ${after}.`,
      ),
    ).toBeTruthy();
    hub.on('POST', RELEASE, {
      status: 200,
      body: {
        released: true,
        reason: 'RELEASED',
        retryAt: null,
        status: mine({ ...held, readerHeld: false }),
      },
    });
    await press('Release reader');
    await press('Yes, release it');
    expect(
      await screen.findByText('Order #9: reader released. Card payments can use it again.'),
    ).toBeTruthy();
  });

  it('offers the release for a payment Stripe captured that the hub could not book', async () => {
    hub
      .on(
        'GET',
        '/v1/card-attention',
        listed(
          // Whatever else is wrong with it: a capture is on file, so it is final at Stripe.
          { phase: 'CAPTURED', exception: 'CONFLICTING_RECEIPTS', canCancel: false },
          'EXCEPTION',
        ),
      )
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    expect(
      within(await row())
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Check with Stripe', 'Release reader']);
  });

  it('checks an open refund now, and offers nothing on one that failed', async () => {
    const refund = (over: Record<string, unknown>) => ({
      refundId: '019a4b2c-0000-7000-8000-0000000000e1',
      orderId: '019a4b2c-0000-7000-8000-0000000000a1',
      displayNumber: 14,
      paymentId: '019a4b2c-0000-7000-8000-0000000000c1',
      amountCents: 1599,
      reason: 'WRONG_ORDER',
      note: null,
      state: 'REQUESTED',
      failure: null,
      needsReview: true,
      moneyReturned: false,
      requestedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d1', name: 'Sam' },
      approvedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d1', name: 'Sam' },
      requestedAt: '2026-11-11T19:00:00.000Z',
      resolvedAt: null,
      ...over,
    });
    const failed = refund({
      refundId: '019a4b2c-0000-7000-8000-0000000000e2',
      state: 'FAILED',
      failure: 'REFUSED',
      needsReview: false,
      resolvedAt: '2026-11-11T19:01:00.000Z',
    });
    hub
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: { items: [], truncated: false, unreadable: 0 },
      })
      .on('GET', '/v1/card-refund-attention', {
        status: 200,
        body: { refunds: [refund({}), failed] },
      })
      .on('POST', '/v1/card-refunds/019a4b2c-0000-7000-8000-0000000000e1/reconcile', {
        status: 200,
        body: refund({
          state: 'SUCCEEDED',
          needsReview: false,
          moneyReturned: true,
          resolvedAt: '2026-11-11T19:02:00.000Z',
        }),
      })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    const list = await screen.findByRole('list', { name: 'Card refunds open or failed today' });
    const [open, refused] = within(list).getAllByRole('listitem');
    if (!open || !refused) throw new Error('expected two refunds');
    expect(within(refused).queryByRole('button')).toBeNull();
    fireEvent.click(within(open).getByRole('button', { name: 'Check now' }));
    expect(
      await screen.findByText('Order #14: refunded $15.99 to the card. It is recorded now.'),
    ).toBeTruthy();
  });
});
