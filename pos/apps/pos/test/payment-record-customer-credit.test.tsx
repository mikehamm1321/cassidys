import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { OrderTenders } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { PaymentRecordSheet } from '../src/order/PaymentRecordSheet';
import { RecordRefund } from '../src/order/RecordRefund';
import { envelope, FakeHub, type FakeResponse } from './fake-hub';

/**
 * ADR-0019 on the order's Payment sheet: a payment by credit is listed as "Customer credit"
 * and can be undone there (the credit goes back on the customer's file). It is never
 * refunded and never corrected: the hub refuses both, so the sheet offers neither.
 */
const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const CREDIT_PAY = '019a4b2c-0000-7000-8000-0000000000c3';
const LIST = `/v1/orders/${ORDER}/tenders`;
const UNDO = '/v1/tenders/undo';

const payment = (over: Record<string, unknown> = {}) => ({
  paymentId: CREDIT_PAY,
  tender: 'CUSTOMER_CREDIT',
  amountCents: 1200,
  recordedAt: '2026-11-24T19:12:00.000Z',
  recordedBy: 'Sam',
  undone: false,
  canUndo: true,
  ...over,
});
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

function renderSheet() {
  const onChanged = vi.fn();
  render(
    <ToastProvider>
      <PaymentRecordSheet
        orderId={ORDER}
        revision={3}
        displayNumber={12}
        canRefund
        onChanged={onChanged}
        onClose={vi.fn()}
      />
    </ToastProvider>,
  );
  return { onChanged };
}
const sheet = () => screen.getByRole('dialog', { name: 'Payment record · order #12' });

describe('a payment by customer credit on the Payment sheet', () => {
  it('listed as "Customer credit", with its undo, and the words say where the credit goes', async () => {
    hub
      .on('GET', LIST, ok({ payments: [payment()], dueCents: 989, orderRevision: 3 }))
      .on(
        'POST',
        UNDO,
        ok(
          {
            reversalId: '019a4b2c-0000-7000-8000-0000000000d1',
            paymentId: CREDIT_PAY,
            orderId: ORDER,
            orderRevision: 4,
            tender: 'CUSTOMER_CREDIT',
            amountCents: 1200,
          },
          201,
        ),
      )
      .install();
    const { onChanged } = renderSheet();
    const list = await screen.findByRole('list', { name: 'Payments recorded on this order' });
    expect(within(list).getByText('Customer credit $12.00')).toBeTruthy();
    expect(within(list).queryByRole('button', { name: 'Record a refund' })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: 'Undo this payment' }));
    const undo = within(sheet()).getByRole('group', { name: 'Why is this payment undone?' });
    expect(within(undo).getByText("The credit goes back on the customer's file.")).toBeTruthy();
    // Each reason says what happens to the credit, never the register or the card terminal.
    for (const [reason, words] of [
      ['Wrong button', /It was paid another way\. The credit goes back on the customer's file\./],
      ['Not paid yet', /recorded by mistake\. The credit goes back on the customer's file\./],
      ['Money given back', /The customer gets the credit back\./],
    ] as const) {
      fireEvent.click(within(undo).getByRole('button', { name: reason }));
      const help = within(undo).getByText(words);
      expect(help.textContent).not.toMatch(/register|card terminal/);
    }
    fireEvent.click(within(undo).getByRole('button', { name: 'Yes, undo it' }));
    expect(
      await within(sheet()).findByText(
        /Undone: \$12\.00 customer credit\. The credit is back on the customer's file\./,
      ),
    ).toBeTruthy();
    expect(hub.callsTo('POST', UNDO)[0]?.body).toEqual({
      paymentId: CREDIT_PAY,
      orderId: ORDER,
      expectedRevision: 3,
      reason: 'MONEY_RETURNED',
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('never a refund button for it, even with an answer that says otherwise; a plain line why', async () => {
    hub
      .on(
        'GET',
        LIST,
        ok({
          payments: [
            payment({ canUndo: false, canRefund: true }),
            payment({
              paymentId: '019a4b2c-0000-7000-8000-0000000000c4',
              tender: 'CASH',
              canUndo: false,
              canRefund: true,
            }),
          ],
          dueCents: 0,
          orderRevision: 3,
        }),
      )
      .install();
    renderSheet();
    const list = await screen.findByRole('list', { name: 'Payments recorded on this order' });
    const [credit, cash] = within(list).getAllByRole('listitem');
    if (credit === undefined || cash === undefined) throw new Error('two rows');
    expect(within(credit).queryByRole('button')).toBeNull();
    expect(
      within(credit).getByText(
        'Customer credit is not refunded: it is put back by undoing the payment or cancelling the order.',
      ),
    ).toBeTruthy();
    // The cash payment beside it keeps its refund.
    expect(within(cash).getByRole('button', { name: 'Record a refund' })).toBeTruthy();
  });

  it('the hub’s refusal of a refund of credit is worded plainly', async () => {
    hub
      .on(
        'POST',
        '/v1/tenders/refund',
        envelope(409, 'TENDER_REFUND_CUSTOMER_CREDIT', 'Customer credit is put back by undoing'),
      )
      .install();
    const tenders = {
      payments: [{ ...payment(), refunds: [], refundedCents: 0, canRefund: true }],
    } as unknown as OrderTenders;
    const [only] = tenders.payments;
    if (only === undefined) throw new Error('one payment');
    render(
      <RecordRefund
        orderId={ORDER}
        revision={3}
        payment={{ ...only, originalTender: 'CUSTOMER_CREDIT', corrections: [] }}
        onRecorded={vi.fn()}
        onStale={vi.fn()}
        onBack={vi.fn()}
        onBusy={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /All of it/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Other' }));
    fireEvent.click(screen.getByRole('button', { name: /^Record refund/ }));
    expect(
      await screen.findByText(
        "Not recorded: customer credit is not refunded. Undo the payment or cancel the order to put it back on the customer's file.",
      ),
    ).toBeTruthy();
  });
});
