import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OverviewReport } from '@cassidys/contracts';
import { OverviewNeedsALook } from '../src/components/reports/OverviewNeedsALook';
import { FakeHub, envelope } from './fake-hub';
import { renderReports, setAddress } from './report-render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress('');
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
  setAddress('');
});

const URL_PATH = '/v1/reports/overview';

/** A day with two late deliveries of four, a 20-minute kitchen, and labor for the owner. */
function report(over: Partial<OverviewReport> = {}): OverviewReport {
  return {
    from: '2026-11-09',
    to: '2026-11-09',
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T20:00:00.000Z',
    previous: { from: '2026-11-08', to: '2026-11-08' },
    hadPreviousSales: true,
    netSales: { now: 25_000, before: 10_000, change: 15_000, changeBps: 15_000 },
    orders: { now: 7, before: 1, change: 6, changeBps: 60_000 },
    averageTicket: { now: 3_571, before: 10_000, change: -6_429, changeBps: -6_429 },
    lateDeliveries: {
      thresholdMinutes: 45,
      deliveries: 4,
      late: 2,
      lateBps: 5_000,
      change: { now: 2, before: 1, change: 1, changeBps: 10_000 },
    },
    kitchen: {
      orders: 7,
      p90Seconds: 1_200,
      change: { now: 1_200, before: 1_800, change: -600, changeBps: -3_333 },
    },
    labor: {
      status: 'MEASURED',
      laborBps: 3_200,
      targetBps: 2_600,
      missingRates: [],
      openShifts: 0,
    },
    needsALook: [
      {
        rule: 'labor-above-target',
        key: 'labor-above-target',
        sentence: 'Labor was 32% of net sales, above the 26% target.',
        figure: { value: 3_200, unit: 'BPS' },
        threshold: { value: 2_600, unit: 'BPS' },
        tab: 'labor',
      },
      {
        rule: 'late-deliveries',
        key: 'late-deliveries',
        sentence: '2 of 4 deliveries (50%) took over 45 minutes from sent to delivered, above 10%.',
        figure: { value: 5_000, unit: 'BPS' },
        threshold: { value: 1_000, unit: 'BPS' },
        tab: 'delivery',
      },
    ],
    ...over,
  };
}

function show(body: OverviewReport | ReturnType<typeof envelope>) {
  hub.on('GET', URL_PATH, 'status' in body ? body : { status: 200, body }).install();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <OverviewNeedsALook from="2026-11-09" to="2026-11-09" />
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe('Overview: Needs a look', () => {
  it('asks the hub for the dates, once per date range', async () => {
    show(report());
    await screen.findByRole('heading', { name: 'Needs a look' });
    const calls = hub.calls.filter((c) => c.url.startsWith(URL_PATH));
    expect(calls.map((c) => c.url)).toEqual([`${URL_PATH}?from=2026-11-09&to=2026-11-09`]);
  });

  it('lists each item as a mark and words, with a button to its tab', async () => {
    show(report());
    const list = await screen.findByRole('list');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((i) => i.querySelector('p')?.textContent)).toEqual([
      '⚠ Check: Labor was 32% of net sales, above the 26% target.',
      '⚠ Check: 2 of 4 deliveries (50%) took over 45 minutes from sent to delivered, above 10%.',
    ]);
    // The mark is decoration; the words carry it.
    for (const item of items)
      expect(item.querySelector('[aria-hidden="true"]')?.textContent.trim()).toBe('⚠');
    const [first, second] = items;
    if (first === undefined || second === undefined) throw new Error('two items');
    const labor = within(first).getByRole('button', { name: 'Open Labor' });
    expect(labor.getAttribute('aria-describedby')).toBe(first.querySelector('p')?.id);
    expect(within(second).getByRole('button', { name: 'Open Delivery' })).toBeTruthy();
  });

  it('a button opens its tab through the address, keeping the dates, as a step Back undoes', async () => {
    setAddress('tab=overview&from=2026-11-09&to=2026-11-09');
    const heard = vi.fn();
    window.addEventListener('popstate', heard);
    show(report());
    fireEvent.click(await screen.findByRole('button', { name: 'Open Delivery' }));
    expect(window.location.search).toBe('?tab=delivery&from=2026-11-09&to=2026-11-09');
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', heard);
  });

  it('says so when nothing needs a look', async () => {
    show(report({ needsALook: [] }));
    expect(await screen.findByText('Nothing needs a look for these dates.')).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('shows the late, kitchen and labor figures beside it', async () => {
    show(report());
    const tiles = await screen.findByLabelText('Service and labor');
    const text = tiles.textContent;
    expect(text).toContain('Late deliveries');
    expect(text).toContain('of 4 delivered (50.0%), over 45 minutes from sent to delivered');
    // 2 against 1 the day before: up 100%, and up is bad here.
    expect(text).toContain('+100.0%');
    expect(text).toContain('Kitchen, 9 in 10 ready within');
    expect(text).toContain('20 min');
    expect(text).toContain('−33.3%');
    expect(text).toContain('Labor % of net sales');
    expect(text).toContain('32.0%');
    expect(text).toContain('Above the target.');
    expect(text).toContain('Target 26.0%.');
  });

  it('never calls labor on target while someone has no pay rate (screen check, 2026-11-29)', async () => {
    show(
      report({
        labor: {
          status: 'MEASURED',
          laborBps: 0,
          targetBps: 2_600,
          missingRates: ['Ana'],
          openShifts: 0,
        },
      }),
    );
    const text = (await screen.findByLabelText('Service and labor')).textContent;
    expect(text).toContain('Not everyone is costed.');
    expect(text).not.toContain('At or under the target.');
    expect(text).toContain('No pay rate for Ana: not costed.');
  });

  it('has no labor figure when the hub sends none (a manager)', async () => {
    const { labor: _owner, ...forManager } = report({ needsALook: [] });
    show(forManager);
    const tiles = await screen.findByLabelText('Service and labor');
    expect(tiles.textContent).not.toContain('Labor');
    expect(screen.queryByRole('button', { name: 'Open Labor' })).toBeNull();
  });

  it('labor over more days than it covers says to choose fewer', async () => {
    show(report({ labor: { status: 'RANGE_TOO_LONG', maxDays: 62, targetBps: 2_600 } }));
    expect(
      await screen.findByText('Labor is worked out for at most 62 days. Choose fewer dates.'),
    ).toBeTruthy();
  });

  it('no deliveries and nothing timed: dashes and plain words, never zero', async () => {
    show(report({ lateDeliveries: null, kitchen: { orders: 0, p90Seconds: null, change: null } }));
    expect(await screen.findByText('No deliveries on these dates.')).toBeTruthy();
    expect(screen.getByText('Nothing timed on these dates.')).toBeTruthy();
  });

  it('shows nothing to someone the hub refuses, or a hub without the Overview', async () => {
    const forbidden = show(envelope(403, 'PERMISSION_DENIED', 'No'));
    await waitFor(() => {
      expect(hub.calls.some((c) => c.url.startsWith(URL_PATH))).toBe(true);
    });
    await waitFor(() => {
      expect(forbidden.container.textContent).toBe('');
    });
    forbidden.unmount();
    hub = new FakeHub();
    const missing = show(envelope(404, 'NOT_FOUND', 'No route'));
    await waitFor(() => {
      expect(missing.container.textContent).toBe('');
    });
  });

  it('says what went wrong otherwise', async () => {
    show(envelope(500, 'INTERNAL', 'Broken'));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not load what needs a look: Broken (INTERNAL)',
    );
  });

  it('on the Reports view (StrictMode), a button moves to its tab', async () => {
    setAddress('tab=overview&from=2026-11-09&to=2026-11-09');
    hub.on('GET', URL_PATH, { status: 200, body: report() }).install();
    renderReports({ strict: true, labor: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Open Delivery' }));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Delivery' }).getAttribute('aria-selected')).toBe(
        'true',
      );
    });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Delivery' }));
    expect(screen.queryByRole('heading', { name: 'Needs a look' })).toBeNull();
  });
});
