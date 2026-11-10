import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { DailyClosePreview } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';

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

it('is hidden from staff without reports permission', async () => {
  hub(false).install();
  renderApp();
  await screen.findByRole('tab', { name: 'Editor' });
  expect(screen.queryByRole('tab', { name: 'Daily close' })).toBeNull();
});
it('shows hub-chosen business date, separate tenders, test receipts and recorded cash movements as a preview', async () => {
  const server = hub().on('GET', '/v1/reports/daily-close', { status: 200, body: preview() });
  server.install();
  renderApp();
  fireEvent.click(await screen.findByRole('tab', { name: 'Daily close' }));
  const page = await screen.findByRole('region', { name: 'Daily close preview' });
  const paymentTotals = await within(page).findByLabelText('Payment totals');
  expect(within(paymentTotals).getByText('$150.00')).toBeTruthy();
  expect(server.calls.find((c) => c.url.startsWith('/v1/reports/daily-close'))?.url).toBe(
    '/v1/reports/daily-close',
  );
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
it('offers correction lookup only with both manager payment permissions', async () => {
  const server = hub()
    .on('GET', '/v1/reports/daily-close', { status: 200, body: preview() })
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: {
        ...PRINCIPAL,
        permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'PAYMENT_RECORD', 'REFUND'],
      },
    });
  server.install();
  renderApp();
  fireEvent.click(await screen.findByRole('tab', { name: 'Daily close' }));
  await screen.findByRole('button', { name: 'Review recorded payments' });
});
it('requests the chosen date and reports hub failure rather than displaying zero takings', async () => {
  const server = hub().on('GET', '/v1/reports/daily-close', (call) =>
    call.url.includes('date=2026-11-08')
      ? envelope(503, 'UNAVAILABLE', 'Hub unavailable')
      : { status: 200, body: preview() },
  );
  server.install();
  renderApp();
  fireEvent.click(await screen.findByRole('tab', { name: 'Daily close' }));
  await screen.findByRole('table', { name: 'Payments recorded' });
  fireEvent.change(screen.getByLabelText('Business date'), { target: { value: '2026-11-08' } });
  expect((await screen.findByRole('alert')).textContent).toContain('Hub unavailable');
  expect(screen.queryByRole('table', { name: 'Payments recorded' })).toBeNull();
  server.on('GET', '/v1/reports/daily-close', { status: 200, body: preview('2026-11-08') });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('table', { name: 'Payments recorded' });
  expect(screen.queryByRole('alert')).toBeNull();
});
