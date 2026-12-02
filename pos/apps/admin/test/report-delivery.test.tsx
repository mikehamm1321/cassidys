import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DeliveryReport } from '@cassidys/contracts';
import { DeliverySection } from '../src/components/reports/DeliverySection';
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
const BEN = '019a0000-0000-7000-8000-0000000000b2';
const D5 = '019a0000-0000-7000-8000-0000000000d5';

/** The hub's own store test, Monday 2026-11-09 (see packages/database/test/report-delivery.test.ts). */
function report(overrides: Partial<DeliveryReport> = {}): DeliveryReport {
  const g = (
    deliveries: number,
    netCents: number,
    measured: number,
    onTimeBps: number | null,
    doorAverageSeconds: number | null,
  ) => ({ deliveries, netCents, measured, onTimeBps, doorAverageSeconds });
  return {
    from: '2026-11-09',
    to: '2026-11-09',
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T18:00:00.000Z',
    totals: {
      deliveries: 7,
      netCents: 18300,
      shareBps: 7854,
      allNetCents: 23300,
      feeCents: 2300,
      averageCents: 2614,
    },
    promise: {
      measured: 5,
      notMeasured: 2,
      onTime: 2,
      late: 3,
      onTimeBps: 4000,
      averageLateSeconds: 1010,
    },
    late: [
      {
        orderId: D5,
        displayNumber: 15,
        businessDate: '2026-11-09',
        promisedAt: '2026-11-10T05:00:00.000Z',
        deliveredAt: '2026-11-10T05:30:00.000Z',
        minutesLate: 30,
      },
    ],
    drivers: [
      {
        employeeId: ANA,
        name: 'Ana',
        deliveries: 3,
        runs: 2,
        stopsPerRunHundredths: 150,
        roadAverageSeconds: 1560,
        doorAverageSeconds: 2660,
        measured: 3,
        onTimeBps: 6667,
      },
      {
        employeeId: BEN,
        name: 'Ben',
        deliveries: 3,
        runs: 2,
        stopsPerRunHundredths: 150,
        roadAverageSeconds: 1250,
        doorAverageSeconds: 3450,
        measured: 2,
        onTimeBps: 0,
      },
    ],
    zones: [
      { zoneId: 'zone_a', name: 'Zone A', feeCents: 1200, ...g(4, 8800, 2, 5000, 2660) },
      { zoneId: null, name: 'No zone recorded', feeCents: 300, ...g(1, 2000, 1, 10_000, 2400) },
    ],
    distances: {
      shopKnown: true,
      noPosition: 1,
      rows: [
        { band: 'UNDER_1', ...g(2, 4500, 1, 10_000, 2400) },
        { band: 'FROM_1_TO_2', ...g(2, 4300, 1, 0, 3180) },
        { band: 'FROM_2_TO_3', ...g(1, 4000, 1, 0, 3450) },
        { band: 'OVER_3', ...g(1, 3500, 1, 0, 4500) },
      ],
    },
    hours: [{ hour: 18, ...g(3, 9500, 3, 3333, 3010) }],
    ...overrides,
  };
}

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <DeliverySection from="2026-11-09" to="2026-11-09" />
    </QueryClientProvider>,
  );
}

const texts = (rows: HTMLElement[]) =>
  rows.map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent.trim()));

describe('delivery report section (w53)', () => {
  it('shows delivery sales, fees, on time and the late list by order number only', async () => {
    hub.on('GET', '/v1/reports/delivery', { status: 200, body: report() }).install();
    show();
    const totals = await screen.findByLabelText('Deliveries', { selector: 'dl' });
    const stat = (label: string) =>
      within(totals).getByText(label).parentElement?.textContent ?? '';
    expect(stat('Delivery sales')).toBe('Delivery sales$183.0078.5% of all sales');
    expect(stat('Delivery fees')).toBe('Delivery fees$23.00');
    expect(stat('Average delivery ticket')).toBe('Average delivery ticket$26.14');
    expect(stat('On time')).toBe('On time40.0%2 of 5 with a promised time');
    expect(stat('Average lateness')).toBe('Average lateness17 min3 delivered late');
    expect(
      screen.getByText(/2 deliveries not delivered yet or without a promised time/),
    ).toBeTruthy();
    const late = screen.getByRole('region', { name: 'Delivered after the promised time' });
    expect(texts(within(late).getAllByRole('row'))).toEqual([
      ['Order', 'Promised', 'Delivered', 'Minutes late'],
      ['#15', '9:00 PM', '9:30 PM', '30'],
    ]);
  });

  it('breaks deliveries down by driver, zone, distance and hour', async () => {
    hub.on('GET', '/v1/reports/delivery', { status: 200, body: report() }).install();
    show();
    const drivers = await screen.findByRole('region', { name: 'Deliveries by driver' });
    expect(texts(within(drivers).getAllByRole('row'))).toEqual([
      [
        'Driver',
        'Deliveries',
        'Trips',
        'Stops a trip',
        'On the road (average)',
        'Door to door (average)',
        'On time',
      ],
      ['Ana', '3', '2', '1.50', '26 min', '44 min', '66.7%'],
      ['Ben', '3', '2', '1.50', '21 min', '58 min', '0.0%'],
      // Counts added up; times and the rate cannot be.
      ['Total', '6', '4', '—', '—', '—', '—'],
      // The plain average of the drivers above: (26.0 and 20.8 min on the road, 44.3 and 57.5
      // door to door, 66.7% and 0% on time).
      ['Average per driver', '3', '2', '1.50', '23 min', '51 min', '33.3%'],
    ]);
    const zones = screen.getByRole('region', { name: 'Deliveries by zone' });
    expect(texts(within(zones).getAllByRole('row'))[2]).toEqual([
      'No zone recorded',
      '$3.00',
      '1',
      '$20.00',
      '100.0%',
      '40 min',
    ]);
    // The zone total is the hub's own delivery totals.
    expect(texts(within(zones).getAllByRole('row')).at(-1)).toEqual([
      'Total',
      '$23.00',
      '7',
      '$183.00',
      '40.0%',
      '—',
    ]);
    // Zones and distance are drawn as bars as well as tables.
    const zoneBars = within(zones).getByRole('list', { name: 'Deliveries by zone' });
    expect(
      within(zoneBars)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Zone A4 $88.00', 'No zone recorded1 $20.00']);
    const distance = screen.getByRole('region', { name: 'Deliveries by distance' });
    expect(distance.textContent).toContain('1 without a stored position is not counted here.');
    expect(
      within(within(distance).getByRole('list', { name: 'Deliveries by distance' })).getAllByRole(
        'listitem',
      ),
    ).toHaveLength(4);
    expect(texts(within(distance).getAllByRole('row')).map((r) => r[0])).toEqual([
      'Distance',
      'Under 1 mile',
      '1 to under 2 miles',
      '2 to under 3 miles',
      '3 miles or more',
    ]);
    const hours = screen.getByRole('region', { name: 'Deliveries by hour' });
    expect(texts(within(hours).getAllByRole('row'))[1]).toEqual([
      '6 PM',
      '3',
      '$95.00',
      '33.3%',
      '50 min',
    ]);
    // No tips per driver, as REPORTS.md decided.
    expect(drivers.textContent).not.toMatch(/\$\d.*tip/i);
  });

  it('sorts the drivers by a number column, biggest first, then the other way', async () => {
    hub.on('GET', '/v1/reports/delivery', { status: 200, body: report() }).install();
    show();
    const drivers = await screen.findByRole('region', { name: 'Deliveries by driver' });
    const order = () =>
      texts(within(drivers).getAllByRole('row'))
        .slice(1, 3)
        .map((r) => r[0]);
    expect(order()).toEqual(['Ana', 'Ben']);
    const head = within(drivers).getByRole('columnheader', { name: 'On the road (average)' });
    expect(head.getAttribute('aria-sort')).toBe('none');
    fireEvent.click(within(head).getByRole('button', { name: 'On the road (average)' }));
    expect(order()).toEqual(['Ana', 'Ben']);
    expect(head.getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(within(head).getByRole('button', { name: 'On the road (average)' }));
    expect(order()).toEqual(['Ben', 'Ana']);
    expect(head.getAttribute('aria-sort')).toBe('ascending');
    // The total and the average stay under the drivers.
    expect(texts(within(drivers).getAllByRole('row')).at(-2)?.[0]).toBe('Total');
  });

  it('gives an empty table one plain line, never a header alone (w54)', async () => {
    hub
      .on('GET', '/v1/reports/delivery', {
        status: 200,
        body: report({ drivers: [], zones: [], hours: [] }),
      })
      .install();
    show();
    const drivers = await screen.findByRole('region', { name: 'Deliveries by driver' });
    const rows = texts(within(drivers).getAllByRole('row'));
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(["No deliveries went out on a driver's trip."]);
    expect(within(drivers).getByRole('cell').className).toBe('table-empty');
    expect(within(drivers).getByRole('cell').getAttribute('colspan')).toBe('7');
    const zones = screen.getByRole('region', { name: 'Deliveries by zone' });
    expect(texts(within(zones).getAllByRole('row'))[1]).toEqual(['No zones to show.']);
    const hours = screen.getByRole('region', { name: 'Deliveries by hour' });
    expect(texts(within(hours).getAllByRole('row'))[1]).toEqual(['No deliveries by hour.']);
  });

  it('says when the shop has no position, and when there were no deliveries', async () => {
    hub
      .on('GET', '/v1/reports/delivery', {
        status: 200,
        body: report({
          distances: {
            shopKnown: false,
            noPosition: 7,
            rows: report().distances.rows.map((r) => ({
              ...r,
              deliveries: 0,
              netCents: 0,
              measured: 0,
              onTimeBps: null,
              doorAverageSeconds: null,
            })),
          },
        }),
      })
      .install();
    const first = show();
    const distance = await screen.findByRole('region', { name: 'Deliveries by distance' });
    expect(distance.textContent).toContain("The shop's own position is not set");
    first.unmount();

    hub = new FakeHub();
    const none = report();
    hub
      .on('GET', '/v1/reports/delivery', {
        status: 200,
        body: {
          ...none,
          totals: { ...none.totals, deliveries: 0, netCents: 0, shareBps: 0, feeCents: 0 },
          late: [],
          drivers: [],
          zones: [],
          hours: [],
        },
      })
      .install();
    show();
    expect(await screen.findByText('No deliveries on these dates.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Deliveries by driver' })).toBeNull();
  });

  it('downloads a table as CSV through the hub', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:delivery');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    hub
      .on('GET', '/v1/reports/delivery', { status: 200, body: report() })
      .on('GET', '/v1/reports/delivery/drivers.csv', { status: 200, body: 'Driver\r\n' })
      .install();
    show();
    const button = await screen.findByRole('button', {
      name: 'Download Deliveries by driver as CSV',
    });
    expect(
      screen
        .getAllByRole('button', { name: /^Download .* as CSV$/ })
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual([
      'Download Delivered after the promised time as CSV',
      'Download Deliveries by driver as CSV',
      'Download Deliveries by zone as CSV',
      'Download Deliveries by distance as CSV',
      'Download Deliveries by hour as CSV',
    ]);
    fireEvent.click(button);
    await waitFor(() => {
      expect(saved).toEqual(['delivery-drivers-2026-11-09-to-2026-11-09.csv']);
    });
    const call = hub.calls.find((c) => c.url.startsWith('/v1/reports/delivery/drivers.csv'));
    expect(call?.url).toBe('/v1/reports/delivery/drivers.csv?from=2026-11-09&to=2026-11-09');
  });

  it('is left out for someone refused, and says when it failed', async () => {
    hub.on('GET', '/v1/reports/delivery', envelope(403, 'PERMISSION_DENIED', 'No')).install();
    const refused = show();
    await waitFor(() => {
      expect(screen.queryByText('Loading deliveries…')).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Deliveries' })).toBeNull();
    refused.unmount();

    hub = new FakeHub();
    hub.on('GET', '/v1/reports/delivery', envelope(503, 'BROKEN', 'The hub broke')).install();
    show();
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not load deliveries/);
  });
});
