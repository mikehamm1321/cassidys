import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { OperationsReport, SalesReport } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem } from './render';
import { openReportTab, resetReportAddress } from './report-tabs-helpers';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  resetReportAddress();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW'] };
const ANA = '019a0000-0000-7000-8000-0000000000a1';
const BEN = '019a0000-0000-7000-8000-0000000000b2';

const zero = {
  discountCount: 0,
  discountCents: 0,
  cancelledCount: 0,
  cancelledCents: 0,
  undoneCount: 0,
  undoneCents: 0,
  refundCount: 0,
  refundCents: 0,
  noSaleCount: 0,
};

function ops(from: string, to: string, empty = false): OperationsReport {
  if (empty)
    return {
      from,
      to,
      timeZone: 'America/Los_Angeles',
      generatedAt: '2026-11-10T20:00:00.000Z',
      employees: [],
      employeeTotals: { orders: 0, netCents: 0, averageCents: 0, ...zero },
      cancellations: { count: 0, cents: 0, sentOrders: 0, shareBps: 0, byReason: [] },
      undone: { count: 0, cents: 0, byReason: [] },
      refunds: { count: 0, cents: 0, byReason: [], byTender: [] },
      tenders: {
        rows: [
          { tender: 'CASH', count: 0, cents: 0, shareBps: 0 },
          { tender: 'CREDIT', count: 0, cents: 0, shareBps: 0 },
        ],
        cents: 0,
        tipCents: 0,
      },
      discounts: {
        manual: { count: 0, cents: 0 },
        coupons: { count: 0, cents: 0 },
        totalCents: 0,
        grossCents: 0,
        shareBps: 0,
      },
      noSaleCount: 0,
    };
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T20:00:00.000Z',
    employees: [
      {
        ...zero,
        id: ANA,
        kind: 'EMPLOYEE',
        name: 'Ana',
        orders: 3,
        netCents: 5100,
        averageCents: 1700,
        cancelledCount: 1,
        cancelledCents: 500,
        noSaleCount: 1,
      },
      {
        ...zero,
        id: BEN,
        kind: 'EMPLOYEE',
        name: 'Ben',
        orders: 1,
        netCents: 3000,
        averageCents: 3000,
        discountCount: 1,
        discountCents: 300,
        undoneCount: 1,
        undoneCents: 3000,
        refundCount: 2,
        refundCents: 700,
      },
      {
        ...zero,
        id: 'WEB',
        kind: 'CHANNEL',
        name: 'Website',
        orders: 1,
        netCents: 1200,
        averageCents: 1200,
      },
    ],
    employeeTotals: {
      orders: 5,
      netCents: 9300,
      averageCents: 1860,
      discountCount: 1,
      discountCents: 300,
      cancelledCount: 1,
      cancelledCents: 500,
      undoneCount: 1,
      undoneCents: 3000,
      refundCount: 2,
      refundCents: 700,
      noSaleCount: 1,
    },
    cancellations: {
      count: 1,
      cents: 500,
      sentOrders: 6,
      shareBps: 1667,
      byReason: [{ label: 'Duplicate order', count: 1, cents: 500 }],
    },
    undone: {
      count: 1,
      cents: 3000,
      byReason: [{ reason: 'WRONG_BUTTON', label: 'Wrong button', count: 1, cents: 3000 }],
    },
    refunds: {
      count: 2,
      cents: 700,
      byReason: [
        { label: 'Quality', count: 1, cents: 500 },
        { label: 'Other', count: 1, cents: 200 },
      ],
      byTender: [{ tender: 'CASH', count: 2, cents: 700 }],
    },
    tenders: {
      rows: [
        { tender: 'CASH', count: 3, cents: 4400, shareBps: 5946 },
        { tender: 'CREDIT', count: 2, cents: 3000, shareBps: 4054 },
      ],
      cents: 7400,
      tipCents: 0,
    },
    discounts: {
      manual: { count: 1, cents: 300 },
      coupons: { count: 1, cents: 100 },
      totalCents: 400,
      grossCents: 9700,
      shareBps: 412,
    },
    noSaleCount: 1,
  };
}

function sales(from: string, to: string): SalesReport {
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T20:00:00.000Z',
    totals: {
      orders: 0,
      grossCents: 0,
      discountCents: 0,
      netCents: 0,
      taxCents: 0,
      feeCents: 0,
      totalCents: 0,
    },
    productMix: [],
    discounts: [],
    hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, orders: 0, netCents: 0 })),
    channels: [],
  };
}

function withHub(empty = false) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/reports/sales', (call) => {
      const q = new URL(call.url, 'http://hub').searchParams;
      return { status: 200, body: sales(q.get('from') ?? '', q.get('to') ?? '') };
    })
    .on('GET', '/v1/reports/operations', (call) => {
      const q = new URL(call.url, 'http://hub').searchParams;
      return { status: 200, body: ops(q.get('from') ?? '', q.get('to') ?? '', empty) };
    });
}

/** Sales by employee and the money that went back out are the Loss prevention tab. */
async function openReports() {
  fireEvent.click(await navItem('Reports'));
  await screen.findByRole('region', { name: 'Sales reports' });
  return openReportTab('Loss prevention');
}

describe('operations report on the Reports view (wave 10)', () => {
  it('shows the leaks, the sales by employee with a total, the reasons and the tenders', async () => {
    withHub().install();
    renderApp();
    await openReports();
    const figures = await screen.findByLabelText('Money that went back out');
    expect(figures.textContent).toMatch(/Cancelled orders1/);
    expect(figures.textContent).toMatch(/16\.7% of sent orders/);
    expect(figures.textContent).toMatch(/Refunds\$7\.00/);
    expect(figures.textContent).toMatch(/Payments undone1/);
    expect(figures.textContent).toMatch(/Discounts\$4\.00/);
    expect(figures.textContent).toMatch(/4\.1% of gross/);

    const table = within(screen.getByRole('region', { name: 'Sales by employee' })).getByRole(
      'table',
    );
    const rows = within(table)
      .getAllByRole('row')
      .map((r) => r.textContent);
    expect(rows[1]).toMatch(/^Ana3\$51\.00\$17\.00—\$5\.00——1$/);
    expect(rows[2]).toMatch(/^Ben1\$30\.00\$30\.00\$3\.00—\$30\.00\$7\.00—$/);
    expect(rows[3]).toMatch(/^Website1\$12\.00\$12\.00/);
    expect(rows[4]).toMatch(/^Total5\$93\.00\$18\.60\$3\.00\$5\.00\$30\.00\$7\.001$/);

    const why = screen.getByRole('list', { name: 'Cancelled orders by reason' });
    expect(why.textContent).toMatch(/Duplicate order1 \$5\.00/);
    const paid = screen.getByRole('list', { name: 'Payments by tender' });
    expect(
      within(paid)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Cash$44.00 59.5%', 'Credit$30.00 40.5%']);
  });

  it('names payments by customer credit "Customer credit", after Online, never a card (ADR-0019)', async () => {
    withHub()
      .on('GET', '/v1/reports/operations', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        const r = ops(q.get('from') ?? '', q.get('to') ?? '');
        return {
          status: 200,
          body: {
            ...r,
            tenders: {
              rows: [
                { tender: 'CASH', count: 2, cents: 4000, shareBps: 3077 },
                { tender: 'CREDIT', count: 1, cents: 2500, shareBps: 1923 },
                { tender: 'CUSTOMER_CREDIT', count: 6, cents: 6500, shareBps: 5000 },
              ],
              cents: 13_000,
              tipCents: 0,
            },
          } satisfies OperationsReport,
        };
      })
      .install();
    renderApp();
    await openReports();
    const paid = await screen.findByRole('list', { name: 'Payments by tender' });
    expect(
      within(paid)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Cash$40.00 30.8%', 'Credit$25.00 19.2%', 'Customer credit$65.00 50.0%']);
  });

  it('offers sales by employee and how customers paid as CSV (w53)', async () => {
    withHub().install();
    renderApp();
    await openReports();
    for (const name of ['Sales by employee', 'How customers paid'])
      expect(
        within(await screen.findByRole('region', { name })).getByRole('button', {
          name: `Download ${name} as CSV`,
        }),
      ).toBeTruthy();
  });

  it('shows nothing when nothing was sent or paid on these dates', async () => {
    withHub(true).install();
    renderApp();
    await openReports();
    await vi.waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/operations?'))).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('region', { name: 'Sales by employee' })).toBeNull();
    expect(screen.queryByText(/Loading sales by employee/)).toBeNull();
    // The tab says so in a plain line rather than staying blank.
    expect(screen.getByText('Nothing to show here for these dates.')).toBeTruthy();
  });

  it('says so when the hub cannot send it', async () => {
    withHub()
      .on(
        'GET',
        '/v1/reports/operations',
        envelope(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database'),
      )
      .install();
    renderApp();
    await openReports();
    const alert = await screen.findByText(/Could not load sales by employee/);
    expect(alert.getAttribute('role')).toBe('alert');
  });
});
