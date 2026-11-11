import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CustomersReport } from '@cassidys/contracts';
import { CustomerInsightsSection } from '../src/components/reports/CustomerInsightsSection';
import { FakeHub, envelope } from './fake-hub';

afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const ANN = '00000000-0000-7000-8000-00000000000a';
const EVE = '00000000-0000-7000-8000-00000000000e';

function report(over: Partial<CustomersReport> = {}): CustomersReport {
  return {
    from: '2026-10-01',
    to: '2026-10-31',
    generatedAt: '2026-11-10T18:00:00.000Z',
    summary: {
      knownOrders: 11,
      knownNetCents: 13_000,
      otherOrders: 2,
      otherNetCents: 3700,
      customers: 4,
      newCustomers: 2,
      returningCustomers: 2,
      repeatRateBps: 5000,
      ordersPerCustomerHundredths: 275,
      knownAverageCents: 1182,
      otherAverageCents: 1850,
    },
    top: [{ customerId: ANN, name: 'Ann', orders: 2, netCents: 5000, lastOrderDate: '2026-10-20' }],
    frequency: { once: 1, twice: 1, threeToFour: 1, fivePlus: 1 },
    lapsed: {
      count: 1,
      customers: [{ customerId: EVE, name: 'Eve', ordersBefore: 2, lastOrderDate: '2026-09-30' }],
    },
    ...over,
  };
}

function show(response: { status: number; body?: unknown }) {
  new FakeHub().on('GET', '/v1/reports/customers', response).install();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <CustomerInsightsSection from="2026-10-01" to="2026-10-31" />
    </QueryClientProvider>,
  );
}

describe('customers report section (wave 10)', () => {
  it('shows the figures, the best customers, how often and who stopped', async () => {
    show({ status: 200, body: report() });
    const figures = await screen.findByLabelText('Customer figures');
    expect(within(figures).getByText('Customers who ordered').nextSibling?.textContent).toBe('4');
    expect(within(figures).getByText('50.0% came back')).toBeTruthy();
    // 2 of 13 orders had no customer.
    expect(within(figures).getByText('15.4% of orders')).toBeTruthy();
    const best = screen.getByRole('region', { name: 'Best customers' });
    expect(within(best).getByRole('row', { name: /Ann 2 \$50\.00 2026-10-20/ })).toBeTruthy();
    const often = screen.getByRole('list', { name: 'Customers by number of orders' });
    expect(
      within(often)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Once1', 'Twice1', '3 to 4 times1', '5 or more1']);
    const stopped = screen.getByRole('region', { name: 'Stopped ordering' });
    expect(within(stopped).getByRole('row', { name: /Eve 2 2026-09-30/ })).toBeTruthy();
  });

  it('asks for two weeks, or says nobody stopped', async () => {
    const short = show({ status: 200, body: report({ lapsed: null }) });
    expect(
      await screen.findByText('Choose at least two weeks to see who has stopped ordering.'),
    ).toBeTruthy();
    short.unmount();
    show({ status: 200, body: report({ lapsed: { count: 0, customers: [] } }) });
    expect(await screen.findByText('Nobody: every regular ordered in these dates.')).toBeTruthy();
  });

  it('renders nothing for a range with no orders, or for someone refused', async () => {
    const empty = report({
      summary: { ...report().summary, knownOrders: 0, otherOrders: 0 },
      top: [],
    });
    const a = show({ status: 200, body: empty });
    await vi.waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(a.container.innerHTML).toBe('');
    a.unmount();
    const b = show(envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this'));
    await vi.waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(b.container.innerHTML).toBe('');
  });

  it('shows any other failure as an alert', async () => {
    show(envelope(503, 'REPORTS_UNAVAILABLE', 'Customer reports are temporarily unavailable'));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load customers');
  });
});
