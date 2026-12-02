import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { PaymentRecordSheet } from '../src/order/PaymentRecordSheet';
import { RECEIPT_HUB_AWAY, RECEIPT_SENT } from '../src/printing/ReceiptButton';
import { DOWN, envelope, FakeHub } from './fake-hub';

const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const RECEIPT = `/v1/orders/${ORDER}/receipt`;
const JOB = '019a4b2c-0000-7000-8000-0000000000f1';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().on('GET', `/v1/orders/${ORDER}/tenders`, {
    status: 200,
    body: { payments: [] },
  });
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

function renderSheet() {
  render(
    <ToastProvider>
      <PaymentRecordSheet
        orderId={ORDER}
        revision={3}
        displayNumber={12}
        onChanged={vi.fn()}
        onClose={vi.fn()}
      />
    </ToastProvider>,
  );
  return within(screen.getByRole('dialog', { name: 'Payment record · order #12' })).getByRole(
    'button',
    { name: 'Receipt' },
  );
}
const presses = () => hub.calls.filter((c) => c.method === 'POST' && c.url.endsWith(RECEIPT));
const sent = { status: 201, body: { jobId: JOB, printerName: 'Counter' } };

describe('the Receipt button on the payment record', () => {
  it('sends one request per press and says it went to the printer; the next press is a copy', async () => {
    hub.on('POST', RECEIPT, sent).install();
    const button = renderSheet();
    fireEvent.click(button);
    // A second tap while the first is on its way sends nothing.
    fireEvent.click(button);
    expect(await screen.findByText(RECEIPT_SENT)).toBeTruthy();
    expect(screen.getByText('Counter')).toBeTruthy();
    expect(presses()).toHaveLength(1);
    expect(presses()[0]?.body).toEqual({ copy: false });
    const firstKey = presses()[0]?.headers['idempotency-key'];
    expect(firstKey).toBeTruthy();

    fireEvent.click(button);
    expect(await screen.findByText('Receipt copy sent to the printer.')).toBeTruthy();
    expect(presses()).toHaveLength(2);
    expect(presses()[1]?.body).toEqual({ copy: true });
    expect(presses()[1]?.headers['idempotency-key']).not.toBe(firstKey);
  });

  it('says plainly when this terminal has no receipt printer', async () => {
    const words = 'No receipt printer is set up for this terminal. A manager sets it in Printers.';
    hub.on('POST', RECEIPT, envelope(409, 'RECEIPT_NO_PRINTER', words)).install();
    fireEvent.click(renderSheet());
    expect(await screen.findByText(words)).toBeTruthy();
    expect(presses()).toHaveLength(1);
  });

  it('says the hub did not answer, and the next press repeats the same request', async () => {
    let answer = DOWN;
    hub.on('POST', RECEIPT, () => answer).install();
    const button = renderSheet();
    fireEvent.click(button);
    expect(await screen.findByText(RECEIPT_HUB_AWAY)).toBeTruthy();
    await waitFor(() => {
      expect(button).not.toHaveProperty('disabled', true);
    });
    answer = sent;
    fireEvent.click(button);
    expect(await screen.findByText(RECEIPT_SENT)).toBeTruthy();
    expect(presses()).toHaveLength(2);
    expect(presses()[1]?.headers['idempotency-key']).toBe(presses()[0]?.headers['idempotency-key']);
    expect(presses()[1]?.body).toEqual({ copy: false });
  });
});

describe('the Receipt result stays beside the button', () => {
  it('keeps the sent message as a status after the toast time, until the next press', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      hub.on('POST', RECEIPT, sent).install();
      const button = renderSheet();
      fireEvent.click(button);
      const status = await screen.findByRole('status');
      expect(status.textContent).toContain(RECEIPT_SENT);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getByRole('status').textContent).toContain(RECEIPT_SENT);
      // A new press clears the old message while it is on its way.
      hub.on('POST', RECEIPT, sent);
      fireEvent.click(button);
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a failure as an alert that stays', async () => {
    const words = 'No receipt printer is set up for this terminal.';
    hub.on('POST', RECEIPT, envelope(409, 'RECEIPT_NO_PRINTER', words)).install();
    fireEvent.click(renderSheet());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(words);
    expect(alert.textContent).toContain('No receipt printed');
  });
});
