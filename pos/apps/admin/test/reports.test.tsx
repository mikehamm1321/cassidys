import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { SalesReport } from '@cassidys/contracts';
import { addDays, businessDate } from '../src/api/reports';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem, queryNavItem, getNavItem } from './render';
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

function report(from: string, to: string, orders = 3): SalesReport {
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    orders: hour === 18 ? 2 : hour === 19 ? 1 : 0,
    netCents: hour === 18 ? 7906 : hour === 19 ? 3429 : 0,
  }));
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    totals: {
      orders,
      grossCents: 11635,
      discountCents: 300,
      netCents: 11335,
      taxCents: 1105,
      feeCents: 0,
      totalCents: 12440,
    },
    productMix: [
      {
        itemId: 'pizza_combination',
        itemName: 'Combination',
        variantId: 'large',
        variantName: 'Large',
        quantity: 3,
        grossCents: 10287,
        discountCents: 300,
        netCents: 9987,
        shareBps: 8811,
      },
    ],
    discounts: [{ kind: 'MANUAL', label: 'Manual discount', uses: 1, orders: 1, cents: 300 }],
    hourly,
    channels: [
      {
        channel: 'COUNTER',
        fulfillmentType: 'PICKUP',
        orders: 2,
        netCents: 9987,
        averageCents: 4994,
      },
    ],
  };
}

function withReports(orders = 3) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/reports/sales', (call) => {
      const q = new URL(call.url, 'http://hub').searchParams;
      return { status: 200, body: report(q.get('from') ?? '', q.get('to') ?? '', orders) };
    });
}

async function openReports() {
  fireEvent.click(await navItem('Reports'));
  return screen.findByRole('region', { name: 'Sales reports' });
}

describe('sales reports (M9-T07b)', () => {
  it('is a tab only for staff who may read reports', async () => {
    hub.withDraft(smallMenu()).withPublished(smallMenu()).install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Reports')).toBeNull();
  });

  it('the back office opens on the numbers for someone who may read them, else on the menu', async () => {
    withReports().install();
    renderApp();
    // No click: Reports is the first view, chosen in the side menu under its group.
    expect(await screen.findByRole('region', { name: 'Sales reports' })).toBeTruthy();
    const reports = getNavItem('Reports');
    expect(reports.getAttribute('aria-current')).toBe('page');
    const menu = screen.getByRole('navigation', { name: 'Back office' });
    expect(within(menu).getByRole('group', { name: 'Sales' })).toBeTruthy();
    expect(within(menu).getByText('Sales')).toBeTruthy();
    expect(within(menu).getByText('Menu')).toBeTruthy();
    // The menu draft's Save is not offered on a report while nothing is unsaved.
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
    fireEvent.click(getNavItem('Editor'));
    expect(await screen.findByRole('button', { name: 'Save draft' })).toBeTruthy();
  });

  it('offers a jump link to each report panel of a tab', async () => {
    withReports().install();
    renderApp();
    await openReports();
    const page = await openReportTab('Money & exports');
    await within(page).findByRole('region', { name: 'Discounts' });
    const jump = await within(page).findByRole('navigation', { name: 'Jump to a report' });
    const names = within(jump)
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(names).toEqual(['Discounts', 'For ProfitPlus', 'For your bookkeeper']);
    // A link moves focus into its panel.
    Element.prototype.scrollIntoView = vi.fn();
    fireEvent.click(within(jump).getByRole('link', { name: 'For ProfitPlus' }));
    expect(document.activeElement).toBe(
      within(page).getByRole('region', { name: 'For ProfitPlus' }),
    );
  });

  it('share and hour figures carry their bar and their hover text', async () => {
    withReports().install();
    renderApp();
    await openReports();
    let page = await openReportTab('Menu');
    const mix = await within(page).findByRole('region', { name: 'Product mix' });
    const share = within(mix).getByRole('cell', { name: '88.1%' });
    expect(share.querySelector<HTMLElement>('.reports-share-bar')?.style.width).toBe('88.11%');
    page = await openReportTab('Sales');
    const hours = await within(page).findByRole('region', { name: 'Sales by hour' });
    const tips = [...hours.querySelectorAll('[data-tip]')].map((e) => e.getAttribute('data-tip'));
    expect(tips).toEqual(['6 PM · 2 orders · $79.06', '7 PM · 1 order · $34.29']);
    // w54: the chart is not in the table's scroll box (its tips would be cut off), and the
    // right-hand hour's tip opens leftward so it never widens the page.
    const bars = hours.querySelector('.reports-bars');
    expect(bars?.closest('.table-scroll')).toBeNull();
    expect(hours.querySelector('table')?.closest('.table-scroll')).not.toBeNull();
    expect(
      [...hours.querySelectorAll('.reports-bar')].map((b) => b.classList.contains('rc-tip-end')),
    ).toEqual([false, true]);
    // Each CSV download is the quiet button, named for its table.
    expect(
      within(hours).getByRole('button', { name: 'Download Sales by hour as CSV' }).className,
    ).toContain('btn-csv');
  });

  it("opens on today's business date; each tab holds its sections, the totals shown once", async () => {
    withReports().install();
    renderApp();
    await openReports();
    // The Overview asks for the summary only: no sales report until a tab needs it.
    expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/sales'))).toBe(false);
    let page = await openReportTab('Menu');
    const today = businessDate(new Date());
    await within(page).findByRole('region', { name: 'Product mix' });
    const last = hub.calls.filter((c) => c.url.startsWith('/v1/reports/sales')).at(-1);
    expect(last?.url).toBe(`/v1/reports/sales?from=${today}&to=${today}`);
    // w89: the headline figures are the business summary's (the hub's, report-summary
    // tests); the sales report does not repeat them or work out its own average
    // (113.35 / 3 here, which could differ from the hub's by a cent).
    expect(within(page).queryByLabelText('Totals')).toBeNull();
    expect(within(page).queryByText('$37.78')).toBeNull();
    expect(within(page).queryByText('$113.35')).toBeNull();
    const mix = within(page).getByRole('region', { name: 'Product mix' });
    expect(within(mix).getByRole('cell', { name: 'Combination' })).toBeTruthy();
    expect(within(mix).getByRole('cell', { name: '88.1%' })).toBeTruthy();
    page = await openReportTab('Sales');
    const hours = await within(page).findByRole('region', { name: 'Sales by hour' });
    // Only the hours from the first to the last order.
    expect(within(hours).getAllByRole('row')).toHaveLength(3);
    expect(within(hours).getByRole('cell', { name: '6 PM' })).toBeTruthy();
    expect(within(page).getByRole('cell', { name: 'Counter' })).toBeTruthy();
    page = await openReportTab('Money & exports');
    expect(await within(page).findByRole('cell', { name: 'Manual discount' })).toBeTruthy();
  });

  it('changes dates with the quick ranges and refuses a backwards range', async () => {
    withReports().install();
    renderApp();
    await openReports();
    const page = await openReportTab('Sales');
    const today = businessDate(new Date());
    fireEvent.click(within(page).getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => {
      expect(hub.calls.filter((c) => c.url.startsWith('/v1/reports/sales?')).at(-1)?.url).toBe(
        `/v1/reports/sales?from=${addDays(today, -6)}&to=${today}`,
      );
    });
    fireEvent.change(within(page).getByLabelText('From'), {
      target: { value: addDays(today, 1) },
    });
    expect(await within(page).findByRole('alert')).toHaveProperty(
      'textContent',
      'The start date must be on or before the end date.',
    );
  });

  it('says so when nothing was sold', async () => {
    withReports(0).install();
    renderApp();
    await openReports();
    const page = await openReportTab('Sales');
    expect(await within(page).findByText('No sent orders on these dates.')).toBeTruthy();
  });

  it('downloads a section as CSV through the hub, with the staff session', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:report');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    withReports()
      .on('GET', '/v1/reports/sales/product-mix.csv', {
        status: 200,
        body: 'Item,Size\r\nCombination,Large\r\n',
      })
      .install();
    renderApp();
    await openReports();
    const page = await openReportTab('Menu');
    await within(page).findByRole('region', { name: 'Product mix' });
    fireEvent.click(within(page).getByRole('button', { name: 'Download Product mix as CSV' }));
    const today = businessDate(new Date());
    await waitFor(() => {
      expect(saved).toEqual([`product-mix-${today}-to-${today}.csv`]);
    });
    const call = hub.calls.find((c) => c.url.startsWith('/v1/reports/sales/product-mix.csv'));
    expect(call?.headers['accept']).toBe('text/csv');
    expect(call?.headers['x-device-token'] ?? call?.headers['authorization']).toBeTruthy();
  });

  it('downloads the ProfitPlus sales file for the dates shown (M9-T06)', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:profitplus');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    withReports()
      .on('GET', '/v1/reports/profitplus.csv', { status: 200, body: 'Date,Type\r\n' })
      .install();
    renderApp();
    await openReports();
    const page = await openReportTab('Money & exports');
    fireEvent.click(await within(page).findByRole('button', { name: 'Yesterday' }));
    const yesterday = addDays(businessDate(new Date()), -1);
    await waitFor(() => {
      expect(hub.calls.filter((c) => c.url.startsWith('/v1/reports/sales?')).at(-1)?.url).toBe(
        `/v1/reports/sales?from=${yesterday}&to=${yesterday}`,
      );
    });
    const block = await within(page).findByRole('region', { name: 'For ProfitPlus' });
    fireEvent.click(within(block).getByRole('button', { name: 'Download for ProfitPlus' }));
    await waitFor(() => {
      expect(saved).toEqual([`profitplus-sales-${yesterday}-to-${yesterday}.csv`]);
    });
    expect(hub.calls.at(-1)?.url).toBe(
      `/v1/reports/profitplus.csv?from=${yesterday}&to=${yesterday}`,
    );
  });

  it('downloads the sales journal for the bookkeeper, and says when the hub refuses (M9-T10)', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:journal');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    let refuse = false;
    withReports()
      .on('GET', '/v1/reports/journal.csv', () =>
        refuse
          ? envelope(409, 'JOURNAL_UNBALANCED', 'Order 12: its saved prices do not add up')
          : { status: 200, body: 'Journal No.\r\n' },
      )
      .install();
    renderApp();
    await openReports();
    const page = await openReportTab('Money & exports');
    const block = await within(page).findByRole('region', { name: 'For your bookkeeper' });
    const today = businessDate(new Date());
    fireEvent.click(within(block).getByRole('button', { name: 'Download sales journal' }));
    await waitFor(() => {
      expect(saved).toEqual([`sales-journal-${today}-to-${today}.csv`]);
    });
    expect(hub.calls.at(-1)?.url).toBe(`/v1/reports/journal.csv?from=${today}&to=${today}`);
    refuse = true;
    fireEvent.click(within(block).getByRole('button', { name: 'Download sales journal' }));
    expect((await within(block).findByRole('alert')).textContent).toMatch(
      /Could not download: .*do not add up/,
    );
    expect(saved).toHaveLength(1);
  });

  it('says why the ProfitPlus file could not be made', async () => {
    withReports()
      .on(
        'GET',
        '/v1/reports/profitplus.csv',
        envelope(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database'),
      )
      .install();
    renderApp();
    await openReports();
    const page = await openReportTab('Money & exports');
    const block = await within(page).findByRole('region', { name: 'For ProfitPlus' });
    fireEvent.click(within(block).getByRole('button', { name: 'Download for ProfitPlus' }));
    expect((await within(block).findByRole('alert')).textContent).toMatch(
      /Could not download: .*hub database/,
    );
  });

  it('counts the business day to 4 AM', () => {
    // Instants, not this PC's clock: 1:30 and 4:00 AM in Los Angeles (PST, UTC-8).
    expect(businessDate(new Date('2026-11-14T09:30:00Z'))).toBe('2026-11-13');
    expect(businessDate(new Date('2026-11-14T12:00:00Z'))).toBe('2026-11-14');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});
