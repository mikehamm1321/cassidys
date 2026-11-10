import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CardRefundStatus, OrderCardRefunds } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { RefundSheet } from '../src/order/RefundSheet';
import { DOWN, envelope, FakeHub, type FakeResponse } from './fake-hub';

/** M6-T09: the refund sheet. The terminal names the payment, the amount and why; nothing else. */
const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const PAYMENT = '019a4b2c-0000-7000-8000-0000000000cc';
const LOOKUP = `/v1/orders/${ORDER}/card-refunds`;
const START = '/v1/card-refunds';
const NEVER_CASH = /take cash|give cash back to|charge again/i;

function payments(over: Partial<OrderCardRefunds['payments'][number]> = {}): OrderCardRefunds {
  return {
    orderId: ORDER,
    payments: [
      {
        paymentId: PAYMENT,
        amountCents: 2189,
        tipCents: 0,
        capturedAt: '2026-11-11T19:00:00.000Z',
        refundedCents: 500,
        heldCents: 0,
        refundableCents: 1689,
        refundable: true,
        ...over,
      },
    ],
    refunds: [],
  };
}
function refund(body: Record<string, unknown>, over: Partial<CardRefundStatus> = {}) {
  return {
    refundId: body['refundId'] as string,
    orderId: ORDER,
    displayNumber: 5,
    paymentId: PAYMENT,
    amountCents: body['amountCents'] as number,
    reason: body['reason'] as CardRefundStatus['reason'],
    note: null,
    state: 'SUCCEEDED',
    failure: null,
    needsReview: false,
    moneyReturned: (over.state ?? 'SUCCEEDED') === 'SUCCEEDED',
    requestedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d1', name: 'Cashier' },
    approvedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d2', name: 'Manager' },
    requestedAt: '2026-11-11T19:05:00.000Z',
    resolvedAt: '2026-11-11T19:05:01.000Z',
    ...over,
  } satisfies CardRefundStatus;
}
const ok = (body: unknown, status = 200): FakeResponse => ({ status, body });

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
function renderSheet(props: { initialReason?: 'ORDER_CANCELLED' } = {}) {
  const onRefunded = vi.fn();
  const onClose = vi.fn();
  render(
    <ToastProvider>
      <RefundSheet
        orderId={ORDER}
        displayNumber={5}
        pollMs={10}
        onRefunded={onRefunded}
        onClose={onClose}
        {...props}
      />
    </ToastProvider>,
  );
  return { onRefunded, onClose };
}
const sheet = () => screen.getByRole('dialog', { name: /Refund card · order #5/ });
const pick = (name: string) => {
  fireEvent.click(within(sheet()).getByRole('radio', { name }));
};

describe('card refund sheet (M6-T09)', () => {
  it('refunds what is left on the card: the terminal sends only the payment, amount and why', async () => {
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => ok(refund(call.body as Record<string, unknown>), 201))
      .install();
    const { onRefunded } = renderSheet();
    expect(await screen.findByText(/\$16\.89 left · \$5\.00 refunded/)).toBeTruthy();
    const go = within(sheet()).getByRole('button', { name: 'Refund $16.89' });
    // No reason yet: nothing to send.
    expect((go as HTMLButtonElement).disabled).toBe(true);
    pick('Wrong order');
    fireEvent.click(go);
    expect(await screen.findByText('Refunded $16.89 to the card.')).toBeTruthy();
    const body = hub.callsTo('POST', START)[0]?.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['amountCents', 'paymentId', 'reason', 'refundId']);
    expect(body).toMatchObject({ paymentId: PAYMENT, amountCents: 1689, reason: 'WRONG_ORDER' });
    expect(hub.callsTo('POST', START)[0]?.headers['idempotency-key']).toBeTruthy();
    expect(onRefunded).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toMatch(NEVER_CASH);
  });

  it('a cashier gets a manager PIN for exactly this refund, then the same refund goes again', async () => {
    const challenge = 'c'.repeat(64);
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) =>
        (call.body as { overrideId?: string }).overrideId === 'ov-1'
          ? ok(refund(call.body as Record<string, unknown>), 201)
          : envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this refund', {
              details: { permission: 'REFUND', overridable: true, challenge },
            }),
      )
      .on('POST', '/v1/auth/override', {
        status: 201,
        body: {
          overrideId: 'ov-1',
          approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
          permission: 'REFUND',
          expiresAt: '2026-11-11T19:10:00.000Z',
        },
      })
      .install();
    renderSheet({ initialReason: 'ORDER_CANCELLED' });
    await screen.findByText(/\$16\.89 left/);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $16.89' }));
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    expect(within(approval).getByText(/\$16\.89 on order #5 \(order cancelled\)/)).toBeTruthy();
    for (const d of '2222') fireEvent.click(within(approval).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Refunded $16.89 to the card.')).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/auth/override')[0]?.body).toMatchObject({
      permission: 'REFUND',
      challenge,
    });
    const [first, second] = hub.callsTo('POST', START);
    // The same refund (its id is what the manager approved), now with the approval, as a
    // new request key.
    expect(second?.body).toMatchObject({
      refundId: (first?.body as { refundId: string }).refundId,
      reason: 'ORDER_CANCELLED',
      overrideId: 'ov-1',
    });
    expect(second?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
  });

  it('refunds part of it, never more than is left, and asks why for Other', async () => {
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => ok(refund(call.body as Record<string, unknown>), 201))
      .install();
    renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Part of it');
    for (const d of '2000') fireEvent.click(within(sheet()).getByRole('button', { name: d }));
    expect(within(sheet()).getByText('Only $16.89 is left to refund on this card.')).toBeTruthy();
    pick('Customer complaint');
    expect(
      within(sheet()).getByRole<HTMLButtonElement>('button', { name: 'Refund $20.00' }).disabled,
    ).toBe(true);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Clear' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: '5' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: '0' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: '0' }));
    pick('Other');
    const go = within(sheet()).getByRole('button', { name: 'Refund $5.00' });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(sheet()).getByLabelText('Why'), { target: { value: 'Long wait' } });
    fireEvent.click(go);
    await screen.findByText('Refunded $5.00 to the card.');
    expect(hub.callsTo('POST', START)[0]?.body).toMatchObject({
      amountCents: 500,
      reason: 'OTHER',
      note: 'Long wait',
    });
  });

  it('follows a refund Stripe has not finished, and says not to give cash meanwhile', async () => {
    let state: CardRefundStatus['state'] = 'PENDING';
    let id = '';
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => {
        id = (call.body as { refundId: string }).refundId;
        return ok(refund(call.body as Record<string, unknown>, { state, resolvedAt: null }), 201);
      })
      .install();
    const { onRefunded } = renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Wrong order');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $16.89' }));
    expect(
      await screen.findByText(/processing the \$16\.89 refund.*do not give cash/),
    ).toBeTruthy();
    expect(onRefunded).not.toHaveBeenCalled();
    hub.on('GET', `/v1/card-refunds/${id}`, () =>
      ok(
        refund(
          { refundId: id, amountCents: 1689, reason: 'WRONG_ORDER' },
          { state, resolvedAt: state === 'SUCCEEDED' ? '2026-11-11T19:05:09.000Z' : null },
        ),
      ),
    );
    state = 'SUCCEEDED';
    expect(await screen.findByText('Refunded $16.89 to the card.')).toBeTruthy();
    await waitFor(() => {
      expect(onRefunded).toHaveBeenCalledTimes(1);
    });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    expect(onRefunded).toHaveBeenCalledTimes(1);
  });

  it('when the answer is lost, locks to that refund and finds it on the hub: never a second one', async () => {
    let saved: Record<string, unknown> | null = null;
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => {
        // The hub saved and refunded it; the reply never arrived.
        saved = call.body as Record<string, unknown>;
        hub.on('GET', `/v1/card-refunds/${String(saved['refundId'])}`, () =>
          ok(refund(saved ?? {})),
        );
        return DOWN;
      })
      .install();
    const { onRefunded } = renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Part of it');
    for (const d of '1000') fireEvent.click(within(sheet()).getByRole('button', { name: d }));
    pick('Wrong order');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $10.00' }));
    // Found by its id: shown as made. The form (and its keypad) never came back in between.
    expect(await screen.findByText('Refunded $10.00 to the card.')).toBeTruthy();
    expect(hub.callsTo('POST', START)).toHaveLength(1);
    expect(onRefunded).toHaveBeenCalledTimes(1);
  });

  it('while the hub is away, says the refund may have gone through and offers nothing to redo', async () => {
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => {
        // The status read fails as well: nothing is known either way.
        const id = (call.body as { refundId: string }).refundId;
        hub.on('GET', `/v1/card-refunds/${id}`, DOWN);
        return DOWN;
      })
      .install();
    renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Wrong order');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $16.89' }));
    expect(
      await screen.findByText(/may have gone through: do not give cash and do not refund again/),
    ).toBeTruthy();
    expect(within(sheet()).queryByRole('radio')).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: /^Refund \$/ })).toBeNull();
  });

  it('when the hub has no record of it, offers the same refund again (same id)', async () => {
    let posts = 0;
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => {
        posts += 1;
        return posts === 1 ? DOWN : ok(refund(call.body as Record<string, unknown>), 201);
      })
      .install();
    renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Wrong order');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $16.89' }));
    // GET /card-refunds/<id> answers 404 (nothing saved).
    expect(await screen.findByText(/has no record of this refund/)).toBeTruthy();
    expect(within(sheet()).queryByRole('radio')).toBeNull();
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Refunded $16.89 to the card.')).toBeTruthy();
    const [first, second] = hub.callsTo('POST', START);
    expect(second?.body).toEqual(first?.body);
  });

  it('keeps following a refund after the hub misses one answer', async () => {
    let looks = 0;
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) => {
        const body = call.body as Record<string, unknown>;
        hub.on('GET', `/v1/card-refunds/${String(body['refundId'])}`, () => {
          looks += 1;
          if (looks === 1) return envelope(503, 'UNAVAILABLE', 'busy', { retryable: true });
          return ok(refund(body));
        });
        return ok(refund(body, { state: 'REQUESTED', resolvedAt: null }), 201);
      })
      .install();
    renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Wrong order');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $16.89' }));
    expect(await screen.findByText(/Sending the \$16\.89 refund/)).toBeTruthy();
    expect(await screen.findByText('Refunded $16.89 to the card.')).toBeTruthy();
    expect(looks).toBeGreaterThanOrEqual(2);
  });

  it('reports a refusal plainly, and an order with no card payment', async () => {
    hub
      .on('GET', LOOKUP, ok(payments()))
      .on('POST', START, (call) =>
        ok(
          refund(call.body as Record<string, unknown>, {
            state: 'FAILED',
            failure: 'REFUSED',
          }),
          201,
        ),
      )
      .install();
    renderSheet();
    await screen.findByText(/\$16\.89 left/);
    pick('Charged twice');
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Refund $16.89' }));
    expect(await screen.findByText(/refused this refund\. Nothing was refunded/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(NEVER_CASH);
  });

  it('says so when the order has no card payment to refund', async () => {
    hub.on('GET', LOOKUP, ok({ orderId: ORDER, payments: [], refunds: [] })).install();
    renderSheet();
    expect(await screen.findByText(/No card payment on this order/)).toBeTruthy();
    expect(within(sheet()).queryByRole('button', { name: /^Refund \$/ })).toBeNull();
  });

  it('shows a fully refunded card as nothing left', async () => {
    hub.on('GET', LOOKUP, ok(payments({ refundedCents: 2189, refundableCents: 0 }))).install();
    renderSheet();
    expect(await screen.findByText('fully refunded')).toBeTruthy();
    expect(within(sheet()).queryByRole('button', { name: /^Refund \$/ })).toBeNull();
  });
});
