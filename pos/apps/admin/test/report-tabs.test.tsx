import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { FakeHub } from './fake-hub';
import { MANAGER, OWNER, withEveryReport } from './report-fixtures';
import { renderReports, setAddress } from './report-render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress('');
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const tab = (name: string) => screen.getByRole('tab', { name });
const selected = () =>
  screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true')?.textContent;
const reportCalls = () =>
  hub.calls.filter((c) => c.url.startsWith('/v1/reports/')).map((c) => c.url.split('?')[0]);

describe('report tabs: the tablist', () => {
  it('lists the tabs a person may open, Overview first and selected', () => {
    withEveryReport(hub, OWNER).install();
    renderReports({ labor: true, customers: true });
    const list = screen.getByRole('tablist', { name: 'Reports' });
    expect(
      within(list)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual([
      'Overview',
      'Sales',
      'Menu',
      'Food cost',
      'Labor',
      'Delivery',
      'Kitchen',
      'Loss prevention',
      'Customers',
      'Money & exports',
    ]);
    expect(selected()).toBe('Overview');
    // Only the chosen tab is a tab stop; the rest are reached with the arrow keys.
    expect(
      within(list)
        .getAllByRole('tab')
        .map((t) => t.getAttribute('tabindex')),
    ).toEqual(['0', '-1', '-1', '-1', '-1', '-1', '-1', '-1', '-1', '-1']);
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tab('Overview').id);
  });

  it('leaves out Labor without the owner right and Customers without customer view', () => {
    withEveryReport(hub, MANAGER).install();
    renderReports();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Overview',
      'Sales',
      'Menu',
      'Food cost',
      'Delivery',
      'Kitchen',
      'Loss prevention',
      'Money & exports',
    ]);
  });

  it('shows the labor table, with its total, on the Labor tab only', async () => {
    withEveryReport(hub, OWNER).install();
    renderReports({ labor: true });
    expect(screen.queryByRole('region', { name: 'Labor' })).toBeNull();
    fireEvent.click(tab('Labor'));
    const labor = await screen.findByRole('region', { name: 'Labor' });
    expect((await within(labor).findByRole('row', { name: /^Total/ })).textContent).toBe(
      'Total12:00$144.00$171.4584.0%',
    );
    expect(within(labor).getByRole('button', { name: 'What Labor means' })).toBeTruthy();
  });

  it('asks for a tab it may not open, or one that does not exist, and gets the Overview', () => {
    setAddress('tab=labor');
    withEveryReport(hub, MANAGER).install();
    const first = renderReports();
    expect(selected()).toBe('Overview');
    first.unmount();
    setAddress('tab=nonsense');
    renderReports();
    expect(selected()).toBe('Overview');
  });

  it('moves with the arrow keys, Home and End, and wraps round', () => {
    withEveryReport(hub, OWNER).install();
    renderReports({ labor: true, customers: true });
    const overview = tab('Overview');
    overview.focus();
    fireEvent.keyDown(overview, { key: 'ArrowRight' });
    expect(selected()).toBe('Sales');
    expect(document.activeElement).toBe(tab('Sales'));
    fireEvent.keyDown(tab('Sales'), { key: 'End' });
    expect(selected()).toBe('Money & exports');
    expect(document.activeElement).toBe(tab('Money & exports'));
    fireEvent.keyDown(tab('Money & exports'), { key: 'ArrowRight' });
    expect(selected()).toBe('Overview');
    fireEvent.keyDown(tab('Overview'), { key: 'ArrowLeft' });
    expect(selected()).toBe('Money & exports');
    fireEvent.keyDown(tab('Money & exports'), { key: 'Home' });
    expect(selected()).toBe('Overview');
    expect(tab('Overview').getAttribute('aria-selected')).toBe('true');
    expect(tab('Sales').getAttribute('aria-selected')).toBe('false');
  });

  it('is at least 44 px tall (the tab rule in dashboard.css, on the 44 px token)', async () => {
    // Vitest hands CSS over empty, so the stylesheets are read from disk.
    const FS = 'node:fs';
    const URL_MODULE = 'node:url';
    const fs = (await import(FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
    const url = (await import(URL_MODULE)) as { fileURLToPath: (u: string) => string };
    const here = url.fileURLToPath(import.meta.url);
    const read = (name: string) =>
      fs.readFileSync(here.replace(/test[\\/]report-tabs\.test\.tsx$/, `src/${name}`), 'utf8');
    const rule = /\.reports-tab \{([^}]*)\}/.exec(read('dashboard.css'))?.[1] ?? '';
    expect(rule).toMatch(/min-height:\s*var\(--target-small\)/);
    expect(read('tokens.css')).toMatch(/--target-small:\s*44px/);
  });
});

describe('report tabs: the address bar', () => {
  it('writes the tab and the dates, and Back returns to the tab before', async () => {
    withEveryReport(hub, OWNER).install();
    renderReports();
    expect(window.location.search).toBe('');
    fireEvent.click(tab('Sales'));
    expect(window.location.search).toBe('?tab=sales');
    fireEvent.click(screen.getByRole('button', { name: 'Yesterday' }));
    expect(window.location.search).toBe('?tab=sales&from=2026-11-28&to=2026-11-28');
    fireEvent.click(tab('Menu'));
    expect(window.location.search).toBe('?tab=menu&from=2026-11-28&to=2026-11-28');
    // Back: the tab before, with its dates.
    window.history.back();
    await waitFor(() => {
      expect(selected()).toBe('Sales');
    });
    expect(screen.getByRole('button', { name: 'Yesterday' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    window.history.back();
    await waitFor(() => {
      expect(selected()).toBe('Sales');
      expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    });
    window.history.back();
    await waitFor(() => {
      expect(selected()).toBe('Overview');
    });
  });

  it('opens on the tab and dates in the address, as a bookmark would', async () => {
    setAddress('tab=menu&from=2026-11-02&to=2026-11-08');
    withEveryReport(hub, OWNER).install();
    renderReports();
    expect(selected()).toBe('Menu');
    await screen.findByRole('region', { name: 'Product mix' });
    expect(hub.calls.some((c) => c.url === '/v1/reports/sales?from=2026-11-02&to=2026-11-08')).toBe(
      true,
    );
    expect(screen.getByText('Mon 2 Nov – Sun 8 Nov 2026')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('From').value).toBe('2026-11-02');
  });

  it('keeps the tab when the dates change by typing, without a step in the history', () => {
    withEveryReport(hub, OWNER).install();
    renderReports();
    fireEvent.click(tab('Kitchen'));
    const steps = window.history.length;
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-20' } });
    expect(window.location.search).toBe('?tab=kitchen&from=2026-11-20&to=2026-11-29');
    expect(window.history.length).toBe(steps);
  });
});

describe('report tabs: each tab loads only its own data', () => {
  const EXPECTED: [string, string[]][] = [
    ['Overview', ['overview', 'summary']],
    ['Sales', ['sales', 'summary', 'trend', 'hourly']],
    ['Menu', ['sales', 'summary', 'trend']],
    ['Labor', ['labor', 'labor/hourly']],
    ['Delivery', ['delivery', 'service']],
    ['Kitchen', ['service']],
    ['Loss prevention', ['operations', 'exceptions']],
    ['Customers', ['customers']],
    ['Money & exports', ['sales', 'till']],
  ];
  it.each(EXPECTED)('%s asks for %j and nothing else', async (name, reports) => {
    withEveryReport(hub, OWNER).install();
    // Open on a tab other than the one under test, so the click is what loads.
    setAddress(name === 'Kitchen' ? 'tab=sales' : 'tab=kitchen');
    renderReports({ labor: true, customers: true });
    await waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    const before = hub.calls.length;
    fireEvent.click(tab(name));
    await waitFor(() => {
      const asked = new Set(
        hub.calls
          .slice(before)
          .filter((c) => c.url.startsWith('/v1/reports/'))
          .map((c) => c.url.split('?')[0]?.replace('/v1/reports/', '')),
      );
      expect([...asked].sort()).toEqual([...reports].sort());
    });
    await waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    // Settled: still nothing else, and each report asked for once.
    const asked = hub.calls
      .slice(before)
      .filter((c) => c.url.startsWith('/v1/reports/'))
      .map((c) => c.url.split('?')[0]?.replace('/v1/reports/', ''));
    expect(asked.sort()).toEqual([...reports].sort());
  });

  it('asks for nothing until the dates are right', async () => {
    withEveryReport(hub, OWNER).install();
    renderReports();
    await waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    const before = reportCalls().length;
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-05' } });
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The start date must be on or before the end date.',
    );
    expect(reportCalls()).toHaveLength(before);
  });
});

describe('report tabs: every tab draws under React strict mode', () => {
  const OPEN: [string, string][] = [
    ['overview', 'Business summary'],
    ['sales', 'Sales by hour'],
    ['menu', 'Product mix'],
    ['labor', 'Labor'],
    ['delivery', 'Deliveries by driver'],
    ['kitchen', 'Kitchen time by hour'],
    ['loss', 'Sales by employee'],
    ['customers', 'Best customers'],
    ['money', 'For ProfitPlus'],
  ];
  it.each(OPEN)(
    'the %s tab shows its %s panel with nothing logged as an error',
    async (key, panel) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      setAddress(`tab=${key}&from=2026-11-09&to=2026-11-15`);
      withEveryReport(hub, OWNER).install();
      renderReports({ labor: true, customers: true, strict: true });
      expect(await screen.findByRole('region', { name: panel })).toBeTruthy();
      await waitFor(() => {
        expect(screen.queryByText(/Loading/)).toBeNull();
      });
      expect(screen.queryByRole('alert')).toBeNull();
      // The tab's own panel, and no other tab's.
      expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
      expect(warnings).not.toHaveBeenCalled();
    },
  );

  it('shows the slot for the later "Needs a look" rules without drawing anything yet', async () => {
    withEveryReport(hub, OWNER).install();
    renderReports({ strict: true });
    const summary = await screen.findByRole('region', { name: 'Business summary' });
    expect(summary).toBeTruthy();
    // Nothing between the figures and the end of the Overview but the empty slot.
    expect(screen.getByRole('tabpanel').children).toHaveLength(1);
  });
});
