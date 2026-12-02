import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { BusinessDayReview, DailyClosePreview, TipsReport } from '@cassidys/contracts';
import { tipsCsv } from '../src/api/tips';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem } from './render';

const DAY = '2026-11-09';
const zero = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };
const preview: DailyClosePreview = {
  status: 'PREVIEW',
  businessDate: DAY,
  timeZone: 'America/Los_Angeles',
  cutoff: '04:00',
  periodStart: '2026-11-09T12:00:00.000Z',
  periodEnd: '2026-11-10T12:00:00.000Z',
  asOf: '2026-11-10T03:00:00.000Z',
  generatedAt: '2026-11-10T03:00:00.000Z',
  totals: {
    earlierOrderChanges: {
      orders: 0,
      netCents: 0,
      taxCents: 0,
      feeCents: 0,
      totalCents: 0,
      voidedOrders: 0,
      voidedCents: 0,
    },
    sales: {
      orders: 0,
      grossCents: 0,
      discountCents: 0,
      netCents: 0,
      taxCents: 0,
      feeCents: 0,
      totalCents: 0,
      averageCents: 0,
      voidedOrders: 0,
      voidedCents: 0,
      byType: [],
    },
    tenders: {
      cash: zero,
      credit: zero,
      online: zero,
      otherCard: { ...zero, tipCents: 1200 },
      testCard: zero,
      customerCredit: zero,
      shopNetCents: 0,
      shopRefundedCents: 0,
      counterCashCents: 0,
      driverCashCents: 0,
    },
    register: { movementCents: 0, bankIssuedCents: 0, handedInCents: 0, cardTipsPaidCents: 900 },
  },
  noSaleCount: 0,
};
const review: BusinessDayReview = {
  report: preview,
  close: null,
  reviewToken: 'a'.repeat(64),
  readiness: {
    ready: true,
    openOrders: 0,
    pendingPayments: 0,
    pendingRefunds: 0,
    unsettledDrivers: 0,
  },
};
const none = {
  cashTipsDeclaredCents: 0,
  cardTipsCents: 0,
  tipsCents: 0,
  cardTipsPaidCents: 0,
  cardTipsOwedCents: 0,
};
/** Ana: cash 800, card 900, paid 200, owed 700. Ben: paid 700 of earlier tips, owed 300. */
const tips: TipsReport = {
  businessDate: DAY,
  timeZone: 'America/Los_Angeles',
  cutoff: '04:00:00',
  periodStart: preview.periodStart,
  periodEnd: preview.periodEnd,
  asOf: preview.asOf,
  generatedAt: preview.generatedAt,
  employees: [
    {
      employeeId: '00000000-0000-4000-8000-00000000000a',
      displayName: 'Ana',
      cashTipsDeclaredCents: 800,
      cardTipsCents: 900,
      tipsCents: 1700,
      cardTipsPaidCents: 200,
      cardTipsOwedCents: 700,
    },
    {
      ...none,
      employeeId: '00000000-0000-4000-8000-00000000000b',
      displayName: 'Ben, Jr.',
      cardTipsPaidCents: 700,
      cardTipsOwedCents: 300,
    },
  ],
  unassignedCardTipsCents: 300,
  totals: {
    cashTipsDeclaredCents: 800,
    cardTipsCents: 900,
    tipsCents: 1700,
    cardTipsPaidCents: 900,
    cardTipsOwedCents: 1000,
  },
};
const tipsUrl = '/v1/reports/tips';
const hub = () =>
  new FakeHub()
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW'] },
    })
    .on('GET', '/v1/business-days/review', { status: 200, body: review });
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});
async function openPanel() {
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  return screen.findByRole('region', { name: 'Tips by employee' });
}

it('writes the CSV exactly: dollars from cents, the total, and unassigned card tips', () => {
  expect(tipsCsv(tips)).toBe(
    'Business date,Employee,Cash tips declared,Card tips,Total tips,Card tips paid out,Card tips still owed\r\n' +
      '2026-11-09,Ana,8.00,9.00,17.00,2.00,7.00\r\n' +
      '2026-11-09,"Ben, Jr.",0.00,0.00,0.00,7.00,3.00\r\n' +
      '2026-11-09,Total,8.00,9.00,17.00,9.00,10.00\r\n' +
      '2026-11-09,Not yet given to a driver,,3.00,3.00,,\r\n',
  );
  // A name typed as a formula stays text in a spreadsheet.
  const [ana] = tips.employees;
  if (ana === undefined) throw new Error('Missing fixture');
  expect(
    tipsCsv({
      ...tips,
      employees: [{ ...ana, displayName: '=HYPERLINK("x")' }],
      unassignedCardTipsCents: 0,
    }).split('\r\n')[1],
  ).toBe(`2026-11-09,"'=HYPERLINK(""x"")",8.00,9.00,17.00,2.00,7.00`);
});

it('shows each employee and the total for the day the close shows, and downloads the same numbers', async () => {
  const server = hub().on('GET', tipsUrl, { status: 200, body: tips });
  server.install();
  const blobs: Blob[] = [],
    saved: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    blobs.push(blob as Blob);
    return 'blob:tips';
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  const panel = await openPanel();
  const table = await within(panel).findByRole('table', { name: 'Tips by employee' });
  expect(within(table).getByRole('row', { name: /Ana/ }).textContent).toBe(
    'Ana$8.00$9.00$17.00$2.00$7.00',
  );
  expect(within(table).getByRole('row', { name: /Ben/ }).textContent).toBe(
    'Ben, Jr.$0.00$0.00$0.00$7.00$3.00',
  );
  expect(within(table).getByRole('row', { name: /^Total \$/ }).textContent).toBe(
    'Total$8.00$9.00$17.00$9.00$10.00',
  );
  expect(within(panel).getByText(/not yet given to a driver: \$3\.00/)).toBeTruthy();
  expect(within(panel).getByText(/not recorded here/)).toBeTruthy();
  expect(server.calls.find((c) => c.url.startsWith(tipsUrl))?.url).toBe(`${tipsUrl}?date=${DAY}`);
  fireEvent.click(within(panel).getByRole('button', { name: 'Download CSV' }));
  await waitFor(() => {
    expect(saved).toEqual([`tips-${DAY}.csv`]);
  });
  expect(blobs).toHaveLength(1);
  expect(await blobs[0]?.text()).toBe(tipsCsv(tips));
  // Read-only: the panel never sends anything to the hub.
  expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
});

it('says when no tips were recorded', async () => {
  hub()
    .on('GET', tipsUrl, {
      status: 200,
      body: { ...tips, employees: [], unassignedCardTipsCents: 0, totals: none },
    })
    .install();
  const panel = await openPanel();
  expect(await within(panel).findByText(`No tips recorded for ${DAY}.`)).toBeTruthy();
});

it('reports a tips failure without hiding the day or raising an alert over it', async () => {
  let answers = 0;
  hub()
    .on('GET', tipsUrl, () =>
      ++answers === 1
        ? envelope(409, 'TIPS_CARD_TIPS', 'Card tips disagree with the daily close; tips not shown')
        : { status: 200, body: tips },
    )
    .install();
  const panel = await openPanel();
  expect((await within(panel).findByRole('status')).textContent).toContain(
    'Card tips disagree with the daily close',
  );
  expect(screen.getByRole('table', { name: 'Payments recorded' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(within(panel).getByRole('button', { name: 'Download CSV' })).toHaveProperty(
    'disabled',
    true,
  );
  fireEvent.click(within(panel).getByRole('button', { name: 'Try again' }));
  expect(await within(panel).findByRole('table', { name: 'Tips by employee' })).toBeTruthy();
});
