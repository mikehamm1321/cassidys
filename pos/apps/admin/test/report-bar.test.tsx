import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  describeRange,
  lastMonth,
  lastWeek,
  presetsFor,
  thisMonth,
} from '../src/components/reports/dates';
import { FakeHub } from './fake-hub';
import { OWNER, withEveryReport } from './report-fixtures';
import { renderReports, setAddress } from './report-render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress('');
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

describe('the quick ranges, from a fixed clock', () => {
  it('names the ranges for a Sunday (2026-11-29): last week is the Monday to Sunday before this one', () => {
    // 2026-11-29 is a Sunday, so this week began Monday 23 Nov and last week was 16 to 22 Nov.
    expect(
      Object.fromEntries(presetsFor('2026-11-29').map((p) => [p.label, [p.from, p.to]])),
    ).toEqual({
      Today: ['2026-11-29', '2026-11-29'],
      Yesterday: ['2026-11-28', '2026-11-28'],
      'Last 7 days': ['2026-11-23', '2026-11-29'],
      'Last week': ['2026-11-16', '2026-11-22'],
      'This month': ['2026-11-01', '2026-11-29'],
      'Last month': ['2026-10-01', '2026-10-31'],
    });
  });

  it('puts a Monday at the start of this week, so last week is the seven days before it', () => {
    expect(lastWeek('2026-11-23')).toEqual({ from: '2026-11-16', to: '2026-11-22' });
    // A Saturday, a Wednesday: the same week.
    expect(lastWeek('2026-11-28')).toEqual({ from: '2026-11-16', to: '2026-11-22' });
    expect(lastWeek('2026-11-25')).toEqual({ from: '2026-11-16', to: '2026-11-22' });
  });

  it('crosses the month edge: Sunday 1 March 2026 looks back to a 28-day February', () => {
    expect(lastMonth('2026-03-01')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(thisMonth('2026-03-01')).toEqual({ from: '2026-03-01', to: '2026-03-01' });
    // 1 March is a Sunday: this week began Monday 23 Feb, so last week is 16 to 22 Feb.
    expect(lastWeek('2026-03-01')).toEqual({ from: '2026-02-16', to: '2026-02-22' });
  });

  it('crosses the year edge, and finds 29 February in a leap year', () => {
    // Friday 1 Jan 2027: last month is December 2026; this week began Monday 28 Dec.
    expect(lastMonth('2027-01-01')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(lastWeek('2027-01-01')).toEqual({ from: '2026-12-21', to: '2026-12-27' });
    // Wednesday 1 March 2028.
    expect(lastMonth('2028-03-01')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(lastWeek('2028-03-01')).toEqual({ from: '2028-02-21', to: '2028-02-27' });
  });

  it('says a range in plain words', () => {
    expect(describeRange('2026-11-23', '2026-11-29')).toBe('Mon 23 Nov – Sun 29 Nov 2026');
    expect(describeRange('2026-11-29', '2026-11-29')).toBe('Sun 29 Nov 2026');
    expect(describeRange('2026-12-28', '2027-01-01')).toBe('Mon 28 Dec 2026 – Fri 1 Jan 2027');
    expect(describeRange('', '2026-11-29')).toBe('');
    expect(describeRange('2026-02-30', '2026-03-01')).toBe('');
  });

  it('shows the range in words on the date bar, and Last week and Last month set it', () => {
    withEveryReport(hub, OWNER).install();
    renderReports();
    expect(screen.getByText('Sun 29 Nov 2026')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Last week' }));
    expect(screen.getByText('Mon 16 Nov – Sun 22 Nov 2026')).toBeTruthy();
    expect(window.location.search).toBe('?from=2026-11-16&to=2026-11-22');
    expect(screen.getByRole('button', { name: 'Last week' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Last month' }));
    expect(screen.getByText('Thu 1 Oct – Sat 31 Oct 2026')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'This month' }));
    expect(screen.getByText('Sun 1 Nov – Sun 29 Nov 2026')).toBeTruthy();
    // Any two dates still work.
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-10' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-12' } });
    expect(screen.getByText('Tue 10 Nov – Thu 12 Nov 2026')).toBeTruthy();
    for (const p of ['Today', 'Last week', 'This month'])
      expect(screen.getByRole('button', { name: p }).getAttribute('aria-pressed')).toBe('false');
  });

  it('on the month edge of a fixed clock, Last month is February', () => {
    withEveryReport(hub, OWNER).install();
    renderReports({ now: () => new Date('2026-03-01T20:00:00Z') });
    fireEvent.click(screen.getByRole('button', { name: 'Last month' }));
    expect(screen.getByText('Sun 1 Feb – Sat 28 Feb 2026')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Last week' }));
    expect(screen.getByText('Mon 16 Feb – Sun 22 Feb 2026')).toBeTruthy();
  });
});

describe('when the numbers arrived, Refresh and Print', () => {
  it('says when the data arrived, and Refresh asks the hub again and updates the time', async () => {
    // Only the clock is faked: the app's own timers and the test's waits stay real.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-29T23:12:00Z'));
    withEveryReport(hub, OWNER).install();
    renderReports();
    expect(await screen.findByText('Updated 3:12 PM')).toBeTruthy();
    const asked = () => hub.calls.filter((c) => c.url.startsWith('/v1/reports/summary')).length;
    expect(asked()).toBe(1);

    vi.setSystemTime(new Date('2026-11-29T23:40:00Z'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(asked()).toBe(2);
    });
    expect(await screen.findByText('Updated 3:40 PM')).toBeTruthy();
    expect(screen.queryByText('Updated 3:12 PM')).toBeNull();
    // Done: the button is back to Refresh.
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh' }).disabled).toBe(
        false,
      );
    });
  });

  it('refreshes the tab on screen and the time follows the tab', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-29T23:12:00Z'));
    withEveryReport(hub, OWNER).install();
    renderReports();
    await screen.findByText('Updated 3:12 PM');
    vi.setSystemTime(new Date('2026-11-29T23:30:00Z'));
    fireEvent.click(screen.getByRole('tab', { name: 'Kitchen' }));
    // The Kitchen tab's own report arrived at 3:30.
    expect(await screen.findByText('Updated 3:30 PM')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(hub.calls.filter((c) => c.url.startsWith('/v1/reports/service')).length).toBe(2);
    });
    // Only what is on screen is asked again.
    expect(hub.calls.filter((c) => c.url.startsWith('/v1/reports/summary'))).toHaveLength(1);
  });

  it('has a visible Print button that prints the tab on screen', () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    withEveryReport(hub, OWNER).install();
    renderReports();
    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    expect(print).toHaveBeenCalledTimes(1);
    // The printed page names the tab and the range in words.
    const heading = screen.getByTestId('print-heading');
    expect(heading.textContent).toContain('Sales reports: 2026-11-29');
    expect(heading.textContent).toContain('Overview tab, Sun 29 Nov 2026');
    fireEvent.click(screen.getByRole('tab', { name: 'Kitchen' }));
    expect(heading.textContent).toContain('Kitchen tab, Sun 29 Nov 2026');
    vi.unstubAllGlobals();
  });
});
