import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ServiceReport } from '@cassidys/contracts';
import { ServiceSection, type ServicePart } from '../src/components/reports/ServiceSection';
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

/** One half of the service report: the Kitchen tab's or the Delivery tab's. */
function show(part: ServicePart = 'kitchen') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <ServiceSection from="2026-11-09" to="2026-11-09" part={part} />
    </QueryClientProvider>,
  );
}

describe('service report section (wave 10)', () => {
  it('shows the kitchen times and the hours', async () => {
    hub.on('GET', '/v1/reports/service', { status: 200, body: report() }).install();
    show('kitchen');
    const totals = await screen.findByLabelText('Kitchen times', { selector: 'dl' });
    expect(within(totals).getByText('Kitchen time').parentElement?.textContent).toContain(
      'Kitchen time12 min9 in 10 within 19 min',
    );
    // The delivery figures are the Delivery tab's.
    expect(within(totals).queryByText('Door to door')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Drivers' })).toBeNull();
    expect(
      screen.getByText(/2 orders never marked ready are not in the kitchen time/),
    ).toBeTruthy();
    const hours = screen.getByRole('region', { name: 'Kitchen time by hour' });
    expect(
      hours.querySelector('[data-tip="6 PM · 14 orders · median 12 min · 9 in 10 within 19 min"]'),
    ).not.toBeNull();
    expect(within(hours).getByRole('table').textContent).toContain('6 PM1412 min19 min');
    expect(hub.callsTo('GET', '/v1/reports/service?from=2026-11-09&to=2026-11-09')).toHaveLength(1);
  });

  it('shows the delivery times and the drivers', async () => {
    hub.on('GET', '/v1/reports/service', { status: 200, body: report() }).install();
    show('delivery');
    const totals = await screen.findByLabelText('Delivery times', { selector: 'dl' });
    expect(within(totals).getByText('Door to door').parentElement?.textContent).toContain('55 min');
    expect(within(totals).getByText('Late deliveries').parentElement?.textContent).toContain(
      '266.7% took over 45 min',
    );
    expect(within(totals).getByText('On the road').parentElement?.textContent).toContain('20 min');
    expect(
      screen.getByText(/1 order for delivery never marked delivered are not in the delivery times/),
    ).toBeTruthy();
    // The kitchen's figures are the Kitchen tab's.
    expect(screen.queryByRole('region', { name: 'Kitchen time by hour' })).toBeNull();
    const drivers = screen.getByRole('region', { name: 'Drivers' });
    expect(within(drivers).getByRole('table').textContent).toContain('Ana320 min55 min');
  });

  it('leaves out the delivery figures when there were no deliveries', async () => {
    hub
      .on('GET', '/v1/reports/service', {
        status: 200,
        body: report({ delivery: null, drivers: [] }),
      })
      .install();
    const kitchen = show('kitchen');
    const totals = await screen.findByLabelText('Kitchen times', { selector: 'dl' });
    expect(within(totals).getByText('Kitchen time')).toBeTruthy();
    expect(within(totals).queryByText('Door to door')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Drivers' })).toBeNull();
    kitchen.unmount();
    const delivery = show('delivery');
    await vi.waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(delivery.container.innerHTML).toBe('');
  });

  it('says so, or draws nothing, when nothing in the range could be timed', async () => {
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
    const kitchen = show('kitchen');
    expect(await screen.findByText('No kitchen times to show on these dates.')).toBeTruthy();
    expect(screen.queryByRole('region')).toBeNull();
    kitchen.unmount();
    const { container } = show('delivery');
    await vi.waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(container.innerHTML).toBe('');
  });

  it('downloads the kitchen times and the drivers as CSV through the hub (w53)', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:service');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    hub
      .on('GET', '/v1/reports/service', { status: 200, body: report() })
      .on('GET', '/v1/reports/service/drivers.csv', { status: 200, body: 'Driver\r\n' })
      .install();
    const kitchen = show('kitchen');
    expect(
      within(await screen.findByRole('region', { name: 'Kitchen time by hour' })).getByRole(
        'button',
        { name: 'Download Kitchen times as CSV' },
      ),
    ).toBeTruthy();
    kitchen.unmount();
    show('delivery');
    const drivers = await screen.findByRole('region', { name: 'Drivers' });
    fireEvent.click(within(drivers).getByRole('button', { name: 'Download Drivers as CSV' }));
    await waitFor(() => {
      expect(saved).toEqual(['service-drivers-2026-11-09-to-2026-11-09.csv']);
    });
    expect(hub.calls.find((c) => c.url.startsWith('/v1/reports/service/drivers.csv'))?.url).toBe(
      '/v1/reports/service/drivers.csv?from=2026-11-09&to=2026-11-09',
    );
  });

  it('compares the times with the day before, as the hub compared them (w53)', async () => {
    hub
      .on('GET', '/v1/reports/service', {
        status: 200,
        body: report({
          comparison: {
            previous: { from: '2026-11-08', to: '2026-11-08' },
            hadPrevious: true,
            figures: {
              kitchenMedianSeconds: { now: 720, before: 900, change: -180, changeBps: -2000 },
              doorMedianSeconds: null,
              roadMedianSeconds: null,
              lateDeliveries: { now: 2, before: 1, change: 1, changeBps: 10_000 },
            },
          },
        }),
      })
      .install();
    const kitchen = show('kitchen');
    const line = await screen.findByRole('list', { name: 'Against the day before' });
    expect(
      within(line)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Kitchen time ▼ −20.0% down against the day before']);
    kitchen.unmount();
    show('delivery');
    const door = await screen.findByRole('list', { name: 'Against the day before' });
    expect(
      within(door)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Over 45 min door to door ▲ +100.0% up against the day before']);
    // Faster is good, more late deliveries is bad.
    expect(
      within(door)
        .getAllByTitle(/against the day before/)
        .map((d) => d.className),
    ).toEqual(['rc-delta rc-delta-bad']);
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
