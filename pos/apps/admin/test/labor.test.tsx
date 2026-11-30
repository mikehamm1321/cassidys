import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { LaborReport, PayRates } from '@cassidys/contracts';
import { businessDate } from '../src/api/reports';
import { parseMoney } from '../src/model/money';
import { MAX_HOURLY_CENTS } from '../src/components/PayRatesTab';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay, expectLeavesFreely } from './leave';
import { renderApp, navItem, queryNavItem } from './render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const ANA = '019a0000-0000-7000-8000-0000000000a1';
const OWNER = {
  ...PRINCIPAL,
  permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'PAY_RATES_MANAGE'],
};
const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW'] };

const rates: PayRates = {
  today: '2026-11-09',
  employees: [
    {
      employee: { id: ANA, displayName: 'Ana', active: true },
      currentCents: 1800,
      history: [
        {
          id: '019a0000-0000-7000-8000-0000000000c1',
          employeeId: ANA,
          hourlyCents: 1800,
          effectiveFrom: '2026-11-01',
          reason: 'Starting rate',
          setBy: 'Owner',
          createdAt: '2026-11-01T10:00:00.000Z',
        },
      ],
    },
  ],
};

function labor(from: string, to: string): LaborReport {
  return {
    from,
    to,
    days: [
      {
        date: from,
        workedMinutes: 720,
        laborCents: 14_400,
        netSalesCents: 17_145,
        laborBps: 8399,
        unpricedMinutes: 240,
        missingRates: ['Ben'],
      },
    ],
    totals: {
      workedMinutes: 720,
      laborCents: 14_400,
      netSalesCents: 17_145,
      laborBps: 8399,
      unpricedMinutes: 240,
      missingRates: ['Ben'],
    },
    openShifts: [{ name: 'Ana', since: '2026-11-09T18:00:00.000Z' }],
    excludes: 'Not included: meal and rest break premiums, tips, payroll taxes and benefits.',
  };
}

describe('pay rates (M9-T09, the owner)', () => {
  it('is a tab only for the owner', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
      .install();
    renderApp();
    await navItem('Reports');
    expect(queryNavItem('Pay rates')).toBeNull();
  });

  it('shows the rate today with its history, and adds a rate from a date with a reason', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: OWNER })
      .on('GET', '/v1/staff/pay-rates', { status: 200, body: rates })
      .on('POST', `/v1/staff/${ANA}/pay-rates`, (call) => ({
        status: 201,
        body: {
          ...rates.employees[0]?.history[0],
          id: '019a0000-0000-7000-8000-0000000000c2',
          ...(call.body as object),
          setBy: 'Owner',
        },
      }))
      .install();
    renderApp();
    fireEvent.click(await navItem('Pay rates'));
    const ana = await screen.findByRole('region', { name: 'Ana' });
    expect(within(ana).getByText('$18.00/h')).toBeTruthy();
    expect(within(ana).getByRole('list', { name: 'Rate history for Ana' }).textContent).toMatch(
      /\$18\.00\/h from 2026-11-01.*Starting rate.*set by Owner/,
    );
    fireEvent.click(within(ana).getByRole('button', { name: 'New rate' }));
    const form = within(ana).getByRole('form', { name: 'New rate for Ana' });
    // Not an amount: nothing is sent.
    fireEvent.change(within(form).getByLabelText(/^Hourly rate/), { target: { value: '18.5.0' } });
    fireEvent.change(within(form).getByLabelText(/^Reason/), { target: { value: 'Raise' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save rate' }));
    expect((await within(form).findByRole('alert')).textContent).toMatch(/hourly rate in dollars/);
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/pay-rates`)).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText(/^Hourly rate/), { target: { value: '1000.01' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save rate' }));
    await waitFor(() => {
      expect(within(form).getByRole('alert').textContent).toBe(
        'An hourly rate can be at most $1,000.00',
      );
    });
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/pay-rates`)).toHaveLength(0);

    fireEvent.change(within(form).getByLabelText(/^Hourly rate/), { target: { value: '18.50' } });
    fireEvent.change(within(form).getByLabelText(/^Starting/), {
      target: { value: '2026-11-15' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save rate' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', `/v1/staff/${ANA}/pay-rates`)[0]?.body).toEqual({
        hourlyCents: 1850,
        effectiveFrom: '2026-11-15',
        reason: 'Raise',
      });
    });
  });

  it('reads dollars typed the way people type them (the shared parser, at most $1,000.00)', () => {
    const rate = (text: string) => {
      const r = parseMoney(text, { maxCents: MAX_HOURLY_CENTS });
      return r.ok ? r.cents : undefined;
    };
    expect(['18', '18.5', '18.50', '$18.50', ' 7.05 ', '0', '1,000'].map(rate)).toEqual([
      1800, 1850, 1850, 1850, 705, 0, 100_000,
    ]);
    // "1,800" is read now (it was refused before) and then refused as over the most an hour.
    expect(['18.555', '-1', 'abc', '', '1,800'].map(rate)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(parseMoney('1,800', { maxCents: MAX_HOURLY_CENTS })).toEqual({
      ok: false,
      reason: 'Must be at most $1,000.00',
    });
  });

  // Backlog 9: a new rate being typed joins the shared "Leave without saving?".
  it('asks before leaving with a new rate typed; Stay keeps it; Cancel and Save ask nothing', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: OWNER })
      .on('GET', '/v1/staff/pay-rates', { status: 200, body: rates })
      .on('POST', `/v1/staff/${ANA}/pay-rates`, (call) => ({
        status: 201,
        body: {
          ...rates.employees[0]?.history[0],
          id: '019a0000-0000-7000-8000-0000000000c2',
          ...(call.body as object),
          setBy: 'Owner',
        },
      }))
      .install();
    renderApp();
    fireEvent.click(await navItem('Pay rates'));
    const ana = await screen.findByRole('region', { name: 'Ana' });
    fireEvent.click(within(ana).getByRole('button', { name: 'New rate' }));
    const rate = () =>
      within(
        within(ana).getByRole('form', { name: 'New rate for Ana' }),
      ).getByLabelText<HTMLInputElement>(/^Hourly rate/);
    // Not an amount yet, but typed all the same.
    fireEvent.change(rate(), { target: { value: '19.5x' } });
    await expectAskedAndStay('Reports', 'the new pay rate for Ana');
    expect(rate().value).toBe('19.5x');
    // Cancel puts it away: nothing to lose.
    fireEvent.click(within(ana).getByRole('button', { name: 'Cancel' }));
    await expectLeavesFreely('Reports', 'Sales: Reports');

    fireEvent.click(await navItem('Pay rates'));
    const again = await screen.findByRole('region', { name: 'Ana' });
    fireEvent.click(within(again).getByRole('button', { name: 'New rate' }));
    const form = within(again).getByRole('form', { name: 'New rate for Ana' });
    fireEvent.change(within(form).getByLabelText(/^Hourly rate/), { target: { value: '19.50' } });
    fireEvent.change(within(form).getByLabelText(/^Reason/), { target: { value: 'Raise' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save rate' }));
    await waitFor(() => {
      expect(within(again).queryByRole('form', { name: 'New rate for Ana' })).toBeNull();
    });
    await expectLeavesFreely('Reports', 'Sales: Reports');
  });
});

describe('labor % in the reports (M9-T09, the owner)', () => {
  it('is not shown to managers: labor dollars would reveal pay (Q-45)', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
      .install();
    renderApp();
    fireEvent.click(await navItem('Reports'));
    await screen.findByRole('region', { name: 'Sales reports' });
    expect(screen.queryByRole('region', { name: 'Labor' })).toBeNull();
    expect(hub.calls.some((c) => c.url.startsWith('/v1/reports/labor'))).toBe(false);
  });

  it('shows each day’s hours, labor, sales and labor %, and names who has no rate', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: OWNER })
      .on('GET', '/v1/reports/sales', envelope(404, 'NOT_FOUND', 'not needed here'))
      .on('GET', '/v1/reports/labor', (call) => {
        const q = new URL(call.url, 'http://hub').searchParams;
        return { status: 200, body: labor(q.get('from') ?? '', q.get('to') ?? '') };
      })
      .install();
    renderApp();
    fireEvent.click(await navItem('Reports'));
    fireEvent.click(await screen.findByRole('tab', { name: 'Labor' }));
    const section = await screen.findByRole('region', { name: 'Labor' });
    const today = businessDate(new Date());
    const row = await within(section).findByRole('row', { name: new RegExp(`^${today}`) });
    // The * marks a day with hours that have no rate.
    expect(row.textContent).toBe(`${today}12:00$144.00 *$171.4584.0%`);
    expect(within(section).getAllByRole('status')[0]?.textContent).toMatch(
      /No pay rate for Ben: their 4:00 hours are not in the labor cost/,
    );
    expect(within(section).getByRole('status', { name: 'Still clocked in' }).textContent).toMatch(
      /Still clocked in: Ana since .*counted up to now/,
    );
    expect(within(section).getByText(/Not included: meal and rest break premiums/)).toBeTruthy();
  });

  it('says why labor could not be loaded', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: OWNER })
      .on(
        'GET',
        '/v1/reports/labor',
        envelope(400, 'TIME_RANGE_INVALID', 'Choose a start on or before the end, at most 62 days'),
      )
      .install();
    renderApp();
    fireEvent.click(await navItem('Reports'));
    fireEvent.click(await screen.findByRole('tab', { name: 'Labor' }));
    const section = await screen.findByRole('region', { name: 'Labor' });
    expect((await within(section).findByRole('alert')).textContent).toMatch(/at most 62 days/);
  });
});
