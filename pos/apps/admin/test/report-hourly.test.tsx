import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HourlyReportSchema, type HourlyReport } from '@cassidys/contracts';
import { FakeHub, envelope } from './fake-hub';
import { MANAGER, withEveryReport } from './report-fixtures';
import { renderReports, setAddress } from './report-render';

/**
 * RPT-S3 (owner, 2026-12-01): hour by hour on the Sales tab, as SelbySoft's "Time Period"
 * report. A Friday, worked by hand:
 * - 11:10 AM, pickup: a Specialty pizza, $15.00;
 * - 11:45 AM, delivery: a Specialty pizza $15.00 and a side $12.00 ($27.00);
 * - 11:05 PM, dine-in: two Specialty pizzas, $33.33;
 * - 12:40 AM and 12:50 AM (still Friday's business day), pickup: a Specialty pizza $20.00 and
 *   a side $10.01 ($30.01 for the two, average $15.01 rounded half up from $15.005);
 * - one more order never recorded as sent: $12.50.
 * Net sales $117.84 over 6 orders. The hub sends the hours in the shop's day: 11 AM, 11 PM,
 * then 12 AM (after 11 PM, never first).
 */
const DAY = '2026-11-27';
const half = (count: number, netCents: number) => ({ count, netCents });
const none = half(0, 0);

function friday(overrides: Partial<HourlyReport> = {}): HourlyReport {
  return HourlyReportSchema.parse({
    from: DAY,
    to: DAY,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-28T12:00:00.000Z',
    totals: { orders: 6, netCents: 11784 },
    hours: [
      {
        hour: 11,
        orders: 2,
        netCents: 4200,
        shareBps: 3564,
        first: half(1, 1500),
        second: half(1, 2700),
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            fulfillmentType: 'PICKUP',
            units: 1,
            netCents: 1500,
            unitShareBps: 2000,
            first: half(1, 1500),
            second: none,
          },
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            fulfillmentType: 'DELIVERY',
            units: 1,
            netCents: 1500,
            unitShareBps: 2000,
            first: none,
            second: half(1, 1500),
          },
          {
            categoryId: 'sides',
            name: 'Sides',
            fulfillmentType: 'DELIVERY',
            units: 1,
            netCents: 1200,
            unitShareBps: 5000,
            first: none,
            second: half(1, 1200),
          },
        ],
        tickets: [
          {
            fulfillmentType: 'PICKUP',
            orders: 1,
            netCents: 1500,
            averageCents: 1500,
            first: half(1, 1500),
            second: none,
          },
          {
            fulfillmentType: 'DELIVERY',
            orders: 1,
            netCents: 2700,
            averageCents: 2700,
            first: none,
            second: half(1, 2700),
          },
        ],
      },
      {
        hour: 23,
        orders: 1,
        netCents: 3333,
        shareBps: 2828,
        first: half(1, 3333),
        second: none,
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            fulfillmentType: 'DINE_IN',
            units: 2,
            netCents: 3333,
            unitShareBps: 4000,
            first: half(2, 3333),
            second: none,
          },
        ],
        tickets: [
          {
            fulfillmentType: 'DINE_IN',
            orders: 1,
            netCents: 3333,
            averageCents: 3333,
            first: half(1, 3333),
            second: none,
          },
        ],
      },
      {
        hour: 0,
        orders: 2,
        netCents: 3001,
        shareBps: 2547,
        first: none,
        second: half(2, 3001),
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            fulfillmentType: 'PICKUP',
            units: 1,
            netCents: 2000,
            unitShareBps: 2000,
            first: none,
            second: half(1, 2000),
          },
          {
            categoryId: 'sides',
            name: 'Sides',
            fulfillmentType: 'PICKUP',
            units: 1,
            netCents: 1001,
            unitShareBps: 5000,
            first: none,
            second: half(1, 1001),
          },
        ],
        tickets: [
          {
            fulfillmentType: 'PICKUP',
            orders: 2,
            netCents: 3001,
            averageCents: 1501,
            first: none,
            second: half(2, 3001),
          },
        ],
      },
    ],
    untimed: { orders: 1, netCents: 1250 },
    ...overrides,
  });
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress(`tab=sales&from=${DAY}&to=${DAY}`);
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const rows = (table: HTMLElement) =>
  [...table.querySelectorAll('tr')].map((r) =>
    [...r.querySelectorAll('th, td')].map((c) => c.textContent.trim()),
  );

function withHourly(answer: { status: number; body?: unknown } = { status: 200, body: friday() }) {
  return withEveryReport(hub, MANAGER).on('GET', '/v1/reports/hourly', answer);
}

describe('hour by hour (RPT-S3)', () => {
  it('shows one block per hour in the order the hub sends them, with its halves', async () => {
    withHourly().install();
    renderReports();
    const panel = await screen.findByRole('region', { name: 'Hour by hour' });
    expect(
      hub.calls.filter((c) => c.url.startsWith('/v1/reports/hourly')).map((c) => c.url),
    ).toEqual([`/v1/reports/hourly?from=${DAY}&to=${DAY}`]);
    // The shop's day: midnight comes after 11 PM.
    expect(
      within(panel)
        .getAllByRole('heading', { level: 4 })
        .map((h) => h.textContent),
    ).toEqual(['11 AM', '11 PM', '12 AM']);

    const eleven = within(panel).getByRole('region', { name: '11 AM' });
    const figures = within(eleven).getByLabelText('11 AM in all');
    expect(
      [...figures.querySelectorAll('div')].map((d) =>
        [...d.children].map((c) => c.textContent).join(': '),
      ),
    ).toEqual([
      'Orders: 2',
      'Net sales: $42.00',
      'Share of net sales: 35.6%',
      '11:00–11:29: 1 order, $15.00',
      '11:30–11:59: 1 order, $27.00',
    ]);
    // Each half hour is one cell, count · net (narrow enough for 1024 wide: screen check).
    expect(rows(within(eleven).getByRole('table', { name: 'Menu groups at 11 AM' }))).toEqual([
      [
        'Menu group',
        'Order type',
        'Units',
        'Net sales',
        'Share of group units',
        '11:00–11:29',
        '11:30–11:59',
      ],
      ['Specialty Pizzas', 'Pickup', '1', '$15.00', '20.0%', '1 · $15.00', '—'],
      ['Specialty Pizzas', 'Delivery', '1', '$15.00', '20.0%', '—', '1 · $15.00'],
      ['Sides', 'Delivery', '1', '$12.00', '50.0%', '—', '1 · $12.00'],
    ]);
    expect(rows(within(eleven).getByRole('table', { name: 'Tickets at 11 AM' }))).toEqual([
      ['Order type', 'Orders', 'Net sales', 'Average ticket', '11:00–11:29', '11:30–11:59'],
      ['Pickup', '1', '$15.00', '$15.00', '1 · $15.00', '—'],
      ['Delivery', '1', '$27.00', '$27.00', '—', '1 · $27.00'],
    ]);

    // Past midnight: the 12 AM hour and its halves, two orders in the second half.
    const midnight = within(panel).getByRole('region', { name: '12 AM' });
    expect(within(midnight).getByLabelText('12 AM in all').textContent).toContain(
      '12:00–12:290 orders, $0.00',
    );
    expect(rows(within(midnight).getByRole('table', { name: 'Tickets at 12 AM' }))).toEqual([
      ['Order type', 'Orders', 'Net sales', 'Average ticket', '12:00–12:29', '12:30–12:59'],
      ['Pickup', '2', '$30.01', '$15.01', '—', '2 · $30.01'],
    ]);
    const late = within(panel).getByRole('region', { name: '11 PM' });
    expect(rows(within(late).getByRole('table', { name: 'Menu groups at 11 PM' }))[1]).toEqual([
      'Specialty Pizzas',
      'Dine-in',
      '2',
      '$33.33',
      '40.0%',
      '2 · $33.33',
      '—',
    ]);
  });

  it('says how many orders were never recorded as sent (they are in the totals, in no hour)', async () => {
    withHourly().install();
    renderReports();
    const panel = await screen.findByRole('region', { name: 'Hour by hour' });
    expect(within(panel).getByRole('note').textContent).toBe(
      'Not recorded as sent: 1 order, $12.50',
    );
  });

  it('leaves the line out when every order was recorded as sent', async () => {
    withHourly({
      status: 200,
      body: friday({ totals: { orders: 5, netCents: 10534 }, untimed: { orders: 0, netCents: 0 } }),
    }).install();
    renderReports();
    const panel = await screen.findByRole('region', { name: 'Hour by hour' });
    expect(within(panel).queryByText(/Not recorded as sent/)).toBeNull();
  });

  it('downloads its two tables as CSV through the hub', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:hourly');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    withHourly()
      .on('GET', '/v1/reports/hourly/groups.csv', { status: 200, body: 'Hour\r\n' })
      .on('GET', '/v1/reports/hourly/tickets.csv', envelope(503, 'X', 'The hub is busy'))
      .install();
    renderReports();
    const panel = await screen.findByRole('region', { name: 'Hour by hour' });
    const groups = within(panel).getByRole('button', {
      name: 'Download Hour by hour, menu groups as CSV',
    });
    expect(groups.textContent).toBe('Menu groups CSV');
    fireEvent.click(groups);
    await waitFor(() => {
      expect(saved).toEqual([`hourly-groups-${DAY}-to-${DAY}.csv`]);
    });
    const call = hub.calls.find((c) => c.url.startsWith('/v1/reports/hourly/groups.csv'));
    expect(call?.url).toBe(`/v1/reports/hourly/groups.csv?from=${DAY}&to=${DAY}`);
    expect(call?.headers['accept']).toBe('text/csv');
    fireEvent.click(
      within(panel).getByRole('button', { name: 'Download Hour by hour, tickets as CSV' }),
    );
    expect((await within(panel).findByRole('alert')).textContent).toMatch(
      /Could not download: .*busy/,
    );
    expect(
      hub.calls.some((c) => c.url === `/v1/reports/hourly/tickets.csv?from=${DAY}&to=${DAY}`),
    ).toBe(true);
    expect(saved).toHaveLength(1);
  });

  it('comes after the sales by hour and the channels', async () => {
    withHourly().install();
    renderReports();
    const panel = await screen.findByRole('region', { name: 'Hour by hour' });
    const channels = await screen.findByRole('region', { name: 'Channels' });
    expect(channels.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('shows nothing for dates without sales, or for someone the hub refuses', async () => {
    withHourly({
      status: 200,
      body: friday({
        totals: { orders: 0, netCents: 0 },
        hours: [],
        untimed: { orders: 0, netCents: 0 },
      }),
    }).install();
    const first = renderReports();
    await waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/hourly?'))).toBe(true);
      expect(screen.queryByText(/Loading the hour-by-hour report/)).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Hour by hour' })).toBeNull();
    first.unmount();

    hub = new FakeHub();
    withHourly(envelope(403, 'FORBIDDEN', 'Not allowed')).install();
    renderReports();
    await waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/hourly?'))).toBe(true);
      expect(screen.queryByText(/Loading the hour-by-hour report/)).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Hour by hour' })).toBeNull();
    expect(screen.queryByText(/Could not load the hour-by-hour report/)).toBeNull();
  });

  it('says when it could not load, and tries again', async () => {
    let broken = true;
    withHourly()
      .on('GET', '/v1/reports/hourly', () =>
        broken ? envelope(500, 'BROKEN', 'The hub broke') : { status: 200, body: friday() },
      )
      .install();
    renderReports();
    const alert = await screen.findByText(/Could not load the hour-by-hour report/);
    broken = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Hour by hour' })).toBeTruthy();
  });
});
