import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { PaymentRecordSheet } from '../src/order/PaymentRecordSheet';
import { DOWN, envelope, FakeHub, type FakeResponse } from './fake-hub';

/**
 * M6-T06c2: on a completed order a manager records money given back (a complaint, a part
 * refund). The POS moves no money: the cash comes out of the register, or the card is
 * refunded on the card terminal. The sale stays sold.
 */
const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const PAY = '019a4b2c-0000-7000-8000-0000000000c1';
const LIST = `/v1/orders/${ORDER}/tenders`;
const REFUND = '/v1/tenders/refund';

const payment = (over: Record<string, unknown> = {}) => ({
  paymentId: PAY,
  tender: 'CASH',
  amountCents: 2189,
  recordedAt: '2026-11-11T19:12:00.000Z',
  recordedBy: 'Sam',
  undone: false,
  canUndo: false,
  refunds: [],
  refundedCents: 0,
  canRefund: true,
  ...over,
});
const ok = (body: unknown, status = 200): FakeResponse => ({ status, body });
const refunded = (amountCents: number, remainingCents: number, orderRevision = 4) =>
  ok(
    {
      refundId: '019a4b2c-0000-7000-8000-0000000000e1',
      paymentId: PAY,
      orderId: ORDER,
      orderRevision,
      tender: 'CASH',
      amountCents,
      remainingCents,
    },
    201,
  );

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

function renderSheet(canRefund = true) {
  const onChanged = vi.fn();
  render(
    <ToastProvider>
      <PaymentRecordSheet
        orderId={ORDER}
        revision={3}
        displayNumber={12}
        canRefund={canRefund}
        onChanged={onChanged}
        onClose={vi.fn()}
      />
    </ToastProvider>,
  );
  return { onChanged };
}
const sheet = () => screen.getByRole('dialog', { name: 'Payment record · order #12' });
const button = (name: string | RegExp) =>
  within(sheet()).getByRole<HTMLButtonElement>('button', { name });
const type = (digits: string) => {
  for (const d of digits) fireEvent.click(button(d));
};

describe('recording money given back on a completed order (M6-T06c2)', () => {
  it('a manager records a part refund: amount, what happened, one confirm', async () => {
    let list = [payment()];
    hub
      .on('GET', LIST, () => ok({ payments: list }))
      .on('POST', REFUND, () => {
        list = [
          payment({
            refundedCents: 500,
            refunds: [
              {
                refundId: '019a4b2c-0000-7000-8000-0000000000e1',
                amountCents: 500,
                reason: 'Wrong or missing item',
                refundedAt: '2026-11-11T20:00:00.000Z',
                refundedBy: 'Riley',
              },
            ],
          }),
        ];
        return refunded(500, 1689);
      })
      .install();
    const { onChanged } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    expect(within(sheet()).getByText(/Up to \$21\.89/)).toBeTruthy();
    // Nothing can be recorded before an amount and a reason.
    expect(button(/^Record refund/).disabled).toBe(true);
    type('500');
    expect(button(/^Record refund/).disabled).toBe(true);
    fireEvent.click(button('Wrong or missing item'));
    expect(within(sheet()).getByText(/Give \$5\.00 from the register/)).toBeTruthy();
    expect(hub.callsTo('POST', REFUND)).toHaveLength(0);
    fireEvent.click(button('Record refund $5.00'));
    expect(await within(sheet()).findByText(/^Refund recorded: \$5\.00 cash\./)).toBeTruthy();
    const call = hub.callsTo('POST', REFUND)[0];
    expect(call?.body).toEqual({
      paymentId: PAY,
      orderId: ORDER,
      expectedRevision: 3,
      amountCents: 500,
      reason: 'Wrong or missing item',
    });
    expect(call?.headers['idempotency-key']).toMatch(/\S{8,}/);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // The record now shows it, and what is left.
    expect(
      await within(sheet()).findByText(/Refunded \$5\.00 · Wrong or missing item/),
    ).toBeTruthy();
    expect(within(sheet()).getByText(/\$16\.89 left/)).toBeTruthy();
  });

  it('a second refund uses the order as it is now, and never more than what is left', async () => {
    let refundedCents = 500;
    hub
      .on('GET', LIST, () => ok({ payments: [payment({ refundedCents })] }))
      .on('POST', REFUND, (call) => {
        const amount = (call.body as { amountCents: number }).amountCents;
        refundedCents += amount;
        return refunded(amount, 2189 - refundedCents, amount === 100 ? 4 : 5);
      })
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    expect(within(sheet()).getByText(/Up to \$16\.89/)).toBeTruthy();
    type('1690');
    fireEvent.click(button('Quality'));
    expect(button(/^Record refund/).disabled).toBe(true);
    expect(within(sheet()).getByText(/No more than \$16\.89/)).toBeTruthy();
    fireEvent.click(button('Clear'));
    type('100');
    fireEvent.click(button('Record refund $1.00'));
    await within(sheet()).findByText(/^Refund recorded: \$1\.00 cash\./);
    // Again, in the same sheet: the hub's new revision is used, and "All of it" fills the rest.
    fireEvent.click(await within(sheet()).findByRole('button', { name: 'Record a refund' }));
    expect(within(sheet()).getByText(/Up to \$15\.89/)).toBeTruthy();
    fireEvent.click(button('All of it $15.89'));
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $15.89'));
    await waitFor(() => {
      expect(hub.callsTo('POST', REFUND)).toHaveLength(2);
    });
    expect(hub.callsTo('POST', REFUND)[1]?.body).toMatchObject({
      expectedRevision: 4,
      amountCents: 1589,
      reason: 'Late',
    });
  });

  it('a refusal reloads the order as well as the record, so the next try is not stale', async () => {
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', REFUND, () =>
        envelope(409, 'TENDER_REFUND_CONFLICT', 'The order changed; reload its payment record'),
      )
      .install();
    const { onChanged } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('500');
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    expect((await within(sheet()).findByRole('alert')).textContent).toMatch(/order changed/);
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(hub.callsTo('GET', LIST).length).toBeGreaterThan(1);
    });
  });

  it('leaving after a lost reply reloads everything: that refund may be recorded', async () => {
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', REFUND, DOWN)
      .install();
    const { onChanged } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('500');
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    await within(sheet()).findByText(/may not be recorded yet/);
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.click(button('Back'));
    expect(onChanged).toHaveBeenCalledTimes(1);
    await screen.findByRole('list', { name: 'Payments recorded on this order' });
    await waitFor(() => {
      expect(hub.callsTo('GET', LIST).length).toBeGreaterThan(1);
    });
  });

  it.each([
    ['the key was already used', envelope(422, 'TENDER_REFUND_KEY_REUSED', 'already used')],
    ['the hub is still working on it', envelope(409, 'IDEMPOTENCY_IN_PROGRESS', 'in progress')],
    ['the session ended', envelope(401, 'UNAUTHENTICATED', 'Sign in again')],
  ])('when %s the press stays locked: it may be recorded', async (_name, answer) => {
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', REFUND, answer)
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('500');
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    expect((await within(sheet()).findByRole('alert')).textContent).toMatch(
      /may not be recorded yet/,
    );
    expect(button('Quality').disabled).toBe(true);
    expect(button('Try again')).toBeTruthy();
    expect(within(sheet()).queryByRole('button', { name: /^Record refund/ })).toBeNull();
  });

  it('Try again sends the press exactly as first sent, even if the order moved on meanwhile', async () => {
    let answers = 0;
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', REFUND, () => (++answers === 1 ? DOWN : refunded(500, 1689)))
      .install();
    const view = render(
      <ToastProvider>
        <PaymentRecordSheet
          orderId={ORDER}
          revision={3}
          displayNumber={12}
          canRefund
          onChanged={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('500');
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    await within(sheet()).findByText(/may not be recorded yet/);
    view.rerender(
      <ToastProvider>
        <PaymentRecordSheet
          orderId={ORDER}
          revision={4}
          displayNumber={12}
          canRefund
          onChanged={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    fireEvent.click(button('Try again'));
    await waitFor(() => {
      expect(hub.callsTo('POST', REFUND)).toHaveLength(2);
    });
    const [first, second] = hub.callsTo('POST', REFUND);
    expect(second?.body).toEqual(first?.body);
    expect((second?.body as { expectedRevision: number }).expectedRevision).toBe(3);
  });

  it('for a card it says to refund on the card terminal first', async () => {
    hub.on('GET', LIST, ok({ payments: [payment({ tender: 'CREDIT' })] })).install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('250');
    fireEvent.click(button('Quality'));
    expect(within(sheet()).getByText(/Refund \$2\.50 on the card terminal first/)).toBeTruthy();
  });

  // Q-89 (owner, 2026-11-23): money back while the driver still holds the cash.
  it('for cash the driver still holds it says where the money comes from, and that the register stays shut', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({
              tender: 'DRIVER_CASH',
              originalTender: 'DRIVER_CASH',
              driverNotCashedOut: true,
              refundFromDriver: true,
            }),
          ],
        }),
      )
      .on('POST', REFUND, refunded(250, 1939))
      .install();
    renderSheet();
    await screen.findByRole('button', { name: 'Record a refund' });
    // No "cash the driver out first": the hub takes the refund now.
    expect(within(sheet()).queryByText(/Cash this driver out first/)).toBeNull();
    expect(
      within(sheet()).getByText(/A refund now comes off what the driver hands in/),
    ).toBeTruthy();
    fireEvent.click(button('Record a refund'));
    // It is cash, said as cash.
    expect(within(sheet()).getByText(/Money given back on/).textContent).toMatch(/Cash \$21\.89/);
    type('250');
    fireEvent.click(button('Quality'));
    expect(
      within(sheet()).getByText(
        /The driver gives \$2\.50 back from the cash they hold: it comes off what the driver hands in, and the register does not open/,
      ),
    ).toBeTruthy();
    expect(within(sheet()).queryByText(/from the register, then record it/)).toBeNull();
    fireEvent.click(button(/^Record refund/));
    expect(
      await within(sheet()).findByText(
        /Refund recorded: \$2\.50 cash, off what the driver hands in\. \$19\.39 is left on this payment\./,
      ),
    ).toBeTruthy();
  });

  it('once all of it was given back off the driver, the payment no longer says where a refund would come from', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({
              tender: 'DRIVER_CASH',
              originalTender: 'DRIVER_CASH',
              driverNotCashedOut: true,
              canRefund: false,
              refundedCents: 2189,
              refunds: [
                {
                  refundId: '019a4b2c-0000-7000-8000-0000000000e1',
                  amountCents: 2189,
                  reason: 'Quality',
                  refundedAt: '2026-11-11T19:30:00.000Z',
                  refundedBy: 'Sam',
                },
              ],
            }),
          ],
        }),
      )
      .install();
    renderSheet();
    await within(sheet()).findByText(/Refunded \$21\.89/);
    expect(within(sheet()).queryByText(/Cash this driver out first/)).toBeNull();
    expect(within(sheet()).queryByText(/comes off what the driver hands in/)).toBeNull();
  });

  it('for a cashed-out driver`s cash it is a register refund, worded as cash', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({
              tender: 'DRIVER_CASH',
              originalTender: 'DRIVER_CASH',
              driverNotCashedOut: false,
            }),
          ],
        }),
      )
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    expect(within(sheet()).getByText(/Money given back on/).textContent).toMatch(/Cash \$21\.89/);
    type('250');
    fireEvent.click(button('Quality'));
    expect(
      within(sheet()).getByText(/Give \$2\.50 from the register, then record it/),
    ).toBeTruthy();
  });

  it('staff who are not managers see the refunds but cannot record one', async () => {
    hub.on('GET', LIST, ok({ payments: [payment()] })).install();
    renderSheet(false);
    await screen.findByRole('list', { name: 'Payments recorded on this order' });
    expect(within(sheet()).queryByRole('button', { name: 'Record a refund' })).toBeNull();
    expect(within(sheet()).getByText(/A manager signs in to record a refund/)).toBeTruthy();
  });

  it('after a lost reply only the same refund can be sent again', async () => {
    let answers = 0;
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', REFUND, () => (++answers === 1 ? DOWN : refunded(500, 1689)))
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('500');
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    expect(await within(sheet()).findByText(/may not be recorded yet/)).toBeTruthy();
    // The amount and the reason are locked: only the same request goes again.
    expect(button('Quality').disabled).toBe(true);
    expect(button('5').disabled).toBe(true);
    fireEvent.click(button('Try again'));
    await within(sheet()).findByText(/^Refund recorded: \$5\.00 cash\./);
    const [first, second] = hub.callsTo('POST', REFUND);
    expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
    expect(second?.body).toEqual(first?.body);
  });

  it('says plainly when the hub refuses, and nothing is claimed', async () => {
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', REFUND, () =>
        envelope(
          409,
          'TENDER_REFUND_AMOUNT_EXCEEDED',
          'The refund exceeds what remains on this payment',
        ),
      )
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a refund' }));
    type('500');
    fireEvent.click(button('Late'));
    fireEvent.click(button('Record refund $5.00'));
    expect((await within(sheet()).findByRole('alert')).textContent).toMatch(/exceeds what remains/);
    expect(within(sheet()).queryByText(/^Refund recorded/)).toBeNull();
    await waitFor(() => {
      expect(hub.callsTo('GET', LIST).length).toBeGreaterThan(1);
    });
  });
});
