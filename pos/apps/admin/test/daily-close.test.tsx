import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, within, waitFor, render, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DailyCloseTab } from '../src/components/DailyCloseTab';
import type { DailyClosePreview, BusinessDayReview } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay, expectLeavesFreely } from './leave';
import { renderApp, navItem, queryNavItem } from './render';

const zero = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };
const preview = (date = '2026-11-09'): DailyClosePreview => ({
  status: 'PREVIEW',
  businessDate: date,
  timeZone: 'America/Los_Angeles',
  cutoff: '04:00',
  periodStart: `${date}T12:00:00.000Z`,
  periodEnd: '2026-11-10T12:00:00.000Z',
  asOf: '2026-11-10T03:00:00.000Z',
  generatedAt: '2026-11-10T03:00:00.000Z',
  totals: {
    earlierOrderChanges: {
      orders: 1,
      netCents: -1000,
      taxCents: -90,
      feeCents: 0,
      totalCents: -1090,
      voidedOrders: 1,
      voidedCents: 1090,
    },
    sales: {
      orders: 3,
      grossCents: 14000,
      discountCents: 0,
      netCents: 14000,
      taxCents: 1000,
      feeCents: 0,
      totalCents: 15000,
      averageCents: 4667,
      voidedOrders: 1,
      voidedCents: 1200,
      byType: [{ type: 'PICKUP', orders: 3 }],
    },
    tenders: {
      cash: { ...zero, receivedCents: 5500, refundedCents: 500, netCents: 5000 },
      credit: { ...zero, receivedCents: 10000, netCents: 10000 },
      online: zero,
      otherCard: zero,
      testCard: { ...zero, receivedCents: 2000, netCents: 2000 },
      customerCredit: zero,
      shopNetCents: 15000,
      shopRefundedCents: 500,
      counterCashCents: 4000,
      driverCashCents: 1000,
    },
    register: {
      movementCents: 4500,
      bankIssuedCents: 2000,
      handedInCents: 2500,
      cardTipsPaidCents: 0,
    },
  },
  noSaleCount: 7,
});
const review = (date?: string): BusinessDayReview => ({
  report: preview(date),
  close: null,
  reviewToken: 'a'.repeat(64),
  readiness: {
    ready: true,
    openOrders: 0,
    pendingPayments: 0,
    pendingRefunds: 0,
    unsettledDrivers: 0,
  },
});
const reviewUrl = '/v1/business-days/review';
const closeUrl = '/v1/business-days/close';
const closed = () => ({
  id: '00000000-0000-7000-8000-000000000011',
  locationId: '00000000-0000-7000-8000-000000000012',
  businessDate: '2026-11-09',
  closedAt: preview().generatedAt,
  employeeId: '00000000-0000-7000-8000-000000000013',
  employeeName: 'Synthetic manager',
  report: preview(),
});
function closeHub() {
  return hub()
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'DAY_CLOSE'] },
    })
    .on('GET', reviewUrl, { status: 200, body: review() });
}
it('does not let an older review response overwrite a successful close', async () => {
  closeHub().on('POST', closeUrl, { status: 201, body: closed() }).install();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DailyCloseTab canClose />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  let release!: (value: BusinessDayReview) => void;
  const held = new Promise<BusinessDayReview>((resolve) => {
    release = resolve;
  });
  const fetching = client
    .query({ queryKey: ['daily-close', 'today'], queryFn: () => held })
    .catch(() => undefined);
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
  await waitFor(() => {
    expect(client.getQueryData<BusinessDayReview>(['daily-close', 'today'])?.close).not.toBeNull();
  });
  await act(async () => {
    release(review());
    await fetching;
  });
  expect(await screen.findByRole('heading', { name: 'Day closed' })).toBeTruthy();
  client.clear();
});
function hub(canRead = true) {
  return new FakeHub()
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: {
        ...PRINCIPAL,
        permissions: canRead ? [...PRINCIPAL.permissions, 'REPORTS_VIEW'] : PRINCIPAL.permissions,
      },
    });
}
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});
it('never restores financial cache from a late close response after report access is denied', async () => {
  const server = closeHub();
  server.install();
  const original = globalThis.fetch;
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  globalThis.fetch = (input, init) => (input === closeUrl ? held : original(input, init));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DailyCloseTab canClose />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
  server.on('GET', reviewUrl, envelope(403, 'FORBIDDEN', 'Access removed'));
  await act(async () => {
    await client.refetchQueries({ queryKey: ['daily-close', 'today'] });
    // Release before React's deferred subscriber notification renders the GET denial.
    release(new Response(JSON.stringify(closed()), { status: 201 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await screen.findByText(/Access removed/);
  expect(client.getQueryData(['daily-close', 'today'])).toBeUndefined();
  client.clear();
});
it('removes financial details when close permission is refused', async () => {
  closeHub()
    .on('POST', closeUrl, envelope(403, 'FORBIDDEN', 'Report access removed'))
    .install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
  await screen.findByText(/Report access removed/);
  expect(screen.queryByRole('table', { name: 'Payments recorded' })).toBeNull();
  expect(screen.queryByLabelText('Confirm daily close')).toBeNull();
});

it('is hidden from staff without reports permission', async () => {
  hub(false).install();
  renderApp();
  await navItem('Editor');
  expect(queryNavItem('Daily close')).toBeNull();
});
it('shows hub-chosen business date, separate tenders, test receipts and recorded cash movements as a preview', async () => {
  const server = hub().on('GET', reviewUrl, { status: 200, body: review() });
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  const page = await screen.findByRole('region', { name: 'Daily close preview' });
  const paymentTotals = await within(page).findByLabelText('Payment totals');
  expect(within(paymentTotals).getByText('$150.00')).toBeTruthy();
  expect(server.calls.find((c) => c.url.startsWith(reviewUrl))?.url).toBe(reviewUrl);
  expect(within(page).getByLabelText<HTMLInputElement>('Business date').value).toBe('2026-11-09');
  const table = within(page).getByRole('table', { name: 'Payments recorded' });
  expect(within(table).getByRole('row', { name: /Cash/ }).textContent).toContain('$50.00');
  expect(within(table).getByRole('row', { name: /Credit/ }).textContent).toContain('$100.00');
  expect(within(table).getByRole('row', { name: /Online/ }).textContent).toContain('$0.00');
  expect(within(page).getByText(/Test card payments/)).toBeTruthy();
  expect(within(page).getByText(/Compare Credit with the Echelon batch/)).toBeTruthy();
  expect(within(page).getByText(/Recorded register cash movement/)).toBeTruthy();
  expect(within(page).getByText('$45.00')).toBeTruthy();
  expect(within(page).getByText('7')).toBeTruthy();
  expect(within(page).getByText('Changes to earlier orders')).toBeTruthy();
  expect(within(page).getByText('-$10.90')).toBeTruthy();
  expect(within(page).getByText(/day is not locked/)).toBeTruthy();
  expect(within(page).queryByRole('button', { name: 'Close day' })).toBeNull();
  expect(within(page).queryByRole('button', { name: 'Review recorded payments' })).toBeNull();
});
it('shows a Customer credit row beside Cash, Credit and Online, outside the shop payments (ADR-0019)', async () => {
  const withCredit = review();
  withCredit.report.totals.tenders.customerCredit = {
    receivedCents: 8000,
    refundedCents: 1500,
    netCents: 6500,
    tipCents: 0,
  };
  hub().on('GET', reviewUrl, { status: 200, body: withCredit }).install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  const page = await screen.findByRole('region', { name: 'Daily close preview' });
  const table = await within(page).findByRole('table', { name: 'Payments recorded' });
  expect(
    within(table)
      .getAllByRole('row')
      .map((r) => r.textContent),
  ).toEqual([
    'TenderReceivedReturnedNet',
    'Cash$55.00$5.00$50.00',
    'Credit$100.00$0.00$100.00',
    'Online$0.00$0.00$0.00',
    'Customer credit$80.00$15.00$65.00',
  ]);
  // The shop's payments stay the money that came in: $150.00, not $215.00.
  const paymentTotals = within(page).getByLabelText('Payment totals');
  expect(within(paymentTotals).getByText('$150.00')).toBeTruthy();
  expect(within(paymentTotals).queryByText('$215.00')).toBeNull();
});
it('offers correction lookup only with both manager payment permissions', async () => {
  const server = hub()
    .on('GET', reviewUrl, { status: 200, body: review() })
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: {
        ...PRINCIPAL,
        permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'PAYMENT_RECORD', 'REFUND'],
      },
    });
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  await screen.findByRole('button', { name: 'Review recorded payments' });
});
it('requests the chosen date and reports hub failure rather than displaying zero takings', async () => {
  const server = hub().on('GET', reviewUrl, (call) =>
    call.url.includes('date=2026-11-08')
      ? envelope(503, 'UNAVAILABLE', 'Hub unavailable')
      : { status: 200, body: review() },
  );
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  await screen.findByRole('table', { name: 'Payments recorded' });
  fireEvent.change(screen.getByLabelText('Business date'), { target: { value: '2026-11-08' } });
  expect((await screen.findByRole('alert')).textContent).toContain('Hub unavailable');
  expect(screen.queryByRole('table', { name: 'Payments recorded' })).toBeNull();
  server.on('GET', reviewUrl, { status: 200, body: review('2026-11-08') });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('table', { name: 'Payments recorded' });
  expect(screen.queryByRole('alert')).toBeNull();
});
it('shows unfinished work and prevents close until it is resolved', async () => {
  closeHub()
    .on('GET', reviewUrl, {
      status: 200,
      body: {
        ...review(),
        readiness: {
          ready: false,
          openOrders: 2,
          pendingPayments: 1,
          pendingRefunds: 3,
          unsettledDrivers: 4,
        },
      },
    })
    .install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  const button = await screen.findByRole('button', { name: 'Close day' });
  expect(button).toHaveProperty('disabled', true);
  expect(screen.getByText('2 unfinished orders')).toBeTruthy();
  expect(screen.getByText('1 pending payment')).toBeTruthy();
  expect(screen.getByText('3 pending refunds')).toBeTruthy();
  expect(screen.getByText('4 unsettled drivers')).toBeTruthy();
});
it('confirms the date and locking consequence, sends the reviewed token once, and displays the saved close', async () => {
  const server = closeHub().on('POST', closeUrl, { status: 201, body: closed() });
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  expect(screen.getByText(/until the next business day/)).toBeTruthy();
  // In the confirmation itself (the printed heading names the day too).
  expect(
    within(screen.getByRole('region', { name: 'Confirm daily close' })).getByText(/2026-11-09/),
  ).toBeTruthy();
  const confirm = screen.getByRole('button', { name: 'Confirm and close day' });
  expect(confirm).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(confirm);
  await screen.findByRole('heading', { name: 'Day closed' });
  expect(screen.getByText(/Synthetic manager/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Close day' })).toBeNull();
  const sent = server.calls.filter((call) => call.url === closeUrl);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body).toEqual({ businessDate: '2026-11-09', reviewToken: 'a'.repeat(64) });
  expect(sent[0]?.headers['idempotency-key']).toBeTruthy();
});
it('keeps the exact close request for an uncertain reply and retries without a new key', async () => {
  let sends = 0;
  const server = closeHub().on('POST', closeUrl, () =>
    ++sends === 1
      ? envelope(503, 'UNAVAILABLE', 'Reply lost', { retryable: true })
      : { status: 201, body: closed() },
  );
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
  const retry = await screen.findByRole('button', { name: 'Retry this close' });
  expect(screen.getByLabelText('Business date')).toHaveProperty('disabled', true);
  expect(screen.queryByRole('button', { name: 'Cancel close' })).toBeNull();
  fireEvent.click(retry);
  await screen.findByRole('heading', { name: 'Day closed' });
  const sent = server.calls.filter((call) => call.url === closeUrl);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
});
it('requires a fresh review after a known stale refusal', async () => {
  const server = closeHub().on(
    'POST',
    closeUrl,
    envelope(409, 'BUSINESS_DAY_STALE_REVIEW', 'Totals changed'),
  );
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Totals changed');
  expect(screen.queryByRole('button', { name: 'Retry this close' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Review again' }));
  await waitFor(() => {
    expect(server.calls.filter((call) => call.url === reviewUrl)).toHaveLength(2);
  });
  expect(await screen.findByRole('button', { name: 'Close day' })).toHaveProperty(
    'disabled',
    false,
  );
});
// RPT-S4: a review from a hub built before the till has no `till`: no Till box (till-box.test).
it('shows no Till box for a review without a till', async () => {
  closeHub().install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  await screen.findByRole('button', { name: 'Close day' });
  expect(screen.queryByRole('region', { name: 'Till' })).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Opening till' })).toBeNull();
});
// Backlog 9: a close confirmed but not sent, or sent with no answer yet, joins the shared question.
it('asks before leaving a ticked close; Stay keeps it; Cancel close asks nothing', async () => {
  closeHub().install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  // Opened but nothing ticked: nothing to lose.
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  await expectAskedAndStay('Editor', 'the daily close for Nov 9');
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /reviewed/ }).checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel close' }));
  await expectLeavesFreely('Editor', 'Menu: Editor');
});
it('after the day is closed, leaving asks nothing', async () => {
  closeHub().on('POST', closeUrl, { status: 201, body: closed() }).install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
  await screen.findByRole('heading', { name: 'Day closed' });
  await expectLeavesFreely('Editor', 'Menu: Editor');
});
// Wave 24 leftover: the printed page says whose, which day and when it was printed.
it('prints with the heading: the report, the business day and when it was printed', async () => {
  closeHub().install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  await screen.findByRole('button', { name: 'Close day' });
  const heading = screen.getByTestId('print-heading');
  expect(heading.textContent).toContain('Daily close: 2026-11-09');
  expect(heading.textContent).toMatch(/Printed [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M/);
  expect(heading.classList.contains('print-only')).toBe(true);
});
// Q-84 (owner, 2026-11-22): a cancelled order still holding money blocks the close until the
// money is recorded as returned or a manager marks it kept by the shop.
const ORDER_A = '00000000-0000-7000-8000-0000000000a1';
const ORDER_B = '00000000-0000-7000-8000-0000000000b2';
const ORDER_C = '00000000-0000-7000-8000-0000000000c3';
const manager = '00000000-0000-7000-8000-000000000013';
const keptBy = {
  employeeId: manager,
  employeeName: 'Synthetic manager',
  keptAt: '2026-11-10T02:00:00.000Z',
  reason: 'Deposit kept',
};
const heldReview = (aKept = false): BusinessDayReview => ({
  ...review(),
  reviewToken: (aKept ? 'c' : 'b').repeat(64),
  readiness: {
    ready: aKept,
    openOrders: 0,
    pendingPayments: 0,
    pendingRefunds: 0,
    unsettledDrivers: 0,
    cancelledWithPayments: [
      {
        orderId: ORDER_A,
        displayNumber: 12,
        heldCents: 2189,
        businessDate: '2026-11-09',
        blocks: !aKept,
        dayClosed: false,
        ...(aKept ? { kept: { ...keptBy, reason: 'No-show charged' } } : {}),
      },
      {
        orderId: ORDER_B,
        displayNumber: 7,
        heldCents: 500,
        businessDate: '2026-11-09',
        blocks: false,
        dayClosed: false,
        kept: keptBy,
      },
      {
        orderId: ORDER_C,
        displayNumber: 3,
        heldCents: 1000,
        businessDate: '2026-11-08',
        blocks: false,
        dayClosed: true,
      },
    ],
  },
});
const keepUrl = `/v1/business-days/held-payments/${ORDER_A}/acknowledge`;
const keptA = {
  orderId: ORDER_A,
  displayNumber: 12,
  businessDate: '2026-11-09',
  heldCents: 2189,
  ...keptBy,
  reason: 'No-show charged',
};
it('lists held money with what blocks, keeps Close disabled, and marks one kept with a reason', async () => {
  let marked = false;
  const server = closeHub()
    .on('GET', reviewUrl, () => ({ status: 200, body: heldReview(marked) }))
    .on('POST', keepUrl, () => {
      marked = true;
      return { status: 201, body: keptA };
    });
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  expect(await screen.findByRole('button', { name: 'Close day' })).toHaveProperty('disabled', true);
  expect(screen.getByText('1 cancelled order still holds money')).toBeTruthy();
  const list = screen.getByLabelText('Cancelled orders that still hold money');
  const rows = within(list).getAllByRole('listitem');
  expect(rows[0]?.textContent).toContain('Order #12: $21.89');
  expect(rows[0]?.textContent).toContain('Blocks the close.');
  expect(rows[1]?.textContent).toContain('Order #7: $5.00');
  expect(rows[1]?.textContent).toContain(
    'Kept by the shop. Marked by Synthetic manager: Deposit kept',
  );
  expect(rows[2]?.textContent).toContain('Order #3 (Nov 8): $10.00');
  expect(rows[2]?.textContent).toContain('does not block');
  // Only the blocking one offers the mark.
  const kept = within(list).getAllByRole('button', { name: 'The shop kept this money' });
  expect(kept).toHaveLength(1);
  const markA = kept[0];
  if (!markA) throw new Error('Missing mark button');
  fireEvent.click(markA);
  const form = screen.getByRole('group', { name: 'Mark Order #12 kept' });
  expect(form.textContent).toContain('Mark $21.89 on order #12 as kept by the shop?');
  const mark = within(form).getByRole('button', { name: 'Mark kept' });
  expect(mark).toHaveProperty('disabled', true);
  fireEvent.change(within(form).getByLabelText('Why the shop kept it'), {
    target: { value: '  No-show charged ' },
  });
  expect(mark).toHaveProperty('disabled', false);
  fireEvent.click(mark);
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Close day' })).toHaveProperty('disabled', false);
  });
  const sent = server.calls.filter((c) => c.url === keepUrl);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body).toEqual({ heldCents: 2189, reason: 'No-show charged' });
  expect(sent[0]?.headers['idempotency-key']).toBeTruthy();
  expect(
    within(screen.getByLabelText('Cancelled orders that still hold money')).queryByRole('button', {
      name: 'The shop kept this money',
    }),
  ).toBeNull();
  expect(screen.getByText(/Marked by Synthetic manager: No-show charged/)).toBeTruthy();
  // The confirmation says the payments include money kept.
  fireEvent.click(screen.getByRole('button', { name: 'Close day' }));
  expect(screen.getByText(/Payments include \$26\.89 the shop kept/)).toBeTruthy();
});
it('shows a refused mark and retries an unanswered one with the same key', async () => {
  let sends = 0;
  const server = closeHub()
    .on('GET', reviewUrl, { status: 200, body: heldReview() })
    .on('POST', keepUrl, () =>
      ++sends === 1
        ? envelope(503, 'UNAVAILABLE', 'Reply lost', { retryable: true })
        : envelope(409, 'BUSINESS_DAY_STALE_REVIEW', 'This order now holds $10.00'),
    );
  server.install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  fireEvent.click(await screen.findByRole('button', { name: 'The shop kept this money' }));
  fireEvent.change(screen.getByLabelText('Why the shop kept it'), {
    target: { value: 'Deposit' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Mark kept' }));
  expect((await screen.findByText(/Reply lost/)).getAttribute('role')).toBe('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Mark kept' }));
  await screen.findByText(/This order now holds \$10\.00/);
  const sent = server.calls.filter((c) => c.url === keepUrl);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
  expect(screen.getByRole('button', { name: 'Close day' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByLabelText('Why the shop kept it')).toBeNull();
});
it('the saved close lists the money the shop kept, on screen and on paper', async () => {
  const { report: savedReport, ...close } = closed();
  closeHub()
    .on('GET', reviewUrl, {
      status: 200,
      body: {
        ...review(),
        report: savedReport,
        close: { ...close, keptMoney: [keptA] },
      },
    })
    .install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  await screen.findByRole('heading', { name: 'Day closed' });
  const kept = screen.getByLabelText('Money the shop kept');
  expect(kept.textContent).toContain('Money the shop kept on cancelled orders: $21.89.');
  expect(kept.textContent).toContain(
    'Order #12 (Nov 9): $21.89. No-show charged. Marked by Synthetic manager.',
  );
  // print.css hides only controls and .reports-range; the list is not inside either.
  expect(kept.closest('.reports-range, button')).toBeNull();
});
it('an order taken ahead and cancelled before its day has no number or day: named plainly (Q-79)', async () => {
  const { report: savedReport, ...close } = closed();
  const ahead = { ...keptA, displayNumber: null };
  delete (ahead as { businessDate?: string }).businessDate;
  closeHub()
    .on('GET', reviewUrl, {
      status: 200,
      body: { ...review(), report: savedReport, close: { ...close, keptMoney: [ahead] } },
    })
    .install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  await screen.findByRole('heading', { name: 'Day closed' });
  expect(screen.getByLabelText('Money the shop kept').textContent).toContain(
    'An order taken ahead: $21.89. No-show charged. Marked by Synthetic manager.',
  );
});
it('lists a held order taken ahead with no day, and it blocks', async () => {
  const base = heldReview();
  const first = base.readiness.cancelledWithPayments?.[0];
  if (!first) throw new Error('Missing held row');
  const { businessDate: _day, ...aheadRow } = { ...first, displayNumber: null };
  closeHub()
    .on('GET', reviewUrl, {
      status: 200,
      body: { ...base, readiness: { ...base.readiness, cancelledWithPayments: [aheadRow] } },
    })
    .install();
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  const list = await screen.findByLabelText('Cancelled orders that still hold money');
  const row = within(list).getByRole('listitem');
  expect(row.textContent).toContain('An order taken ahead: $21.89');
  expect(row.textContent).toContain('Blocks the close.');
});
