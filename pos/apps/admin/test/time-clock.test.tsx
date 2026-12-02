import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Timesheet } from '@cassidys/contracts';
import { addDays, businessDate } from '../src/api/reports';
import { fromLocalInput, toLocalInput, weekStart } from '../src/api/time-clock';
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

const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'TIME_MANAGE'] };
const ANA = '019a0000-0000-7000-8000-0000000000a1';
const SHIFT = '019a0000-0000-7000-8000-0000000000b1';

function sheet(from: string, to: string): Timesheet {
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    employees: [
      {
        employee: { id: ANA, displayName: 'Ana', active: true },
        shifts: [
          {
            id: SHIFT,
            employeeId: ANA,
            clockInAt: '2026-11-09T18:00:00.000Z',
            clockOutAt: '2026-11-10T03:30:00.000Z',
            revision: 4,
            breaks: [
              {
                kind: 'MEAL',
                startAt: '2026-11-09T22:00:00.000Z',
                endAt: '2026-11-09T22:30:00.000Z',
              },
            ],
            edited: false,
          },
        ],
        days: [
          {
            workday: '2026-11-09',
            workedMinutes: 540,
            regularMinutes: 480,
            overtimeMinutes: 60,
            doubleTimeMinutes: 0,
          },
        ],
        totals: {
          workedMinutes: 540,
          regularMinutes: 480,
          overtimeMinutes: 60,
          doubleTimeMinutes: 0,
        },
        flags: [
          {
            code: 'DAILY_OVERTIME',
            workday: '2026-11-09',
            minutes: 60,
            message: 'Over 8 hours in a workday',
          },
        ],
      },
    ],
  };
}

function withTimeClock() {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/time-clock/timesheet', (call) => {
      const q = new URL(call.url, 'http://hub').searchParams;
      return { status: 200, body: sheet(q.get('from') ?? '', q.get('to') ?? '') };
    });
}

async function openTab() {
  fireEvent.click(await navItem('Time clock'));
  return screen.findByRole('region', { name: 'Ana' });
}

describe('time clock for managers (M9-T08e)', () => {
  it('is a tab only for staff with TIME_MANAGE', async () => {
    hub.withDraft(smallMenu()).withPublished(smallMenu()).install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Time clock')).toBeNull();
  });

  it('shows this workweek with hours and flags, and moves week by week', async () => {
    withTimeClock().install();
    renderApp();
    const ana = await openTab();
    const week = weekStart(businessDate(new Date()));
    expect(hub.calls.at(-1)?.url).toBe(
      `/v1/time-clock/timesheet?from=${week}&to=${addDays(week, 6)}`,
    );
    expect(within(ana).getByText('9:00')).toBeTruthy();
    expect(within(ana).getByText('1:00')).toBeTruthy();
    expect(within(ana).getByText(/Over 8 hours in a workday/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '← Previous week' }));
    await waitFor(() => {
      expect(hub.calls.at(-1)?.url).toBe(
        `/v1/time-clock/timesheet?from=${addDays(week, -7)}&to=${addDays(week, -1)}`,
      );
    });
  });

  it('fixes a shift with a reason, at the revision seen', async () => {
    // The hub answers with the shift as saved (never the request's reason or revision).
    withTimeClock().on('PUT', `/v1/time-clock/shifts/${SHIFT}`, () => ({
      status: 200,
      body: {
        ...sheet('', '').employees[0]?.shifts[0],
        clockOutAt: '2026-11-10T02:30:00.000Z',
        edited: true,
        revision: 5,
      },
    }));
    hub.install();
    renderApp();
    const ana = await openTab();
    fireEvent.click(within(ana).getByRole('button', { name: /^Shifts/ }));
    fireEvent.click(within(ana).getByRole('button', { name: 'Fix' }));
    const form = within(ana).getByRole('form', { name: "Fix Ana's shift" });
    // Without a reason nothing is sent.
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByRole('alert')).toHaveProperty(
      'textContent',
      'Enter the clock-in time and a reason',
    );
    fireEvent.change(within(form).getByLabelText(/^Clock out/), {
      target: { value: toLocalInput('2026-11-10T02:30:00.000Z') },
    });
    fireEvent.change(within(form).getByLabelText(/^Reason/), { target: { value: 'Left at 6:30' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', `/v1/time-clock/shifts/${SHIFT}`)).toHaveLength(1);
    });
    expect(hub.callsTo('PUT', `/v1/time-clock/shifts/${SHIFT}`)[0]?.body).toEqual({
      clockInAt: '2026-11-09T18:00:00.000Z',
      clockOutAt: '2026-11-10T02:30:00.000Z',
      breaks: [
        { kind: 'MEAL', startAt: '2026-11-09T22:00:00.000Z', endAt: '2026-11-09T22:30:00.000Z' },
      ],
      reason: 'Left at 6:30',
      expectedRevision: 4,
    });
    await waitFor(() => {
      expect(within(ana).queryByRole('form')).toBeNull();
    });
  });

  it('shows the hub’s answer when a fix is refused', async () => {
    withTimeClock().on(
      'PUT',
      `/v1/time-clock/shifts/${SHIFT}`,
      envelope(
        409,
        'TIME_SHIFT_CHANGED',
        'This shift changed since you opened it: reload and try again',
      ),
    );
    hub.install();
    renderApp();
    const ana = await openTab();
    fireEvent.click(within(ana).getByRole('button', { name: /^Shifts/ }));
    fireEvent.click(within(ana).getByRole('button', { name: 'Fix' }));
    const form = within(ana).getByRole('form', { name: "Fix Ana's shift" });
    fireEvent.change(within(form).getByLabelText(/^Reason/), { target: { value: 'Typo' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect((await within(form).findByRole('alert')).textContent).toMatch(
      /changed since you opened it/,
    );
  });

  it('adds a forgotten shift for a person', async () => {
    withTimeClock().on('POST', '/v1/time-clock/shifts', () => ({
      status: 201,
      body: {
        ...sheet('', '').employees[0]?.shifts[0],
        id: '019a0000-0000-7000-8000-0000000000b2',
        breaks: [],
        revision: 1,
        edited: true,
      },
    }));
    hub.install();
    renderApp();
    const ana = await openTab();
    fireEvent.click(within(ana).getByRole('button', { name: /^Shifts/ }));
    fireEvent.click(within(ana).getByRole('button', { name: 'Add a shift' }));
    const form = within(ana).getByRole('form', { name: 'Add a shift for Ana' });
    fireEvent.change(within(form).getByLabelText(/^Clock in/), {
      target: { value: '2026-11-11T10:00' },
    });
    fireEvent.change(within(form).getByLabelText(/^Clock out/), {
      target: { value: '2026-11-11T14:00' },
    });
    fireEvent.change(within(form).getByLabelText(/^Reason/), {
      target: { value: 'Forgot to clock in' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', '/v1/time-clock/shifts')[0]?.body).toEqual({
        clockInAt: fromLocalInput('2026-11-11T10:00'),
        clockOutAt: fromLocalInput('2026-11-11T14:00'),
        breaks: [],
        reason: 'Forgot to clock in',
        employeeId: ANA,
      });
    });
  });

  it('downloads the payroll CSV for the week', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:payroll');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    withTimeClock().on('GET', '/v1/time-clock/payroll.csv', { status: 200, body: 'Employee\r\n' });
    hub.install();
    renderApp();
    await openTab();
    fireEvent.click(screen.getByRole('button', { name: 'Download payroll CSV' }));
    const week = weekStart(businessDate(new Date()));
    await waitFor(() => {
      expect(saved).toEqual([`payroll-${week}-to-${addDays(week, 6)}.csv`]);
    });
  });

  // Backlog 9: a punch being fixed joins the shared "Leave without saving?".
  it('asks before leaving a fix being typed; Stay keeps it; Cancel asks nothing', async () => {
    withTimeClock().install();
    renderApp();
    const ana = await openTab();
    fireEvent.click(within(ana).getByRole('button', { name: /^Shifts/ }));
    fireEvent.click(within(ana).getByRole('button', { name: 'Fix' }));
    const reason = () =>
      within(
        within(ana).getByRole('form', { name: "Fix Ana's shift" }),
      ).getByLabelText<HTMLInputElement>(/^Reason/);
    fireEvent.change(reason(), { target: { value: 'Left early' } });
    await expectAskedAndStay('Editor', "Ana's shift");
    expect(reason().value).toBe('Left early');
    fireEvent.click(within(ana).getByRole('button', { name: 'Cancel' }));
    await expectLeavesFreely('Editor', 'Menu: Editor');
  });

  // Wave 24 leftover: the hour the clocks skip or repeat is said under the field.
  it('says what a time in the skipped or the repeated hour will be saved as', async () => {
    withTimeClock().on('PUT', `/v1/time-clock/shifts/${SHIFT}`, () => ({
      status: 200,
      body: { ...sheet('', '').employees[0]?.shifts[0], edited: true, revision: 5 },
    }));
    hub.install();
    renderApp();
    const ana = await openTab();
    fireEvent.click(within(ana).getByRole('button', { name: /^Shifts/ }));
    fireEvent.click(within(ana).getByRole('button', { name: 'Fix' }));
    const form = within(ana).getByRole('form', { name: "Fix Ana's shift" });
    const out = within(form).getByLabelText<HTMLInputElement>(/^Clock out/);
    expect(within(form).queryByRole('status')).toBeNull();
    // 8 March 2026: the clocks go from 2:00 to 3:00 AM in Los Angeles.
    fireEvent.change(out, { target: { value: '2026-03-08T02:30' } });
    const skipped =
      'This time does not exist on this day: clocks went forward at 2:00 AM. It will be saved as 3:30 AM.';
    expect(within(form).getByText(skipped)).toBeTruthy();
    expect(document.getElementById(out.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      skipped,
    );
    // 1 November 2026: 1:00 to 2:00 AM happens twice.
    fireEvent.change(out, { target: { value: '2026-11-01T01:30' } });
    expect(
      within(form).getByText(
        'This time happens twice on this day. It will be saved as the first one.',
      ),
    ).toBeTruthy();
    // An ordinary time says nothing.
    fireEvent.change(out, { target: { value: '2026-11-09T19:30' } });
    expect(within(form).queryByRole('status')).toBeNull();
    // What is saved is what it said: 1:30 AM PDT, the first of the two, is 08:30 UTC.
    fireEvent.change(out, { target: { value: '2026-11-01T01:30' } });
    fireEvent.change(within(form).getByLabelText(/^Reason/), { target: { value: 'Fixed' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', `/v1/time-clock/shifts/${SHIFT}`)).toHaveLength(1);
    });
    expect(hub.callsTo('PUT', `/v1/time-clock/shifts/${SHIFT}`)[0]?.body).toMatchObject({
      clockOutAt: '2026-11-01T08:30:00.000Z',
    });
  });

  it('a workweek starts on Sunday', () => {
    expect(weekStart('2026-11-11')).toBe('2026-11-08');
    expect(weekStart('2026-11-08')).toBe('2026-11-08');
    expect(weekStart('2026-11-14')).toBe('2026-11-08');
  });
});
