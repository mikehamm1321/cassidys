import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { TrendReport } from '@cassidys/contracts';
import { addDays } from '../src/api/reports';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';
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

/** A trend report for any range: 3 orders, $113.35 a day; the days before $100.00, 2 orders. */
function trend(from: string, to: string, orders = 3): TrendReport {
  const dates: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  const length = dates.length;
  const net = orders === 0 ? 0 : 11335;
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    totals: {
      orders: orders * length,
      grossCents: (net + (orders === 0 ? 0 : 300)) * length,
      discountCents: (orders === 0 ? 0 : 300) * length,
      netCents: net * length,
    },
    days: dates.map((date) => ({ date, orders, netCents: net })),
    previous: {
      from: addDays(from, -length),
      to: addDays(from, -1),
      totals: {
        orders: 2 * length,
        grossCents: 10_000 * length,
        discountCents: 0,
        netCents: 10_000 * length,
      },
      days: dates.map((_, i) => ({
        date: addDays(from, i - length),
        orders: 2,
        netCents: 10_000,
      })),
    },
    categories:
      orders === 0
        ? []
        : [
            {
              categoryId: 'specialty_pizza',
              name: 'Specialty Pizzas',
              quantity: 3,
              netCents: 9987,
              shareBps: 8811,
            },
            { categoryId: null, name: 'Other', quantity: 1, netCents: 1348, shareBps: 1189 },
          ],
    sizes: orders === 0 ? [] : [{ name: 'Large', quantity: 3, netCents: 9987, shareBps: 10_000 }],
    toppings:
      orders === 0
        ? []
        : Array.from({ length: 12 }, (_, i) => ({
            modifierId: `t${String(i)}`,
            name: i === 0 ? 'Pepperoni' : `Topping ${String(i)}`,
            timesHundredths: i === 0 ? 350 : 100 - i,
            includedHundredths: 0,
            chargedCents: i === 0 ? 310 : 0,
          })),
    busy:
      orders === 0
        ? []
        : [
            { weekday: 5, hour: 18, orders: 14, netCents: 41_250 },
            { weekday: 6, hour: 2, orders: 1, netCents: 849 },
          ],
  };
}

function withReports(orders = 3, trendStatus = 200) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/reports/sales', { status: 404, body: { error: { code: 'NOT_FOUND' } } })
    .on('GET', '/v1/reports/trend', (call) => {
      if (trendStatus !== 200) return envelope(trendStatus, 'BROKEN', 'The hub broke');
      const q = new URL(call.url, 'http://hub').searchParams;
      return { status: 200, body: trend(q.get('from') ?? '', q.get('to') ?? '', orders) };
    });
}

/** The Reports page on one of its tabs: the trends are on Sales (against the days before, busy times) and Menu (what sells). */
async function openReports(tab = 'Sales') {
  await screen.findByRole('region', { name: 'Sales reports' });
  return openReportTab(tab);
}

describe('trend report (wave 10)', () => {
  it('compares the headline figures with the days before, in words', async () => {
    withReports().install();
    renderApp();
    const page = await openReports();
    const stats = await within(page).findByLabelText('Against the dates before');
    expect(within(stats).getByText('$113.35')).toBeTruthy();
    expect(within(stats).getByText('$100.00 the day before')).toBeTruthy();
    expect(within(stats).getByText('2 orders the day before')).toBeTruthy();
    // Average ticket 113.35 / 3 = 37.78, against 100.00 / 2 = 50.00.
    expect(within(stats).getByText('$37.78')).toBeTruthy();
    expect(within(stats).getByText('$50.00 the day before')).toBeTruthy();
    expect(stats.textContent).toContain('+13.4%');
    // One day: no day-by-day chart.
    expect(within(page).queryByRole('region', { name: 'Sales by day' })).toBeNull();
  });

  it('shows what sells and the top toppings (Menu), and the busy times (Sales)', async () => {
    withReports().install();
    renderApp();
    let page = await openReports('Menu');
    const sells = await within(page).findByRole('region', { name: 'What sells' });
    expect(within(sells).getByRole('list', { name: 'Net sales by category' })).toBeTruthy();
    expect(within(sells).getByText('Other')).toBeTruthy();
    expect(within(sells).getByText('Pizzas by size')).toBeTruthy();
    const toppings = within(page).getByRole('region', { name: 'Top toppings' });
    const top = within(toppings).getByRole('list', { name: 'Most ordered toppings' });
    expect(within(top).getAllByRole('listitem')).toHaveLength(10);
    expect(within(top).getByText('3.5×')).toBeTruthy();
    expect(within(top).getByText('$3.10 charged')).toBeTruthy();
    expect(within(toppings).getByText('Show all 12')).toBeTruthy();
    page = await openReportTab('Sales');
    const busy = await within(page).findByRole('region', { name: 'Busy times' });
    const rows = within(busy).getAllByRole('row');
    expect(rows.slice(1).map((r) => r.querySelector('th')?.textContent)).toEqual([
      'Mon',
      'Tue',
      'Wed',
      'Thu',
      'Fri',
      'Sat',
      'Sun',
    ]);
    // From 6 PM to the 2 AM order after midnight, in business-day order.
    const columns = [...(rows[0]?.querySelectorAll('th') ?? [])].map((th) => th.textContent);
    expect(columns).toEqual([
      '6 PM',
      '7 PM',
      '8 PM',
      '9 PM',
      '10 PM',
      '11 PM',
      '12 AM',
      '1 AM',
      '2 AM',
    ]);
    const tips = [...busy.querySelectorAll('[data-tip]')].map((e) => e.getAttribute('data-tip'));
    expect(tips).toContain('Fri 6 PM · 14 orders · $412.50');
    expect(tips).toContain('Sat 2 AM · 1 order · $8.49');
  });

  it('offers each trend table as CSV (w53)', async () => {
    withReports().install();
    renderApp();
    let page = await openReports('Menu');
    const sells = await within(page).findByRole('region', { name: 'What sells' });
    expect(
      within(sells)
        .getAllByRole('button', { name: /^Download .* as CSV$/ })
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Download Sales by menu category as CSV', 'Download Pizzas by size as CSV']);
    expect(
      within(within(page).getByRole('region', { name: 'Top toppings' })).getByRole('button', {
        name: 'Download Top toppings as CSV',
      }),
    ).toBeTruthy();
    page = await openReportTab('Sales');
    expect(
      within(await within(page).findByRole('region', { name: 'Busy times' })).getByRole('button', {
        name: 'Download Busy times as CSV',
      }),
    ).toBeTruthy();
  });

  it('draws sales by day beside the days before for a longer range', async () => {
    withReports().install();
    renderApp();
    const page = await openReports();
    await within(page).findByRole('region', { name: 'Busy times' });
    fireEvent.click(within(page).getByRole('button', { name: 'Last 7 days' }));
    const byDay = await within(page).findByRole('region', { name: 'Sales by day' });
    expect(byDay.querySelector('.rc-legend')?.textContent).toContain('The 7 days before');
    expect(byDay.querySelectorAll('.rc-column')).toHaveLength(7);
    expect(byDay.querySelectorAll('.rc-column-before')).toHaveLength(7);
    expect(within(byDay).getByText('Show the numbers')).toBeTruthy();
    expect(within(byDay).getAllByRole('row')).toHaveLength(8);
    const stats = within(page).getByLabelText('Against the dates before');
    expect(within(stats).getByText('$700.00 the 7 days before')).toBeTruthy();
  });

  it('shows nothing for dates without orders', async () => {
    withReports(0).install();
    renderApp();
    const page = await openReports();
    await vi.waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/trend'))).toBe(true);
    });
    await vi.waitFor(() => {
      expect(within(page).queryByText('Loading trends…')).toBeNull();
    });
    expect(within(page).queryByLabelText('Against the dates before')).toBeNull();
    expect(within(page).queryByRole('region', { name: 'Busy times' })).toBeNull();
    const menu = await openReportTab('Menu');
    await vi.waitFor(() => {
      expect(within(menu).queryByText('Loading trends…')).toBeNull();
    });
    expect(within(menu).queryByRole('region', { name: 'What sells' })).toBeNull();
  });

  it('says when the trends could not be loaded', async () => {
    withReports(3, 500).install();
    renderApp();
    const page = await openReports();
    expect(await within(page).findByText(/Could not load trends/)).toBeTruthy();
  });
});
