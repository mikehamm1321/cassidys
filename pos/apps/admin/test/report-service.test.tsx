import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ServiceReport } from '@cassidys/contracts';
import { ServiceSection } from '../src/components/reports/ServiceSection';
import { FakeHub, envelope } from './fake-hub';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const ANA = '019a0000-0000-7000-8000-0000000000a1';

function report(overrides: Partial<ServiceReport> = {}): ServiceReport {
  return {
    from: '2026-11-09',
    to: '2026-11-09',
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T18:00:00.000Z',
    kitchen: {
      orders: 14,
      medianSeconds: 720,
      p90Seconds: 1140,
      notMeasured: 2,
      byType: [
        { type: 'PICKUP', orders: 14, medianSeconds: 720, p90Seconds: 1140, notMeasured: 2 },
      ],
      byHour: [{ hour: 18, orders: 14, medianSeconds: 720, p90Seconds: 1140 }],
    },
    delivery: {
      deliveries: 3,
      notMeasured: 1,
      waitMedianSeconds: 300,
      waitP90Seconds: 444,
      roadMedianSeconds: 1200,
      roadP90Seconds: 1920,
      doorMedianSeconds: 3300,
      doorP90Seconds: 3540,
      lateThresholdSeconds: 2700,
      late: 2,
      lateBps: 6667,
    },
    drivers: [
      {
        employeeId: ANA,
        name: 'Ana',
        deliveries: 3,
        roadMedianSeconds: 1200,
        doorMedianSeconds: 3300,
      },
    ],
    pickup: { orders: 10, medianSeconds: 900, p90Seconds: 1140, notMeasured: 4 },
    ...overrides,
  };
}

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <ServiceSection from="2026-11-09" to="2026-11-09" />
    </QueryClientProvider>,
  );
}

describe('service report section (wave 10)', () => {
  it('shows kitchen and delivery times, the hours and the drivers', async () => {
    hub.on('GET', '/v1/reports/service', { status: 200, body: report() }).install();
    show();
    const totals = await screen.findByLabelText('Kitchen and delivery times', {
      selector: 'dl',
    });
    expect(within(totals).getByText('Kitchen time').parentElement?.textContent).toContain(
      'Kitchen time12 min9 in 10 within 19 min',
    );
    expect(within(totals).getByText('Door to door').parentElement?.textContent).toContain('55 min');
    expect(within(totals).getByText('Late deliveries').parentElement?.textContent).toContain(
      '266.7% took over 45 min',
    );
    expect(within(totals).getByText('On the road').parentElement?.textContent).toContain('20 min');
    expect(
      screen.getByText(/2 orders never marked ready are not in the kitchen time/),
    ).toBeTruthy();
    const hours = screen.getByRole('region', { name: 'Kitchen time by hour' });
    expect(
      hours.querySelector('[data-tip="6 PM · 14 orders · median 12 min · 9 in 10 within 19 min"]'),
    ).not.toBeNull();
    expect(within(hours).getByRole('table').textContent).toContain('6 PM1412 min19 min');
    const drivers = screen.getByRole('region', { name: 'Drivers' });
    expect(within(drivers).getByRole('table').textContent).toContain('Ana320 min55 min');
    expect(hub.callsTo('GET', '/v1/reports/service?from=2026-11-09&to=2026-11-09')).toHaveLength(1);
  });

  it('leaves out the delivery figures when there were no deliveries', async () => {
    hub
      .on('GET', '/v1/reports/service', {
        status: 200,
        body: report({ delivery: null, drivers: [] }),
      })
      .install();
    show();
    const totals = await screen.findByLabelText('Kitchen and delivery times', {
      selector: 'dl',
    });
    expect(within(totals).getByText('Kitchen time')).toBeTruthy();
    expect(within(totals).queryByText('Door to door')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Drivers' })).toBeNull();
  });

  it('draws nothing when nothing in the range could be timed', async () => {
    hub
      .on('GET', '/v1/reports/service', {
        status: 200,
        body: report({
          kitchen: {
            orders: 0,
            medianSeconds: null,
            p90Seconds: null,
            notMeasured: 3,
            byType: [],
            byHour: [],
          },
          delivery: null,
          drivers: [],
          pickup: null,
        }),
      })
      .install();
    const { container } = show();
    await vi.waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(container.innerHTML).toBe('');
  });

  it('shows an error the owner can read', async () => {
    hub
      .on(
        'GET',
        '/v1/reports/service',
        envelope(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database'),
      )
      .install();
    show();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load kitchen and delivery times',
    );
  });
});
