import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TenderCorrections } from '../src/components/TenderCorrections';
import { UnsavedChangesProvider, useUnsavedChanges } from '../src/state/unsaved';
import { FakeHub, envelope } from './fake-hub';

const paymentId = '00000000-0000-4000-8000-000000000001',
  orderId = '00000000-0000-4000-8000-000000000002';
const listUrl = '/v1/reports/daily-close/tenders',
  correctionUrl = '/v1/tenders/correct';
const receipt = {
  paymentId,
  orderId,
  orderRevision: 4,
  displayNumber: 17,
  amountCents: 2189,
  originalTender: 'CASH',
  tender: 'CASH',
  recordedAt: '2026-11-10T20:00:00Z',
};
const page = { businessDate: '2026-11-10', payments: [receipt], nextCursor: null };
const success = {
  status: 201,
  body: {
    correctionId: '00000000-0000-4000-8000-000000000003',
    paymentId,
    orderId,
    orderRevision: 5,
    from: 'CASH',
    to: 'CREDIT',
    amountCents: 2189,
  },
};
function setup() {
  const server = new FakeHub()
    .on('GET', listUrl, { status: 200, body: page })
    .on('GET', `/v1/orders/${orderId}/tenders`, {
      status: 200,
      body: {
        dueCents: 0,
        orderRevision: 2,
        payments: [
          {
            paymentId,
            tender: 'CASH',
            originalTender: 'CASH',
            amountCents: 2189,
            recordedAt: receipt.recordedAt,
            recordedBy: 'Cashier',
            undone: false,
            canUndo: false,
            corrections: [],
          },
        ],
      },
    });
  const onChanged = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const mount = () => {
    server.install();
    render(
      <QueryClientProvider client={client}>
        <TenderCorrections businessDate="2026-11-10" onChanged={onChanged} />
      </QueryClientProvider>,
    );
  };
  return { server, onChanged, mount, client };
}
afterEach(() => {
  vi.unstubAllGlobals();
});
it.each(['changed', 'unavailable'])(
  'replays an uncertain command even when refreshed history is %s',
  async (state) => {
    const { server, mount, client } = setup();
    server.on('POST', correctionUrl, envelope(503, 'HUB_UNAVAILABLE', 'Lost success reply'));
    mount();
    await choose();
    fireEvent.change(screen.getByLabelText('Reason for correction'), {
      target: { value: 'Correct slip' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Record as Credit' }));
    await screen.findByText(/Lost success reply/);
    server.on(
      'GET',
      `/v1/orders/${orderId}/tenders`,
      state === 'unavailable'
        ? envelope(503, 'UNAVAILABLE', 'History unavailable')
        : {
            status: 200,
            body: {
              dueCents: 0,
              orderRevision: 2,
              payments: [
                {
                  paymentId,
                  tender: 'CREDIT',
                  originalTender: 'CASH',
                  amountCents: 2189,
                  recordedAt: receipt.recordedAt,
                  recordedBy: 'Cashier',
                  undone: false,
                  canUndo: false,
                  corrections: [],
                },
              ],
            },
          },
    );
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['payment-history', orderId] });
    });
    await screen.findByText(
      state === 'changed' ? /This payment changed/ : /Could not load payment history/,
    );
    server.on('POST', correctionUrl, success);
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry this correction' });
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry);
    await screen.findByText('Payment record corrected. The order is still paid and completed.');
    const calls = server.calls.filter((c) => c.method === 'POST');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['idempotency-key']).toBe(calls[1]?.headers['idempotency-key']);
  },
);
it('keeps the confirmation path while the original request is still in progress', async () => {
  const { server, mount } = setup();
  server.on('POST', correctionUrl, envelope(503, 'HUB_UNAVAILABLE', 'Lost reply'));
  mount();
  await choose();
  fireEvent.change(screen.getByLabelText('Reason for correction'), {
    target: { value: 'Correct slip' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Record as Credit' }));
  await screen.findByText(/Lost reply/);
  server.on(
    'POST',
    correctionUrl,
    envelope(409, 'IDEMPOTENCY_IN_PROGRESS', 'Still processing', { retryable: true }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Retry this correction' }));
  await screen.findByText(/Still processing/);
  server.on('POST', correctionUrl, success);
  fireEvent.click(screen.getByRole('button', { name: 'Retry this correction' }));
  await screen.findByText('Payment record corrected. The order is still paid and completed.');
  const calls = server.calls.filter((c) => c.method === 'POST');
  expect(calls).toHaveLength(3);
  expect(new Set(calls.map((c) => c.headers['idempotency-key'])).size).toBe(1);
});
async function choose() {
  fireEvent.click(screen.getByRole('button', { name: 'Review recorded payments' }));
  const table = await screen.findByRole('table', { name: 'Completed counter payments' });
  fireEvent.click(within(table).getByRole('button', { name: 'Correct order #17' }));
  await screen.findByRole('form', { name: 'Correct payment record' });
}
it('shows the whole amount and original tender, requires a reason, records once and refreshes totals', async () => {
  const { server, onChanged, mount } = setup();
  server.on('POST', correctionUrl, success);
  mount();
  await choose();
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Record as Credit' });
  expect(submit.disabled).toBe(true);
  expect(screen.getByText(/No money moves/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Reason for correction'), {
    target: { value: 'Cash button used for card slip' },
  });
  // Wait until history is loaded so a different disabled guard cannot mask a missing reason rule.
  await waitFor(() => {
    expect(submit.disabled).toBe(false);
  });
  fireEvent.change(screen.getByLabelText('Reason for correction'), { target: { value: '   ' } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Reason for correction'), {
    target: { value: 'Cash button used for card slip' },
  });
  fireEvent.click(submit);
  fireEvent.click(submit);
  await screen.findByText('Payment record corrected. The order is still paid and completed.');
  const calls = server.calls.filter((c) => c.method === 'POST');
  expect(calls).toHaveLength(1);
  expect(calls[0]?.body).toEqual({
    paymentId,
    orderId,
    expectedRevision: 4,
    tender: 'CREDIT',
    reason: 'Cash button used for card slip',
  });
  expect(calls[0]?.headers['idempotency-key']).toBeTruthy();
  expect(onChanged).toHaveBeenCalledTimes(1);
});
it('keeps the same key and payload after an uncertain reply and disables editing until retry resolves', async () => {
  const { server, mount } = setup();
  server.on('POST', correctionUrl, envelope(503, 'HUB_UNAVAILABLE', 'Uncertain reply'));
  mount();
  await choose();
  fireEvent.change(screen.getByLabelText('Reason for correction'), {
    target: { value: 'Synthetic correction' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Record as Credit' }));
  await screen.findByRole('alert');
  expect(screen.getByLabelText<HTMLTextAreaElement>('Reason for correction').disabled).toBe(true);
  expect(screen.queryByRole('button', { name: 'Record as Credit' })).toBeNull();
  server.on('POST', correctionUrl, success);
  fireEvent.click(screen.getByRole('button', { name: 'Retry this correction' }));
  await screen.findByText('Payment record corrected. The order is still paid and completed.');
  const calls = server.calls.filter((c) => c.method === 'POST');
  expect(calls).toHaveLength(2);
  expect(calls[0]?.body).toEqual(calls[1]?.body);
  expect(calls[0]?.headers['idempotency-key']).toBe(calls[1]?.headers['idempotency-key']);
});
it('loads the next cursor page and reports lookup errors without presenting an empty successful day', async () => {
  const { server, mount } = setup();
  server.on('GET', listUrl, (c) =>
    c.url.includes('after=')
      ? envelope(503, 'UNAVAILABLE', 'Lookup unavailable')
      : { status: 200, body: { ...page, nextCursor: paymentId } },
  );
  mount();
  fireEvent.click(screen.getByRole('button', { name: 'Review recorded payments' }));
  await screen.findByRole('table', { name: 'Completed counter payments' });
  fireEvent.click(screen.getByRole('button', { name: 'Next payments' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Lookup unavailable');
  expect(screen.queryByRole('table', { name: 'Completed counter payments' })).toBeNull();
  expect(server.calls.some((c) => c.url.includes(`after=${paymentId}`))).toBe(true);
});
it('shows the original receipt and correction history, and refuses a stale selected tender', async () => {
  const { server, mount } = setup();
  server.on('GET', `/v1/orders/${orderId}/tenders`, {
    status: 200,
    body: {
      dueCents: 0,
      orderRevision: 2,
      payments: [
        {
          paymentId,
          tender: 'CREDIT',
          originalTender: 'CASH',
          amountCents: 2189,
          recordedAt: receipt.recordedAt,
          recordedBy: 'Cashier',
          undone: false,
          canUndo: false,
          corrections: [
            {
              correctionId: success.body.correctionId,
              from: 'CASH',
              to: 'CREDIT',
              amountCents: 2189,
              reason: 'Matched the card slip',
              correctedAt: receipt.recordedAt,
              correctedBy: 'Manager',
            },
          ],
        },
      ],
    },
  });
  mount();
  await choose();
  expect((await screen.findByRole('list', { name: 'Correction history' })).textContent).toContain(
    'Matched the card slip',
  );
  expect(screen.getByRole('alert').textContent).toContain('This payment changed');
  fireEvent.change(screen.getByLabelText('Reason for correction'), {
    target: { value: 'Another edit' },
  });
  fireEvent.submit(screen.getByRole('form', { name: 'Correct payment record' }));
  expect(server.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
});
it('requires reloading after a known refusal instead of retrying a stale correction', async () => {
  const { server, mount } = setup();
  server.on(
    'POST',
    correctionUrl,
    envelope(409, 'TENDER_CORRECTION_CONFLICT', 'The order changed'),
  );
  mount();
  await choose();
  fireEvent.change(screen.getByLabelText('Reason for correction'), {
    target: { value: 'Correct receipt' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Record as Credit' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Reload the payments');
  expect(screen.queryByRole('button', { name: 'Retry this correction' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Back to payments' }));
  await screen.findByRole('table', { name: 'Completed counter payments' });
  expect(server.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
});
// Backlog 9: a reason being written joins the shared "Leave without saving?".
it('asks before leaving or going back with a reason written; after the correction nothing is asked', async () => {
  const { server } = setup();
  server.on('POST', correctionUrl, success);
  server.install();
  function Probe() {
    const { leave } = useUnsavedChanges();
    return (
      <button
        type="button"
        onClick={() => {
          leave('view', () => undefined);
        }}
      >
        Go elsewhere
      </button>
    );
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <UnsavedChangesProvider>
        <TenderCorrections businessDate="2026-11-10" onChanged={() => undefined} />
        <Probe />
      </UnsavedChangesProvider>
    </QueryClientProvider>,
  );
  await choose();
  const reason = () => screen.getByLabelText<HTMLTextAreaElement>('Reason for correction');
  fireEvent.change(reason(), { target: { value: 'Card slip' } });
  const what = 'Your changes to the payment correction for order #17 will be lost.';
  fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
  let ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
  expect(ask.textContent).toContain(what);
  fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
  await waitFor(() => {
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
  expect(reason().value).toBe('Card slip');
  // Back to payments asks too.
  fireEvent.click(screen.getByRole('button', { name: 'Back to payments' }));
  ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
  expect(ask.textContent).toContain(what);
  fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
  await waitFor(() => {
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Record as Credit' });
  await waitFor(() => {
    expect(submit.disabled).toBe(false);
  });
  fireEvent.click(submit);
  await screen.findByText('Payment record corrected. The order is still paid and completed.');
  fireEvent.click(screen.getByRole('button', { name: 'Go elsewhere' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
});
