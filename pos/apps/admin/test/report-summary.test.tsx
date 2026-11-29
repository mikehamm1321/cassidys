import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { SummaryChange, SummaryReport } from '@cassidys/contracts';
import { addDays, businessDate } from '../src/api/reports';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem, queryNavItem } from './render';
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

const change = (now: number, before: number): SummaryChange => ({
  now,
  before,
  change: now - before,
  changeBps: before === 0 ? null : Math.round(((now - before) * 10_000) / before),
});

/**
 * The summary of the hub's own store test (Monday: three orders, $147.59 net; the day
 * before two orders, $33.48), for any one day.
 */
function summary(from: string, to: string, orders = 3, before = 2): SummaryReport {
  const length = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const sold = orders > 0;
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    previous: { from: addDays(from, -length), to: addDays(from, -1) },
    hadPreviousSales: before > 0,
    totals: {
      orders,
      grossCents: sold ? 15059 : 0,
      discountCents: sold ? 300 : 0,
      netCents: sold ? 14759 : 0,
      taxCents: sold ? 1439 : 0,
      feeCents: sold ? 300 : 0,
      totalCents: sold ? 16498 : 0,
    },
    figures: {
      netCents: change(sold ? 14759 : 0, before > 0 ? 3348 : 0),
      grossCents: change(sold ? 15059 : 0, before > 0 ? 3348 : 0),
      discountCents: change(sold ? 300 : 0, 0),
      taxCents: change(sold ? 1439 : 0, before > 0 ? 327 : 0),
      deliveryFeeCents: change(sold ? 300 : 0, 0),
      orders: change(orders, before),
      averageTicketCents: change(sold ? 4920 : 0, before > 0 ? 1674 : 0),
      itemsPerOrderHundredths: change(sold ? 200 : 0, before > 0 ? 100 : 0),
    },
    channels: (
      [
        { channel: 'COUNTER', orders: 1, netCents: 8027, shareBps: 5439, averageCents: 8027 },
        { channel: 'PHONE', orders: 1, netCents: 3928, shareBps: 2661, averageCents: 3928 },
        { channel: 'WEB', orders: 1, netCents: 2804, shareBps: 1900, averageCents: 2804 },
        { channel: 'AI_PHONE', orders: 0, netCents: 0, shareBps: 0, averageCents: 0 },
      ] satisfies SummaryReport['channels']
    ).map((c) => (sold ? c : { ...c, orders: 0, netCents: 0, shareBps: 0, averageCents: 0 })),
    orderTypes: (
      [
        {
          fulfillmentType: 'PICKUP',
          orders: 2,
          netCents: 10831,
          shareBps: 7339,
          averageCents: 5416,
        },
        {
          fulfillmentType: 'DELIVERY',
          orders: 1,
          netCents: 3928,
          shareBps: 2661,
          averageCents: 3928,
        },
        { fulfillmentType: 'DINE_IN', orders: 0, netCents: 0, shareBps: 0, averageCents: 0 },
      ] satisfies SummaryReport['orderTypes']
    ).map((c) => (sold ? c : { ...c, orders: 0, netCents: 0, shareBps: 0, averageCents: 0 })),
    groups: sold
      ? [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            units: 2,
            unitShareBps: 3333,
            netCents: 7178,
            shareBps: 4863,
          },
          {
            categoryId: 'pizza',
            name: 'Build Your Own Pizza',
            units: 2,
            unitShareBps: 3333,
            netCents: 6233,
            shareBps: 4223,
          },
          {
            categoryId: null,
            name: 'Other',
            units: 2,
            unitShareBps: 3333,
            netCents: 1348,
            shareBps: 913,
          },
        ]
      : [],
    specialties: sold
      ? [
          {
            itemId: 'pizza_combination',
            name: 'Combination',
            specialty: true,
            unitsTwelfths: 30,
            unitShareBps: 6250,
            netCents: 8893,
            shareBps: 6631,
            sizes: [{ variantId: 'large', name: 'Large', unitsTwelfths: 30, netCents: 8893 }],
          },
          {
            itemId: 'pizza_hawaiian',
            name: 'Hawaiian',
            specialty: true,
            unitsTwelfths: 10,
            unitShareBps: 2083,
            netCents: 2649,
            shareBps: 1975,
            sizes: [
              { variantId: 'large', name: 'Large', unitsTwelfths: 6, netCents: 1714 },
              { variantId: 'medium', name: 'Medium', unitsTwelfths: 4, netCents: 935 },
            ],
          },
          {
            itemId: 'pizza_cheese',
            name: 'Cheese Pizza',
            specialty: false,
            unitsTwelfths: 8,
            unitShareBps: 1667,
            netCents: 1869,
            shareBps: 1394,
            sizes: [{ variantId: 'medium', name: 'Medium', unitsTwelfths: 8, netCents: 1869 }],
          },
        ]
      : [],
    ingredients: sold
      ? [
          {
            modifierId: 'pepperoni',
            name: 'Pepperoni',
            timesTwelfths: 34,
            recipeTwelfths: 10,
            addedTwelfths: 24,
            extraTwelfths: 24,
            lightTwelfths: 0,
            removedTwelfths: 0,
          },
          {
            modifierId: 'pineapple',
            name: 'Pineapple',
            timesTwelfths: 10,
            recipeTwelfths: 4,
            addedTwelfths: 6,
            extraTwelfths: 0,
            lightTwelfths: 6,
            removedTwelfths: 0,
          },
          {
            modifierId: 'white_onion',
            name: 'White Onion',
            timesTwelfths: 6,
            recipeTwelfths: 6,
            addedTwelfths: 0,
            extraTwelfths: 0,
            lightTwelfths: 0,
            removedTwelfths: 24,
          },
        ]
      : [],
    items: sold
      ? [
          {
            itemId: 'pizza_combination',
            itemName: 'Combination',
            variantId: 'large',
            variantName: 'Large',
            quantity: 2,
            grossCents: 7478,
            discountCents: 300,
            netCents: 7178,
            shareBps: 4863,
            unitShareBps: 2500,
          },
          {
            itemId: 'soda_2l',
            itemName: '2 Liter Soda',
            variantId: 'regular',
            variantName: 'Regular',
            quantity: 5,
            grossCents: 2495,
            discountCents: 0,
            netCents: 2495,
            shareBps: 1690,
            unitShareBps: 6250,
          },
          {
            itemId: 'breadsticks',
            itemName: 'Bread Sticks',
            variantId: 'regular',
            variantName: 'Regular',
            quantity: 1,
            grossCents: 849,
            discountCents: 0,
            netCents: 849,
            shareBps: 575,
            unitShareBps: 1250,
          },
        ]
      : [],
    // w53: every order at dinner; the $3.00 manual discount on the counter order.
    dayparts: (['EARLY', 'LUNCH', 'AFTERNOON', 'DINNER', 'LATE'] as const).map((daypart, i) => {
      const at = daypart === 'DINNER' && sold;
      return {
        daypart,
        startsAt: ['04:00', '11:00', '14:00', '17:00', '21:00'][i] ?? '',
        endsAt: ['11:00', '14:00', '17:00', '21:00', '04:00'][i] ?? '',
        orders: at ? orders : 0,
        netCents: at ? 14759 : 0,
        shareBps: at ? 10_000 : 0,
        averageCents: at ? 4920 : 0,
      };
    }),
    coupons: sold
      ? [
          {
            kind: 'MANUAL',
            label: 'Manual discount (regular)',
            uses: 1,
            orders: 1,
            discountCents: 300,
            netCents: 8027,
            averageCents: 8027,
            averageWithoutCents: 3366,
          },
        ]
      : [],
  };
}

function withSummary(
  opts: { orders?: number; before?: number; status?: number; who?: typeof MANAGER } = {},
) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: opts.who ?? MANAGER })
    .on('GET', '/v1/reports/sales', { status: 404, body: { error: { code: 'NOT_FOUND' } } })
    .on('GET', '/v1/reports/summary', (call) => {
      if (opts.status !== undefined && opts.status !== 200)
        return envelope(opts.status, 'BROKEN', 'The hub broke');
      const q = new URL(call.url, 'http://hub').searchParams;
      return {
        status: 200,
        body: summary(q.get('from') ?? '', q.get('to') ?? '', opts.orders, opts.before),
      };
    });
}

/** The Overview tab, where the summary's figures are. */
async function openSummary() {
  const page = await screen.findByRole('region', { name: 'Sales reports' });
  return { page, summary: await within(page).findByRole('region', { name: 'Business summary' }) };
}

/** A tab's panel, once its first table (named) has arrived from the hub. */
async function openPart(tab: string, ready: string) {
  const page = await openReportTab(tab);
  await within(page).findByRole('region', { name: ready });
  return { page, section: within(page).getByRole('tabpanel') };
}

const texts = (rows: HTMLElement[]) =>
  rows.map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent.trim()));

describe('business summary (wave 16)', () => {
  it('opens on the Overview with the summary for today and asks for nothing else', async () => {
    withSummary().install();
    renderApp();
    const { page, summary: section } = await openSummary();
    const today = businessDate(new Date());
    expect(hub.calls.filter((c) => c.url.startsWith('/v1/reports/')).map((c) => c.url)).toEqual([
      `/v1/reports/summary?from=${today}&to=${today}`,
      `/v1/reports/overview?from=${today}&to=${today}`,
    ]);
    expect(within(page).getAllByRole('region')[0]).toBe(section);
  });

  it('puts the summary tables first on the Sales tab, before the trends, first in the jump links', async () => {
    withSummary().install();
    renderApp();
    const { page, section } = await openPart('Sales', 'Sales by channel');
    const channels = within(section).getByRole('region', { name: 'Sales by channel' });
    expect(within(page).getAllByRole('region')[0]).toBe(channels);
    // Before the trends too (here the hub has none to give, so their message stands in).
    const trends = await within(page).findByText(/Could not load trends/);
    expect(channels.compareDocumentPosition(trends) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const jump = await within(page).findByRole('navigation', { name: 'Jump to a report' });
    expect(within(jump).getAllByRole('link')[0]?.textContent).toBe('Sales by channel');
  });

  it("shows the day's sales, each against the day before in money and percent", async () => {
    withSummary().install();
    renderApp();
    const { summary: section } = await openSummary();
    const figures = within(section).getByLabelText("The day's sales");
    const figure = (label: string) => {
      const dt = within(figures).getByText(label);
      return dt.parentElement?.textContent ?? '';
    };
    expect(
      within(figures)
        .getAllByRole('term')
        .map((t) => t.textContent),
    ).toEqual([
      'Net sales',
      'Gross sales',
      'Discounts',
      'Tax',
      'Delivery fees',
      'Orders',
      'Average ticket',
      'Items per order',
    ]);
    // 147.59 against 33.48: up 114.11, 340.8%.
    expect(figure('Net sales')).toContain('$147.59');
    expect(figure('Net sales')).toContain('+340.8%');
    expect(figure('Net sales')).toContain('+$114.11 against $33.48 the day before');
    expect(figure('Orders')).toContain('+1 against 2 the day before');
    expect(figure('Average ticket')).toContain('$49.20');
    expect(figure('Items per order')).toContain('2.00');
    expect(figure('Items per order')).toContain('+1.00 against 1.00 the day before');
    // Nothing given the day before: no percent to show.
    expect(figure('Delivery fees')).toContain('$3.00');
    expect(figure('Delivery fees')).toContain('+$3.00 against $0.00 the day before');
    expect(within(section).queryByText('No earlier sales to compare.')).toBeNull();
  });

  it('says when there are no earlier sales to compare', async () => {
    withSummary({ before: 0 }).install();
    renderApp();
    const { summary: section } = await openSummary();
    expect(within(section).getByText('No earlier sales to compare.')).toBeTruthy();
    const figures = within(section).getByLabelText("The day's sales");
    expect(figures.textContent).not.toContain('against');
  });

  it('breaks sales down by channel and by order type', async () => {
    withSummary().install();
    renderApp();
    const { section } = await openPart('Sales', 'Sales by channel');
    const channels = within(section).getByRole('region', { name: 'Sales by channel' });
    expect(texts(within(channels).getAllByRole('row'))).toEqual([
      ['Channel', 'Orders', 'Net sales', 'Share', 'Average ticket'],
      ['Counter', '1', '$80.27', '54.4%', '$80.27'],
      ['Phone', '1', '$39.28', '26.6%', '$39.28'],
      ['Web', '1', '$28.04', '19.0%', '$28.04'],
      ['AI phone', '0', '$0.00', '0.0%', '—'],
      // The hub's own totals: its orders, net sales and average ticket.
      ['Total', '3', '$147.59', '100.0%', '$49.20'],
    ]);
    const types = within(section).getByRole('region', { name: 'Sales by order type' });
    expect(texts(within(types).getAllByRole('row')).map((r) => r.slice(0, 2))).toEqual([
      ['Order type', 'Orders'],
      ['Pickup', '2'],
      ['Delivery', '1'],
      ['Dine-in', '0'],
      ['Total', '3'],
    ]);
  });

  it('shows the menu mix by group, by pizza with halves counted as half, and every topping', async () => {
    withSummary().install();
    renderApp();
    const { section } = await openPart('Menu', 'Menu groups');
    const groups = within(section).getByRole('region', { name: 'Menu groups' });
    expect(texts(within(groups).getAllByRole('row')).slice(0, 2)).toEqual([
      ['Menu group', 'Units', 'Share of units', 'Net sales', 'Share of sales'],
      ['Specialty Pizzas', '2', '33.3%', '$71.78', '48.6%'],
    ]);
    const pizzas = within(section).getByRole('region', { name: 'Pizzas' });
    expect(texts(within(pizzas).getAllByRole('row'))).toEqual([
      [
        'Pizza',
        'Kind',
        'Pizzas',
        'Share of pizzas',
        'Net sales',
        'Share of pizza sales',
        'By size',
      ],
      ['Combination', 'Specialty', '2.5', '62.5%', '$88.93', '66.3%', 'Large 2.5'],
      ['Hawaiian', 'Specialty', '0.83', '20.8%', '$26.49', '19.8%', 'Large 0.5 · Medium 0.33'],
      ['Cheese Pizza', 'Build your own', '0.67', '16.7%', '$18.69', '13.9%', 'Medium 0.67'],
    ]);
    const toppings = within(section).getByRole('region', { name: 'Toppings' });
    expect(texts(within(toppings).getAllByRole('row'))).toEqual([
      ['Topping', 'Times', 'In a recipe', 'Added by the customer', 'Extra', 'Light', 'Removed'],
      ['Pepperoni', '2.83', '0.83', '2', '2', '—', '—'],
      ['Pineapple', '0.83', '0.33', '0.5', '—', '0.5', '—'],
      ['White Onion', '0.5', '0.5', '—', '—', '—', '2'],
    ]);
  });

  it('lists every item and size, sortable by units or by net sales', async () => {
    withSummary().install();
    renderApp();
    const { section } = await openPart('Menu', 'Items');
    const items = within(section).getByRole('region', { name: 'Items' });
    const names = () =>
      texts(within(items).getAllByRole('row'))
        .slice(1)
        .map((r) => r[0]);
    expect(names()).toEqual(['Combination', '2 Liter Soda', 'Bread Sticks']);
    expect(texts(within(items).getAllByRole('row')).slice(0, 2)).toEqual([
      ['Item', 'Size', 'Units', 'Share of units', 'Net sales', 'Share of sales'],
      ['Combination', 'Large', '2', '25.0%', '$71.78', '48.6%'],
    ]);
    const net = within(items).getByRole('columnheader', { name: 'Net sales' });
    expect(net.getAttribute('aria-sort')).toBe('descending');
    fireEvent.click(within(items).getByRole('button', { name: 'Units' }));
    expect(names()).toEqual(['2 Liter Soda', 'Combination', 'Bread Sticks']);
    expect(
      within(items).getByRole('columnheader', { name: 'Units' }).getAttribute('aria-sort'),
    ).toBe('descending');
    expect(net.getAttribute('aria-sort')).toBe('none');
    fireEvent.click(within(items).getByRole('button', { name: 'Net sales' }));
    expect(names()).toEqual(['Combination', '2 Liter Soda', 'Bread Sticks']);
  });

  it('downloads each table as CSV through the hub', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:summary');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    withSummary()
      .on('GET', '/v1/reports/summary/specialties.csv', { status: 200, body: 'Pizza\r\n' })
      .on('GET', '/v1/reports/summary/ingredients.csv', envelope(503, 'X', 'The hub is busy'))
      .install();
    renderApp();
    const sales = await openPart('Sales', 'Sales by channel');
    const today = businessDate(new Date());
    const csvButtons = (within_: HTMLElement) =>
      within(within_)
        .getAllByRole('button', { name: /^Download .* as CSV$/ })
        .map((b) => b.getAttribute('aria-label'));
    expect(csvButtons(sales.section)).toEqual([
      'Download Sales by channel as CSV',
      'Download Sales by order type as CSV',
      'Download Parts of the day as CSV',
      'Download Coupons and discounts as CSV',
    ]);
    const { section } = await openPart('Menu', 'Menu groups');
    expect(csvButtons(section)).toEqual([
      'Download Menu groups as CSV',
      'Download Pizzas as CSV',
      'Download Toppings as CSV',
      'Download Items as CSV',
    ]);
    fireEvent.click(within(section).getByRole('button', { name: 'Download Pizzas as CSV' }));
    await waitFor(() => {
      expect(saved).toEqual([`specialties-${today}-to-${today}.csv`]);
    });
    const call = hub.calls.find((c) => c.url.startsWith('/v1/reports/summary/specialties.csv'));
    expect(call?.url).toBe(`/v1/reports/summary/specialties.csv?from=${today}&to=${today}`);
    expect(call?.headers['accept']).toBe('text/csv');
    const toppings = within(section).getByRole('region', { name: 'Toppings' });
    fireEvent.click(within(toppings).getByRole('button', { name: 'Download Toppings as CSV' }));
    expect((await within(toppings).findByRole('alert')).textContent).toMatch(
      /Could not download: .*busy/,
    );
    expect(saved).toHaveLength(1);
  });

  it('shows the parts of the day and each coupon or discount (w53)', async () => {
    withSummary().install();
    renderApp();
    const { section } = await openPart('Sales', 'Parts of the day');
    const parts = within(section).getByRole('region', { name: 'Parts of the day' });
    // Before lunch is left out when nothing sold then; late runs to close.
    expect(texts(within(parts).getAllByRole('row'))).toEqual([
      ['Part of the day', 'Hours', 'Orders', 'Net sales', 'Share', 'Average ticket'],
      ['Lunch', '11 AM to 2 PM', '0', '$0.00', '0.0%', '—'],
      ['Afternoon', '2 PM to 5 PM', '0', '$0.00', '0.0%', '—'],
      ['Dinner', '5 PM to 9 PM', '3', '$147.59', '100.0%', '$49.20'],
      ['Late', '9 PM to close', '0', '$0.00', '0.0%', '—'],
      ['Total', '', '3', '$147.59', '100.0%', '$49.20'],
    ]);
    const coupons = within(section).getByRole('region', { name: 'Coupons and discounts' });
    expect(texts(within(coupons).getAllByRole('row'))).toEqual([
      [
        'Coupon or discount',
        'Kind',
        'Times used',
        'Discount given',
        'Sales with it',
        'Average with it',
        'Average without',
      ],
      ['Manual discount (regular)', 'Manual', '1', '$3.00', '$80.27', '$80.27', '$33.66'],
    ]);
  });

  it('says under each share column that shares are rounded (w53)', async () => {
    withSummary().install();
    renderApp();
    const sales = await openPart('Sales', 'Sales by channel');
    const note = 'Shares are rounded, so they may not add up to exactly 100%.';
    for (const name of ['Sales by channel', 'Sales by order type', 'Parts of the day'])
      expect(within(sales.section).getByRole('region', { name }).textContent, name).toContain(note);
    expect(
      within(sales.section).getByRole('region', { name: 'Coupons and discounts' }).textContent,
    ).not.toContain(note);
    const { section } = await openPart('Menu', 'Menu groups');
    for (const name of ['Menu groups', 'Pizzas', 'Items'])
      expect(within(section).getByRole('region', { name }).textContent, name).toContain(note);
    expect(within(section).getByRole('region', { name: 'Toppings' }).textContent).not.toContain(
      note,
    );
  });

  it('shows the figures but no tables for dates without sales', async () => {
    withSummary({ orders: 0 }).install();
    renderApp();
    const { summary: section } = await openSummary();
    expect(within(section).getByText('Nothing sold on these dates yet.')).toBeTruthy();
    expect(within(section).getByLabelText("The day's sales").textContent).toContain('$0.00');
    expect(within(section).queryByRole('table')).toBeNull();
  });

  it('asks again for the dates chosen', async () => {
    withSummary().install();
    renderApp();
    const { page } = await openSummary();
    fireEvent.click(within(page).getByRole('button', { name: 'Last 7 days' }));
    const today = businessDate(new Date());
    await waitFor(() => {
      expect(
        hub.calls.some(
          (c) => c.url === `/v1/reports/summary?from=${addDays(today, -6)}&to=${today}`,
        ),
      ).toBe(true);
    });
    const section = await within(page).findByRole('region', { name: 'Business summary' });
    expect(
      await within(section).findByText(/Each figure is compared with the 7 days before\./),
    ).toBeTruthy();
  });

  it('is left out for someone the hub does not let see it, and says when it failed', async () => {
    withSummary({ status: 403 }).install();
    const first = renderApp();
    const page = await screen.findByRole('region', { name: 'Sales reports' });
    await waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/summary?'))).toBe(true);
    });
    await waitFor(() => {
      expect(within(page).queryByText('Loading the business summary…')).toBeNull();
    });
    expect(within(page).queryByRole('region', { name: 'Business summary' })).toBeNull();
    expect(within(page).queryByText(/Could not load the business summary/)).toBeNull();
    first.unmount();

    hub = new FakeHub();
    withSummary({ status: 500 }).install();
    renderApp();
    const again = await screen.findByRole('region', { name: 'Sales reports' });
    expect(await within(again).findByText(/Could not load the business summary/)).toBeTruthy();
  });

  it('is not offered to staff who may not read reports', async () => {
    withSummary({ who: PRINCIPAL }).install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Reports')).toBeNull();
    expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/summary'))).toBe(false);
  });
});
