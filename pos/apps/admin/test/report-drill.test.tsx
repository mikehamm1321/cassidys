import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type {
  ReportCompare,
  ReportDrill,
  ReportDrillRow,
  SummaryChange,
  SummaryReport,
  TrendReport,
} from '@cassidys/contracts';
import { FakeHub } from './fake-hub';
import { MANAGER, operations, summary, trend, withEveryReport } from './report-fixtures';
import { exceptions } from './report-labor-fixtures';
import { renderReports, setAddress } from './report-render';

/**
 * RPT-R56: drill-down from a figure to its orders (G7), the "Compare with" choice kept in the
 * address (G8), and refunds on screen (Q-128).
 */
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress('');
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const change = (now: number, before: number): SummaryChange => ({
  now,
  before,
  change: now - before,
  changeBps: before === 0 ? null : Math.round(((now - before) * 10_000) / before),
});

const row = (n: number, more: Partial<ReportDrillRow> = {}): ReportDrillRow => ({
  orderId: `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  displayNumber: n,
  businessDate: '2026-11-29',
  sentAt: '2026-11-30T02:00:00.000Z',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
  takenBy: { kind: 'EMPLOYEE', name: 'Ana' },
  netCents: 5916,
  refundCents: 0,
  status: 'COMPLETED',
  paymentStatus: 'PAID',
  ...more,
});

/** The hub's drill-down: two counter orders (118.31 net, 5.00 refunded on one). */
function drill(url: string): ReportDrill {
  const q = new URL(url, 'http://hub').searchParams;
  const filters = Object.fromEntries([...q.entries()].filter(([k]) => k !== 'from' && k !== 'to'));
  return {
    from: q.get('from') ?? '',
    to: q.get('to') ?? '',
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-29T20:00:00.000Z',
    filters,
    total: 2,
    totals: { netCents: 11831, refundCents: 500, netAfterRefundsCents: 11331 },
    truncated: false,
    rows: [row(2, { netCents: 5915, refundCents: 500 }), row(1)],
  };
}

function withDrill() {
  return withEveryReport(hub, MANAGER).on('GET', '/v1/reports/orders', (call) => ({
    status: 200,
    body: drill(call.url),
  }));
}

const drillCalls = () =>
  hub.calls.filter((c) => c.url.startsWith('/v1/reports/orders')).map((c) => c.url);

async function openTab(name: string) {
  fireEvent.click(await screen.findByRole('tab', { name }));
}

describe('drill-down from a figure to its orders (RPT-R56)', () => {
  it('opens the orders behind a channel row, traps focus, and Escape gives it back (StrictMode)', async () => {
    withDrill().install();
    renderReports({ strict: true });
    await openTab('Sales');
    const channels = await screen.findByRole('region', { name: 'Sales by channel' });
    const opener = within(channels).getAllByTitle('Show the orders: Counter orders')[0];
    if (opener === undefined) throw new Error('No drill button');
    expect(opener.textContent).toBe('2');
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole('dialog', { name: 'Counter orders' });
    expect(drillCalls()).toEqual([
      '/v1/reports/orders?from=2026-11-29&to=2026-11-29&channel=COUNTER',
    ]);
    const close = within(dialog).getByRole('button', { name: 'Close' });
    await waitFor(() => {
      expect(document.activeElement).toBe(close);
    });
    // The totals the hub counted, and one row per order: never a customer.
    expect((await within(dialog).findByRole('status')).textContent).toBe(
      '2 orders · $118.31 net · $5.00 refunded on these dates · $113.31 after refunds',
    );
    const table = within(dialog).getByRole('table', { name: 'Orders' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]?.textContent).toBe('#26:00 PMCounter · PickupAna$59.15$5.00Completed · Paid');
    // Everything behind it is inert while it is open.
    expect(
      screen.getByRole('region', { name: 'Sales reports', hidden: true }).closest('[inert]'),
    ).not.toBeNull();

    // Tab goes round inside: the only control is Close, so Tab and Shift+Tab stay on it.
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(close, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.activeElement).toBe(opener);
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('opens a trend day, offers "Show this day", and moving Tab round its two buttons', async () => {
    setAddress('tab=sales&from=2026-11-23&to=2026-11-29');
    withDrill().install();
    renderReports({ strict: true });
    const byDay = await screen.findByRole('region', { name: 'Sales by day' });
    const opener = within(byDay).getByTitle('Show the orders: Orders on Fri Nov 27');
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Orders on Fri Nov 27' });
    expect(drillCalls()).toEqual([
      '/v1/reports/orders?from=2026-11-23&to=2026-11-29&date=2026-11-27',
    ]);
    // One day of the week: the dialog names that day, not the whole range.
    const range = dialog.querySelector('.drill-range')?.textContent ?? '';
    expect(range).toMatch(/27/);
    expect(range).not.toMatch(/ to /);
    const close = within(dialog).getByRole('button', { name: 'Close' });
    const show = within(dialog).getByRole('button', { name: 'Show this day' });
    await waitFor(() => {
      expect(document.activeElement).toBe(close);
    });
    show.focus();
    fireEvent.keyDown(show, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(show);

    fireEvent.click(show);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const q = new URLSearchParams(window.location.search);
    expect([q.get('from'), q.get('to'), q.get('tab')]).toEqual([
      '2026-11-27',
      '2026-11-27',
      'sales',
    ]);
  });

  it('opens hourly cells, delivery drivers, zones, late deliveries, kitchen hours and people', async () => {
    withDrill().install();
    renderReports();
    /** Opens the first figure with this title inside `within`, then closes the dialog. */
    const openAndClose = async (where: HTMLElement, title: string | RegExp) => {
      const button = within(where).getAllByTitle(title)[0];
      if (button === undefined) throw new Error(`No drill button ${String(title)}`);
      fireEvent.click(button);
      fireEvent.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' }),
      );
    };
    await openTab('Sales');
    await openAndClose(
      await screen.findByRole('region', { name: 'Sales by hour' }),
      'Show the orders: Orders sent at 6 PM',
    );
    await openTab('Delivery');
    await openAndClose(
      await screen.findByRole('region', { name: 'Deliveries by driver' }),
      /^Show the orders: Deliveries by /,
    );
    await openAndClose(
      screen.getByRole('region', { name: 'Deliveries by zone' }),
      'Show the orders: Deliveries in Zone A',
    );
    await openAndClose(
      await screen.findByRole('region', { name: 'Delivery times' }),
      'Show the orders: Deliveries over 45 min door to door',
    );
    await openTab('Kitchen');
    await openAndClose(
      await screen.findByRole('region', { name: 'Kitchen time by hour' }),
      'Show the orders: Kitchen times, orders fired at 6 PM',
    );
    await openTab('Loss prevention');
    await openAndClose(
      await screen.findByRole('region', { name: 'Sales by employee' }),
      'Show the orders: Orders taken by Ana',
    );

    const filters = drillCalls().map((u) =>
      Object.fromEntries(
        [...new URL(u, 'http://hub').searchParams.entries()].filter(
          ([k]) => k !== 'from' && k !== 'to',
        ),
      ),
    );
    expect(filters).toEqual([
      { hour: '18' },
      { driver: '019a0000-0000-7000-8000-0000000000a1' },
      { zone: 'zone_a' },
      { lateMinutes: '45' },
      { kitchenHour: '18' },
      { employee: '019a0000-0000-7000-8000-0000000000a1' },
    ]);
  });

  it('says so when an order is not in the sales for these dates', async () => {
    const ORDER = '019a0000-0000-7000-8000-000000000020';
    withDrill()
      .on('GET', '/v1/reports/orders', (call) => ({
        status: 200,
        body: {
          ...drill(call.url),
          total: 0,
          rows: [],
          totals: { netCents: 0, refundCents: 0, netAfterRefundsCents: 0 },
        },
      }))
      .on('GET', '/v1/reports/exceptions', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const base = exceptions(q.get('from') ?? '', q.get('to') ?? '');
        return {
          status: 200,
          body: {
            ...base,
            rows: base.rows.map((x) => (x.orderNumber === 20 ? { ...x, orderId: ORDER } : x)),
          },
        };
      })
      .install();
    renderReports();
    await openTab('Loss prevention');
    const events = await screen.findByRole('table', { name: 'Events to review' });
    // Only an event with an order opens it.
    expect(within(events).getAllByTitle(/^Show the orders: Order #/)).toHaveLength(1);
    fireEvent.click(within(events).getByTitle('Show the orders: Order #20'));
    expect(drillCalls().at(-1)).toBe(
      `/v1/reports/orders?from=2026-11-29&to=2026-11-29&order=${ORDER}`,
    );
    expect(
      await within(await screen.findByRole('dialog')).findByText(
        /This order is not in the sales for these dates/,
      ),
    ).toBeTruthy();
  });
});

describe('compare with (RPT-R56)', () => {
  const compared = (from: string, to: string, compare: ReportCompare): SummaryReport => {
    const base = summary(from, to);
    return {
      ...base,
      compare,
      previous: { from: compare.ranges[0]?.from ?? from, to: compare.ranges[0]?.to ?? to },
      figures: {
        ...base.figures,
        orders:
          compare.mode === 'weekday4'
            ? { now: 3, before: 2, change: 1, changeBps: 3043, beforeTenths: 23, changeTenths: 7 }
            : base.figures.orders,
      },
    };
  };
  function withCompare() {
    return withDrill().on('GET', '/v1/reports/summary', (call) => {
      const q = new URL(call.url, 'http://hub').searchParams;
      const from = q.get('from') ?? '';
      const to = q.get('to') ?? '';
      const mode = q.get('compare');
      if (mode === 'lastYear')
        return {
          status: 200,
          body: compared(from, to, {
            mode: 'lastYear',
            ranges: [{ from: '2025-11-28', to: '2025-11-28', hadSales: true }],
            used: 1,
          }),
        };
      if (mode === 'weekday4')
        return {
          status: 200,
          body: compared(from, to, {
            mode: 'weekday4',
            ranges: [
              { from: '2026-11-20', to: '2026-11-20', hadSales: true },
              { from: '2026-11-13', to: '2026-11-13', hadSales: false },
              { from: '2026-11-06', to: '2026-11-06', hadSales: true },
              { from: '2026-10-30', to: '2026-10-30', hadSales: true },
            ],
            used: 3,
          }),
        };
      return { status: 200, body: summary(from, to) };
    });
  }
  const summaryCalls = () =>
    hub.calls.filter((c) => c.url.startsWith('/v1/reports/summary')).map((c) => c.url);
  const select = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Compare with' });

  it('reads the comparison from the address and names it on every delta', async () => {
    setAddress('from=2026-11-27&to=2026-11-27&compare=lastYear');
    withCompare().install();
    renderReports();
    expect(select().value).toBe('lastYear');
    const section = await screen.findByRole('region', { name: 'Business summary' });
    await within(section).findByText(/Each figure is compared with the same weekday last year/);
    expect(summaryCalls()).toEqual([
      '/v1/reports/summary?from=2026-11-27&to=2026-11-27&compare=lastYear',
    ]);
    const figures = within(section).getByLabelText("The day's sales");
    for (const delta of within(figures).getAllByTitle(/against /))
      expect(delta.getAttribute('title')).toMatch(
        /against the same weekday last year, Fri 28 Nov 2025$/,
      );
  });

  it('keeps the choice in the address, drops it for the default, and Back restores it', async () => {
    withCompare().install();
    renderReports();
    await screen.findByRole('region', { name: 'Business summary' });
    expect(select().value).toBe('previous');
    expect(window.location.search).toBe('');

    fireEvent.change(select(), { target: { value: 'weekday4' } });
    expect(new URLSearchParams(window.location.search).get('compare')).toBe('weekday4');
    const section = await screen.findByRole('region', { name: 'Business summary' });
    await within(section).findByText(
      /Each figure is compared with the same weekday over the last 4 weeks \(average of 3\)/,
    );
    // Orders against an average of weeks are a decimal.
    const orders = within(within(section).getByLabelText("The day's sales")).getByText('Orders');
    expect(orders.parentElement?.textContent).toContain(
      '+0.7 against 2.3 the same weekday over the last 4 weeks (average of 3)',
    );
    expect(summaryCalls().at(-1)).toBe(
      '/v1/reports/summary?from=2026-11-29&to=2026-11-29&compare=weekday4',
    );

    fireEvent.change(select(), { target: { value: 'previous' } });
    expect(window.location.search).toBe('');
    expect(await screen.findByText(/Each figure is compared with the day before/)).toBeTruthy();

    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(select().value).toBe('weekday4');
    });
  });

  it('says there is nothing to compare when the earlier weeks had no sales', async () => {
    withCompare()
      .on('GET', '/v1/reports/summary', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const body = compared(q.get('from') ?? '', q.get('to') ?? '', {
          mode: 'weekday4',
          ranges: [
            { from: '2026-11-22', to: '2026-11-22', hadSales: false },
            { from: '2026-11-15', to: '2026-11-15', hadSales: false },
            { from: '2026-11-08', to: '2026-11-08', hadSales: false },
            { from: '2026-11-01', to: '2026-11-01', hadSales: false },
          ],
          used: 0,
        });
        return { status: 200, body: { ...body, hadPreviousSales: false } };
      })
      .install();
    setAddress('compare=weekday4');
    renderReports();
    const section = await screen.findByRole('region', { name: 'Business summary' });
    expect((await within(section).findByRole('status')).textContent).toBe(
      'No earlier sales to compare.',
    );
  });
});

describe('refunds on screen (RPT-R56, Q-128)', () => {
  it('shows refunds and net after refunds beside net sales, and names them under it', async () => {
    withDrill()
      .on('GET', '/v1/reports/summary', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const base = summary(q.get('from') ?? '', q.get('to') ?? '');
        return {
          status: 200,
          body: {
            ...base,
            figures: {
              ...base.figures,
              refundCents: change(500, 0),
              refundCount: change(1, 0),
              netAfterRefundsCents: change(14259, 3348),
            },
          },
        };
      })
      .install();
    renderReports();
    const section = await screen.findByRole('region', { name: 'Business summary' });
    const figures = within(section).getByLabelText("The day's sales");
    const tile = (label: string) =>
      within(figures).getByText(label).parentElement?.textContent ?? '';
    expect(tile('Net sales')).toMatch(/^Net sales\$147\.59/);
    expect(tile('Net sales')).not.toMatch(/Refunds \$/);
    expect(tile('Refunds')).toMatch(/^Refunds\$5\.00/);
    expect(tile('Net after refunds')).toMatch(/^Net after refunds\$142\.59/);
    fireEvent.click(within(figures).getByRole('button', { name: 'What Refunds means' }));
    expect(screen.getByRole('tooltip').textContent).toBe(
      'Money given back on these dates, whatever day the order was.',
    );
  });

  it('names no refunds under net sales when none were given', async () => {
    withDrill()
      .on('GET', '/v1/reports/summary', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const base = summary(q.get('from') ?? '', q.get('to') ?? '');
        return {
          status: 200,
          body: {
            ...base,
            figures: {
              ...base.figures,
              refundCents: change(0, 0),
              netAfterRefundsCents: change(14759, 3348),
            },
          },
        };
      })
      .install();
    renderReports();
    const section = await screen.findByRole('region', { name: 'Business summary' });
    const net = within(within(section).getByLabelText("The day's sales")).getByText('Net sales');
    expect(net.parentElement?.textContent).toMatch(/^Net sales\$147\.59/);
    expect(net.parentElement?.textContent).not.toMatch(/Refunds \$/);
  });

  it('adds refund columns to sales by day and a 7-day average from 14 days', async () => {
    setAddress('tab=sales&from=2026-11-16&to=2026-11-29');
    withDrill()
      .on('GET', '/v1/reports/trend', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const base: TrendReport = trend(q.get('from') ?? '', q.get('to') ?? '');
        return {
          status: 200,
          body: {
            ...base,
            days: base.days.map((d, i) => ({
              ...d,
              refundCount: i === 0 ? 1 : 0,
              refundCents: i === 0 ? 500 : 0,
              netAfterRefundsCents: d.netCents - (i === 0 ? 500 : 0),
              rolling7NetCents: 11335,
            })),
          },
        };
      })
      .install();
    renderReports();
    const byDay = await screen.findByRole('region', { name: 'Sales by day' });
    expect(byDay.textContent).toContain('7-day average');
    const table = within(byDay).getByRole('table');
    const head = within(table)
      .getAllByRole('columnheader')
      .map((c) => c.textContent);
    expect(head).toEqual([
      'Day',
      'Orders',
      'Net sales',
      'Refunds',
      'Net after refunds',
      '7-day average',
      'Day before',
      'Net sales before',
    ]);
    const first = within(table).getAllByRole('row')[1];
    expect(first?.textContent).toBe('Mon Nov 163$113.35$5.00$108.35$113.35Mon Nov 2$100.00');
  });

  it('adds net after refunds to the people on the Loss prevention tab', async () => {
    withDrill()
      .on('GET', '/v1/reports/operations', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const base = operations(q.get('from') ?? '', q.get('to') ?? '');
        return {
          status: 200,
          body: {
            ...base,
            employees: base.employees.map((e) => ({
              ...e,
              netAfterRefundsCents: e.netCents - e.refundCents,
            })),
            employeeTotals: {
              ...base.employeeTotals,
              netAfterRefundsCents: base.employeeTotals.netCents - base.employeeTotals.refundCents,
            },
          },
        };
      })
      .install();
    renderReports();
    await openTab('Loss prevention');
    const people = await screen.findByRole('region', { name: 'Sales by employee' });
    const head = within(people)
      .getAllByRole('columnheader')
      .map((c) => c.textContent);
    expect(head.slice(0, 4)).toEqual(['Employee', 'Orders', 'Net sales', 'Net after refunds']);
  });
});
