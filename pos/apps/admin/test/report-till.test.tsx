import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { TillReportSchema, type TillReport } from '@cassidys/contracts';
import { FakeHub, envelope } from './fake-hub';
import { MANAGER, withEveryReport } from './report-fixtures';
import { renderReports, setAddress } from './report-render';

/**
 * RPT-S4 (owner, 2026-12-01): the till on the Money & exports tab, read only. The week of
 * Mon 23 to Sun 29 Nov 2026, worked by hand (difference = closing − opening, from the hub):
 * - Mon: $200.00 in, $215.50 left: +$15.50 (closed);
 * - Tue: $215.50 in, $200.00 left: −$15.50 (closed);
 * - Wed, Thu: nothing typed;
 * - Fri: $200.00 in, no closing yet: no difference;
 * - Sat: $200.00 in, $192.75 left: −$7.25;
 * - Sun: nothing typed.
 * Total difference of the days with both: 15.50 − 15.50 − 7.25 = −$7.25.
 */
const FROM = '2026-11-23';
const TO = '2026-11-29';

const day = (
  businessDate: string,
  openingCents: number | null,
  closingCents: number | null,
  differenceCents: number | null,
  updatedByName: string,
  closed: boolean,
) => ({
  businessDate,
  openingCents,
  closingCents,
  differenceCents,
  updatedAt: `${businessDate}T23:00:00.000Z`,
  updatedByName,
  closed,
});

function week(overrides: Partial<TillReport> = {}): TillReport {
  return TillReportSchema.parse({
    from: FROM,
    to: TO,
    generatedAt: '2026-11-30T12:00:00.000Z',
    days: [
      day('2026-11-23', 20000, 21550, 1550, 'Ana', true),
      day('2026-11-24', 21550, 20000, -1550, 'Eve', true),
      day('2026-11-27', 20000, null, null, 'Ana', false),
      day('2026-11-28', 20000, 19275, -725, 'Ana', false),
    ],
    missing: ['2026-11-25', '2026-11-26', '2026-11-29'],
    differenceCents: -725,
    ...overrides,
  });
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress(`tab=money&from=${FROM}&to=${TO}`);
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const rows = (table: HTMLElement) =>
  [...table.querySelectorAll('tr')].map((r) =>
    [...r.querySelectorAll('th, td')].map((c) => c.textContent.trim()),
  );

function withTill(answer: { status: number; body?: unknown } = { status: 200, body: week() }) {
  return withEveryReport(hub, MANAGER).on('GET', '/v1/reports/till', answer);
}

describe('the till (RPT-S4)', () => {
  it('lists each day with its tills, the signed difference, who saved it and whether it is closed', async () => {
    withTill().install();
    renderReports();
    const till = await screen.findByRole('region', { name: 'Till' });
    expect(hub.calls.filter((c) => c.url.startsWith('/v1/reports/till')).map((c) => c.url)).toEqual(
      [`/v1/reports/till?from=${FROM}&to=${TO}`],
    );
    expect(rows(within(till).getByRole('table'))).toEqual([
      ['Day', 'Opening till', 'Closing till', 'Difference', 'Saved by', 'Day closed'],
      ['Mon 23 Nov 2026', '$200.00', '$215.50', '+$15.50', 'Ana', 'Yes'],
      ['Tue 24 Nov 2026', '$215.50', '$200.00', '−$15.50', 'Eve', 'Yes'],
      // Not counted at night yet: no difference.
      ['Fri 27 Nov 2026', '$200.00', '—', '—', 'Ana', 'Not yet'],
      ['Sat 28 Nov 2026', '$200.00', '$192.75', '−$7.25', 'Ana', 'Not yet'],
      // The hub's own total.
      ['Total difference', '−$7.25', ''],
    ]);
    // Days in a row are one run.
    expect(within(till).getByRole('note').textContent).toBe(
      'No till recorded (3 days): Wed 25 Nov – Thu 26 Nov 2026, Sun 29 Nov 2026',
    );
    // Read only: the till is typed on Daily close.
    expect(within(till).queryByRole('textbox')).toBeNull();
    expect(within(till).queryByRole('spinbutton')).toBeNull();
    expect(till.textContent).toContain('Daily close');
  });

  it('shows a positive total with its plus, and one missing day', async () => {
    withTill({
      status: 200,
      body: week({
        to: '2026-11-24',
        days: [
          day('2026-11-23', 20000, 21550, 1550, 'Ana', true),
          day('2026-11-24', 21550, 21550, 0, 'Eve', false),
        ],
        missing: [],
        differenceCents: 1550,
      }),
    }).install();
    renderReports();
    const till = await screen.findByRole('region', { name: 'Till' });
    const table = rows(within(till).getByRole('table'));
    expect(table[2]?.[3]).toBe('$0.00');
    expect(table.at(-1)).toEqual(['Total difference', '+$15.50', '']);
    expect(within(till).queryByRole('note')).toBeNull();
  });

  it('says when no till was recorded at all', async () => {
    withTill({
      status: 200,
      body: week({ days: [], missing: ['2026-11-29'], differenceCents: 0 }),
    }).install();
    renderReports();
    const till = await screen.findByRole('region', { name: 'Till' });
    expect(within(till).getByText('No till recorded on these dates.')).toBeTruthy();
    expect(within(till).queryByRole('table')).toBeNull();
    expect(within(till).getByRole('note').textContent).toBe(
      'No till recorded (1 day): Sun 29 Nov 2026',
    );
  });

  it('comes after the exports', async () => {
    withTill().install();
    renderReports();
    const till = await screen.findByRole('region', { name: 'Till' });
    const journal = await screen.findByRole('region', { name: 'For your bookkeeper' });
    expect(journal.compareDocumentPosition(till) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('is left out for someone the hub refuses, and says when it failed', async () => {
    withTill(envelope(403, 'FORBIDDEN', 'Not allowed')).install();
    const first = renderReports();
    await screen.findByRole('region', { name: 'For ProfitPlus' });
    await waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/till?'))).toBe(true);
      expect(screen.queryByText('Loading the till…')).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Till' })).toBeNull();
    expect(screen.queryByText(/Could not load the till/)).toBeNull();
    first.unmount();

    hub = new FakeHub();
    let broken = true;
    withTill()
      .on('GET', '/v1/reports/till', () =>
        broken ? envelope(500, 'BROKEN', 'The hub broke') : { status: 200, body: week() },
      )
      .install();
    renderReports();
    const alert = await screen.findByText(/Could not load the till/);
    broken = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Till' })).toBeTruthy();
  });
});
