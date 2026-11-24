import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { PaymentRecordSheet } from '../src/order/PaymentRecordSheet';
import { DOWN, envelope, FakeHub, type FakeResponse } from './fake-hub';

const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const CASH = '019a4b2c-0000-7000-8000-0000000000c1';
const OLD = '019a4b2c-0000-7000-8000-0000000000c0';
const LIST = `/v1/orders/${ORDER}/tenders`;
const UNDO = '/v1/tenders/undo';

const payment = (over: Record<string, unknown> = {}) => ({
  paymentId: CASH,
  tender: 'CASH',
  amountCents: 2189,
  recordedAt: '2026-11-11T19:12:00.000Z',
  recordedBy: 'Sam',
  undone: false,
  canUndo: true,
  ...over,
});
const ok = (body: unknown, status = 200): FakeResponse => ({ status, body });
const undone = ok(
  {
    reversalId: '019a4b2c-0000-7000-8000-0000000000d1',
    paymentId: CASH,
    orderId: ORDER,
    orderRevision: 4,
    tender: 'CASH',
    amountCents: 2189,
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

function renderSheet() {
  const onChanged = vi.fn();
  const onClose = vi.fn();
  render(
    <ToastProvider>
      <PaymentRecordSheet
        orderId={ORDER}
        revision={3}
        displayNumber={12}
        onChanged={onChanged}
        onClose={onClose}
      />
    </ToastProvider>,
  );
  return { onChanged, onClose };
}
const sheet = () => screen.getByRole('dialog', { name: 'Payment record · order #12' });
const button = (name: string | RegExp) =>
  within(sheet()).getByRole<HTMLButtonElement>('button', { name });

describe('the payment record of an order (M6-T06b)', () => {
  it('shows what was recorded, by whom, and offers the undo only where it is possible', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({ paymentId: OLD, tender: 'CREDIT', undone: true, canUndo: false }),
            payment(),
            payment({
              paymentId: '019a4b2c-0000-7000-8000-0000000000c2',
              tender: 'DRIVER_CASH',
              canUndo: false,
              recordedBy: null,
            }),
          ],
        }),
      )
      .install();
    renderSheet();
    const list = await screen.findByRole('list', { name: 'Payments recorded on this order' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^Credit card \$21\.89 · undone/),
      expect.stringMatching(/^Cash \$21\.89.*Sam.*Undo this payment$/),
      expect.stringMatching(/^Cash collected by the driver \$21\.89/),
    ]);
    expect(within(list).getAllByRole('button', { name: 'Undo this payment' })).toHaveLength(1);
  });

  it('a manager undoes a payment after saying what happened, and the order is reloaded', async () => {
    let listed = [payment()];
    hub
      .on('GET', LIST, () => ok({ payments: listed }))
      .on('POST', UNDO, () => {
        listed = [payment({ undone: true, canUndo: false })];
        return undone;
      })
      .install();
    const { onChanged } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    // Nothing is undone before a reason is chosen.
    expect(button('Yes, undo it').disabled).toBe(true);
    // The line under the reasons is there from the start and only its words change, so the
    // confirm button does not move under a finger when a reason is pressed.
    const help = within(sheet()).getByText('Press what happened first.');
    fireEvent.click(button('Wrong button'));
    expect(help.textContent).toMatch(/then press Pay and choose the right one/);
    expect(hub.callsTo('POST', UNDO)).toHaveLength(0);
    fireEvent.click(button('Yes, undo it'));
    expect(await within(sheet()).findByText(/^Undone: \$21\.89 cash\./)).toBeTruthy();
    expect(hub.callsTo('POST', UNDO)[0]?.body).toEqual({
      paymentId: CASH,
      orderId: ORDER,
      expectedRevision: 3,
      reason: 'WRONG_BUTTON',
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(within(sheet()).queryByRole('button', { name: 'Undo this payment' })).toBeNull();
    });
    expect(within(sheet()).getByText(/undone/)).toBeTruthy();
  });

  it('cash a driver collected, on a cancelled order: only "Money given back", as the hub takes (Q-81)', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({
              tender: 'DRIVER_CASH',
              undoReasons: ['MONEY_RETURNED'],
              driverNotCashedOut: false,
            }),
          ],
        }),
      )
      .on('POST', UNDO, undone)
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    const reasons = within(screen.getByRole('group', { name: 'Why is this payment undone?' }));
    expect(reasons.queryByRole('button', { name: 'Wrong button' })).toBeNull();
    expect(reasons.queryByRole('button', { name: 'Not paid yet' })).toBeNull();
    fireEvent.click(button('Money given back'));
    fireEvent.click(button('Yes, undo it'));
    await waitFor(() => {
      expect(hub.callsTo('POST', UNDO)[0]?.body).toMatchObject({ reason: 'MONEY_RETURNED' });
    });
  });

  it('a hub that does not list the reasons: driver cash still offers only "Money given back"', async () => {
    hub.on('GET', LIST, ok({ payments: [payment({ tender: 'DRIVER_CASH' })] })).install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    const reasons = within(screen.getByRole('group', { name: 'Why is this payment undone?' }));
    expect(reasons.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Money given back',
      'Yes, undo it',
      'Keep it',
    ]);
  });

  it('counter cash keeps every reason the hub lists', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [payment({ undoReasons: ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED'] })],
        }),
      )
      .install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    for (const name of ['Wrong button', 'Not paid yet', 'Money given back'])
      expect(button(name)).toBeTruthy();
  });

  it('the driver is not cashed out yet: the row says what to do first, and offers nothing', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({
              tender: 'DRIVER_CASH',
              canUndo: false,
              canRefund: false,
              undoReasons: [],
              driverNotCashedOut: true,
            }),
          ],
        }),
      )
      .install();
    renderSheet();
    const list = await screen.findByRole('list', { name: 'Payments recorded on this order' });
    expect(
      within(list).getByText(
        'Cash this driver out first; then the money can be given back from the drawer.',
      ),
    ).toBeTruthy();
    expect(within(list).queryByRole('button')).toBeNull();
  });

  it('Keep it changes nothing', async () => {
    hub.on('GET', LIST, ok({ payments: [payment()] })).install();
    renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    fireEvent.click(button('Not paid yet'));
    fireEvent.click(button('Keep it'));
    expect(hub.callsTo('POST', UNDO)).toHaveLength(0);
    expect(button('Undo this payment')).toBeTruthy();
  });

  it('a cashier gets a manager PIN for exactly this undo, then the same undo goes again', async () => {
    const challenge = 'c'.repeat(64);
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', UNDO, (call) =>
        (call.body as { overrideId?: string }).overrideId === 'ov-1'
          ? undone
          : envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve undoing a payment', {
              details: { permission: 'REFUND', overridable: true, challenge },
            }),
      )
      .on('POST', '/v1/auth/override', {
        status: 201,
        body: {
          overrideId: 'ov-1',
          approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
          permission: 'REFUND',
          expiresAt: '2026-11-11T19:20:00.000Z',
        },
      })
      .install();
    const { onChanged } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    fireEvent.click(button('Money given back'));
    fireEvent.click(button('Yes, undo it'));
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    expect(within(approval).getByText(/undo \$21\.89 cash on order #12/)).toBeTruthy();
    for (const d of '2222') fireEvent.click(within(approval).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/^Undone: \$21\.89 cash\./)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/auth/override')[0]?.body).toMatchObject({
      permission: 'REFUND',
      challenge,
    });
    const [first, second] = hub.callsTo('POST', UNDO);
    expect(second?.body).toEqual({
      ...(first?.body as object),
      overrideId: 'ov-1',
    });
    expect((second?.body as { reason: string }).reason).toBe('MONEY_RETURNED');
    expect(second?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('after a lost reply only the same undo can be sent again', async () => {
    hub
      .on('GET', LIST, ok({ payments: [payment()] }))
      .on('POST', UNDO, DOWN)
      .install();
    const { onChanged, onClose } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    fireEvent.click(button('Not paid yet'));
    fireEvent.click(button('Yes, undo it'));
    expect(await within(sheet()).findByText(/this may not be undone yet/)).toBeTruthy();
    for (const name of ['Wrong button', 'Money given back', 'Yes, undo it', 'Keep it'])
      expect(button(name).disabled).toBe(true);
    hub.on('POST', UNDO, undone);
    fireEvent.click(button('Try again'));
    expect(await within(sheet()).findByText(/^Undone: \$21\.89 cash\./)).toBeTruthy();
    const calls = hub.callsTo('POST', UNDO);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.headers['idempotency-key']).toBe(calls[0]?.headers['idempotency-key']);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says plainly when the hub refuses, and shows the list as it is now', async () => {
    let listed = [payment()];
    hub
      .on('GET', LIST, () => ok({ payments: listed }))
      .on('POST', UNDO, () => {
        listed = [payment({ undone: true, canUndo: false })];
        return envelope(409, 'TENDER_ALREADY_UNDONE', 'This payment was already undone');
      })
      .install();
    const { onChanged } = renderSheet();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this payment' }));
    fireEvent.click(button('Wrong button'));
    fireEvent.click(button('Yes, undo it'));
    expect(await within(sheet()).findByText('This payment was already undone.')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(hub.callsTo('GET', LIST)).toHaveLength(2);
    });
  });
});
