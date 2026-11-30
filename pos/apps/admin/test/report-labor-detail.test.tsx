import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReportsTab } from '../src/components/ReportsTab';
import { tabsFor } from '../src/components/reports/tabs';
import { FakeHub, envelope } from './fake-hub';
import { MANAGER, OWNER, withEveryReport } from './report-fixtures';
import { SUNDAY, setAddress } from './report-render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress('tab=labor&from=2026-11-23&to=2026-11-29');
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

/** The Reports view with the rights a person has: pay rates (owner), time clock (manager). */
function show(rights: { labor: boolean; time: boolean }, strict = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = (
    <QueryClientProvider client={client}>
      <ReportsTab now={SUNDAY} showLabor={rights.labor} showTime={rights.time} />
    </QueryClientProvider>
  );
  return render(strict ? <StrictMode>{view}</StrictMode> : view);
}

const calls = (prefix: string) => hub.calls.filter((c) => c.url.startsWith(prefix));
const rowWith = (table: HTMLElement, text: string) => {
  const found = within(table)
    .getAllByRole('row')
    .find((r) => r.textContent.includes(text));
  if (found === undefined) throw new Error(`No row with ${text}`);
  return found;
};

describe('Labor tab: who sees what', () => {
  it('shows hourly labor to the owner, with the schedule, overtime and edits', async () => {
    withEveryReport(hub, OWNER).install();
    show({ labor: true, time: true });
    expect(await screen.findByRole('region', { name: 'Labor against sales by hour' })).toBeTruthy();
    for (const name of ['Scheduled against worked', 'This week’s overtime', 'Time-punch edits']) {
      expect(await screen.findByRole('region', { name })).toBeTruthy();
    }
    // The daily table comes first, then the hourly chart.
    const names = screen.getAllByRole('region').map((r) => r.getAttribute('aria-labelledby'));
    expect(names.indexOf('reports-labor')).toBeLessThan(names.indexOf('reports-labor-hourly'));
    expect(calls('/v1/reports/labor/hourly')).toHaveLength(1);
  });

  it('gives a manager the schedule, overtime and edits, and no hourly labor or pay', async () => {
    withEveryReport(hub, MANAGER).install();
    show({ labor: false, time: true });
    expect(await screen.findByRole('region', { name: 'Scheduled against worked' })).toBeTruthy();
    expect(await screen.findByRole('region', { name: 'This week’s overtime' })).toBeTruthy();
    expect(await screen.findByRole('region', { name: 'Time-punch edits' })).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Labor against sales by hour' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Labor' })).toBeNull();
    expect(calls('/v1/reports/labor/hourly')).toHaveLength(0);
    expect(calls('/v1/reports/labor?')).toHaveLength(0);
  });

  it('hides the tab only when neither right is held', () => {
    const labels = (a: Parameters<typeof tabsFor>[0]) => tabsFor(a).map((t) => t.label);
    expect(labels({ labor: false, customers: false })).not.toContain('Labor');
    expect(labels({ labor: false, customers: false, time: false })).not.toContain('Labor');
    expect(labels({ labor: false, customers: false, time: true })).toContain('Labor');
    expect(labels({ labor: true, customers: false })).toContain('Labor');
    // The customer right is still its own.
    expect(labels({ labor: false, customers: false, time: true })).not.toContain('Customers');
  });

  it('lists the Labor tab for a manager with the time-clock right and not without it', async () => {
    withEveryReport(hub, MANAGER).install();
    setAddress('');
    const first = show({ labor: false, time: true });
    expect(await screen.findByRole('tab', { name: 'Labor' })).toBeTruthy();
    first.unmount();
    show({ labor: false, time: false });
    await screen.findByRole('tab', { name: 'Overview' });
    expect(screen.queryByRole('tab', { name: 'Labor' })).toBeNull();
  });
});

describe('Labor against sales by hour', () => {
  async function open() {
    withEveryReport(hub, OWNER).install();
    show({ labor: true, time: false });
    const region = await screen.findByRole('region', { name: 'Labor against sales by hour' });
    const table = await within(region).findByRole('table', { name: 'Labor against sales by hour' });
    return { region, table };
  }

  it('draws the columns, the target line text and 24 hourly rows with every field', async () => {
    const { region, table } = await open();
    expect(within(region).getByText('Target 26%')).toBeTruthy();
    expect(within(region).getByRole('group', { name: /Net sales and labor by hour/ })).toBeTruthy();
    expect(within(table).getAllByRole('row')).toHaveLength(1 + 24 + 1);
    expect(
      within(table).getByRole('columnheader', { name: /Labor % \(target 26%\)/ }),
    ).toBeTruthy();
    // 11 AM: 2:00 worked, $30.00 labor, $200.00 net, 8 orders, 15.0 %, $100.00, 4.00, $3.75.
    expect(rowWith(table, '11 AM–12 PM').textContent).toBe(
      '11 AM–12 PM2:00$30.00$200.00' + '815.0%$100.004.00$3.75',
    );
    // Total: 6:00, $99.00, $350.00, 14 orders, 28.3 %, $58.33, 2.33, $7.07.
    const total = rowWith(table, 'Total').textContent;
    expect(total.startsWith('Total6:00$99.00$350.0014')).toBe(true);
    expect(total).toContain('28.3%');
    expect(total).toContain('$58.33');
    expect(total).toContain('2.33');
    expect(total).toContain('$7.07');
  });

  it('says "Above target" in words for an hour over the line, and only for that hour', async () => {
    const { table } = await open();
    expect(rowWith(table, '6 PM–7 PM').textContent).toContain('43.2%');
    expect(rowWith(table, '6 PM–7 PM').textContent).toContain('Above target');
    expect(rowWith(table, '11 AM–12 PM').textContent).not.toContain('Above target');
    // The whole day, 28.3 %, is over 26 % too.
    expect(rowWith(table, 'Total').textContent).toContain('Above target');
    expect(within(table).getAllByText(/Above target/)).toHaveLength(2);
  });

  it('shows a dash where a ratio has nothing to divide by', async () => {
    const { table } = await open();
    // 3 PM: an hour worked, no sales: no labor %, no cost per order; 0 per hour is real.
    expect(rowWith(table, '3 PM–4 PM').textContent).toBe('3 PM–4 PM1:00$15.00$0.000—$0.000.00—');
    // An hour nobody worked and nobody ordered: dashes, never zero ratios.
    expect(rowWith(table, '5 AM–6 AM').textContent).toBe('5 AM–6 AM0:00$0.00$0.000————');
  });

  it('writes the notes as status lines and the rule under an (i)', async () => {
    const { region } = await open();
    const notes = within(region)
      .getAllByRole('status')
      .map((s) => s.textContent);
    expect(notes.some((t) => /1 order .*\$25\.00.* no record of when they were sent/.test(t))).toBe(
      true,
    );
    expect(notes.some((t) => t.includes('No pay rate for Zed'))).toBe(true);
    expect(notes.some((t) => t.includes('Still clocked in: Ana since'))).toBe(true);
    expect(within(region).queryByText(/spread over the day/)).toBeNull();
    fireEvent.click(
      within(region).getByRole('button', {
        name: 'What how overtime is placed in the hours means',
      }),
    );
    expect(within(region).getByRole('tooltip').textContent).toMatch(
      /spread over the day’s worked hours/,
    );
    expect(
      within(region).getByText('Not included: tips, payroll taxes and benefits.'),
    ).toBeTruthy();
  });

  it('asks for 15-minute rows when toggled, and for hours again when toggled back', async () => {
    const { region } = await open();
    expect(calls('/v1/reports/labor/hourly')[0]?.url).toBe(
      '/v1/reports/labor/hourly?from=2026-11-23&to=2026-11-29&step=60',
    );
    const quarter = within(region).getByRole('button', { name: 'By 15 minutes' });
    fireEvent.click(quarter);
    await waitFor(() => {
      expect(quarter.getAttribute('aria-pressed')).toBe('true');
    });
    const table = await within(region).findByRole('table', { name: 'Labor against sales by hour' });
    await waitFor(() => {
      expect(within(table).getAllByRole('row')).toHaveLength(1 + 96 + 1);
    });
    expect(within(table).getByRole('columnheader', { name: 'Quarter hour' })).toBeTruthy();
    expect(rowWith(table, '6 PM–6:15 PM').textContent).toContain('Above target');
    expect(calls('/v1/reports/labor/hourly').map((c) => c.url)).toContain(
      '/v1/reports/labor/hourly?from=2026-11-23&to=2026-11-29&step=15',
    );
    fireEvent.click(within(region).getByRole('button', { name: 'By hour' }));
    await waitFor(() => {
      expect(
        within(region).getByRole('button', { name: 'By hour' }).getAttribute('aria-pressed'),
      ).toBe('true');
    });
  });

  it('says so when the hourly report cannot load, and keeps the rest', async () => {
    withEveryReport(hub, OWNER)
      .on('GET', '/v1/reports/labor/hourly', envelope(503, 'BROKEN', 'The hub broke'))
      .install();
    show({ labor: true, time: false });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Could not load labor by hour/);
    expect(await screen.findByRole('region', { name: 'Labor' })).toBeTruthy();
  });
});

describe('Scheduled against worked, overtime and time-punch edits', () => {
  async function openManager() {
    withEveryReport(hub, MANAGER).install();
    show({ labor: false, time: true });
    const schedule = await screen.findByRole('region', { name: 'Scheduled against worked' });
    await within(schedule).findByRole('table');
    return schedule;
  }

  it('shows planned, worked, difference and the status in words, with day totals', async () => {
    const schedule = await openManager();
    const table = within(schedule).getByRole('table');
    expect(rowWith(table, 'Ana').textContent).toBe('2026-11-23Ana8:007:30−0:30Worked as planned');
    expect(rowWith(table, 'Ben').textContent).toBe('2026-11-23Ben0:004:00+4:00Not on the plan');
    expect(rowWith(table, 'Cy').textContent).toBe('2026-11-23Cy5:000:00−5:00Planned, no clock-in');
    expect(rowWith(table, '2026-11-23Di').textContent).toBe(
      '2026-11-23Di4:000:00−4:00Still to come',
    );
    expect(rowWith(table, '2026-11-23 total').textContent).toBe('2026-11-23 total17:0011:30−5:30');
    expect(rowWith(table, 'All days').textContent).toBe('All days17:0011:30−5:30');
    expect(schedule.textContent).toContain('1 not on the plan, 1 planned with no clock-in.');
  });

  it('shows this week’s hours so far and projected, for today’s week at first', async () => {
    await openManager();
    const overtime = await screen.findByRole('region', { name: 'This week’s overtime' });
    const table = await within(overtime).findByRole('table');
    // 40:00 so far, 8:00 more planned, 48:00 projected with 8:00 of overtime.
    expect(rowWith(table, 'Ana').textContent).toBe('Ana40:0040:000:000:008:0048:0040:008:000:00');
    expect(rowWith(table, 'Ben').textContent).toContain('Ben (clocked in)');
    expect(rowWith(table, 'Total').textContent).toBe(
      'Total50:0050:000:000:008:0058:0050:008:000:00',
    );
    expect(calls('/v1/reports/labor/overtime')[0]?.url).toBe(
      '/v1/reports/labor/overtime?week=2026-11-29',
    );
    // Another week is one date away.
    fireEvent.change(within(overtime).getByLabelText('Week containing'), {
      target: { value: '2026-11-16' },
    });
    await waitFor(() => {
      expect(calls('/v1/reports/labor/overtime').map((c) => c.url)).toContain(
        '/v1/reports/labor/overtime?week=2026-11-16',
      );
    });
  });

  it('lists each edit with when, whose punch, before to after, the manager and the reason', async () => {
    await openManager();
    const edits = await screen.findByRole('region', { name: 'Time-punch edits' });
    const table = await within(edits).findByRole('table');
    const changed = rowWith(table, 'Forgot to clock out').textContent;
    expect(changed).toContain('Ana');
    expect(changed).toContain('Changed');
    expect(changed).toContain('→');
    expect(changed).toContain('1 meal break');
    expect(changed).toContain('Eve');
    const added = rowWith(table, 'Never punched in').textContent;
    expect(added).toContain('Ben');
    expect(added).toContain('Added (forgotten punch)');
    // An added shift has no "before": a dash.
    expect(added).toContain('— → ');
  });

  it('leaves a panel out when the hub refuses it', async () => {
    withEveryReport(hub, MANAGER)
      .on('GET', '/v1/reports/time-edits', envelope(403, 'PERMISSION_DENIED', 'No'))
      .install();
    show({ labor: false, time: true });
    await screen.findByRole('region', { name: 'Scheduled against worked' });
    await waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Time-punch edits' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Labor CSV downloads', () => {
  it('has a CSV button on every table, each asking the hub for its own file', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:labor');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    withEveryReport(hub, OWNER)
      .on('GET', '/v1/reports/labor/hourly/slots.csv', { status: 200, body: 'Start\r\n' })
      .on('GET', '/v1/reports/labor/schedule/people.csv', { status: 200, body: 'Person\r\n' })
      .on('GET', '/v1/reports/labor/schedule/days.csv', { status: 200, body: 'Day\r\n' })
      .on('GET', '/v1/reports/labor/overtime/people.csv', { status: 200, body: 'Person\r\n' })
      .on('GET', '/v1/reports/time-edits/edits.csv', { status: 200, body: 'When\r\n' })
      .install();
    show({ labor: true, time: true });
    await screen.findByRole('region', { name: 'Time-punch edits' });
    const names = screen
      .getAllByRole('button', { name: /^Download .* as CSV$/ })
      .map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual([
      'Download Labor against sales by hour as CSV',
      'Download Scheduled against worked by person as CSV',
      'Download Scheduled against worked by day as CSV',
      'Download This week’s overtime as CSV',
      'Download Time-punch edits as CSV',
    ]);
    for (const name of names) fireEvent.click(screen.getByRole('button', { name: name ?? '' }));
    await waitFor(() => {
      expect(saved).toHaveLength(5);
    });
    expect(saved.sort()).toEqual([
      'labor-hourly-slots-60-2026-11-23-to-2026-11-29.csv',
      'labor-overtime-people-2026-11-29.csv',
      'labor-schedule-days-2026-11-23-to-2026-11-29.csv',
      'labor-schedule-people-2026-11-23-to-2026-11-29.csv',
      'time-edits-edits-2026-11-23-to-2026-11-29.csv',
    ]);
    const urls = hub.calls.map((c) => c.url);
    expect(urls).toContain(
      '/v1/reports/labor/hourly/slots.csv?from=2026-11-23&to=2026-11-29&step=60',
    );
    expect(urls).toContain('/v1/reports/labor/schedule/people.csv?from=2026-11-23&to=2026-11-29');
    expect(urls).toContain('/v1/reports/labor/overtime/people.csv?week=2026-11-29');
    expect(urls).toContain('/v1/reports/time-edits/edits.csv?from=2026-11-23&to=2026-11-29');
  });
});
