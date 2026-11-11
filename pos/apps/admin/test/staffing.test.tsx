import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ShiftPlanWeek, StaffingDay, StaffingHour, StaffingWeek } from '@cassidys/contracts';
import { addDays, businessDate } from '../src/api/reports';
import { dayHead } from '../src/api/shift-plan';
import { weekStart } from '../src/api/time-clock';
import { FakeHub, PRINCIPAL } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';

/**
 * M9-T11: the "How busy is it usually?" panel in the Schedule tab. Closed until opened (it
 * asks the hub nothing before), then per day the hours with typical orders, suggested,
 * planned and short or over, the reasons on demand, and no action that writes anything.
 */
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'TIME_MANAGE'] };
const FROM = addDays(weekStart(businessDate(new Date())), 7);
const WEEK_URL = `/v1/shift-plan/weeks/${FROM}`;
const STAFFING_URL = `${WEEK_URL}/staffing`;
const FRIDAY = addDays(FROM, 5);

const plan: ShiftPlanWeek = {
  weekStart: FROM,
  weekEnd: addDays(FROM, 6),
  timeZone: 'America/Los_Angeles',
  published: null,
  draftCount: 0,
  employees: [],
  shifts: [],
  unavailable: [],
  conflicts: [],
};

const ORDER = [
  4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3,
];
function hour(h: number, over: Partial<StaffingHour> = {}): StaffingHour {
  return {
    hour: h,
    afterMidnight: h < 4,
    open: false,
    typicalOrders: 0,
    suggested: 0,
    planned: 0,
    partlyPlanned: 0,
    difference: 0,
    explanation: `hour ${String(h)}: the shop is closed, so 0`,
    ...over,
  };
}
function day(date: string, hours: Record<number, Partial<StaffingHour>> = {}): StaffingDay {
  return {
    date,
    weekday: new Date(`${date}T12:00:00Z`).getUTCDay(),
    enoughHistory: true,
    daysLooked: 6,
    historyDates: [],
    note: null,
    hours: ORDER.map((h) => hour(h, hours[h])),
  };
}
const staffing: StaffingWeek = {
  weekStart: FROM,
  weekEnd: addDays(FROM, 6),
  timeZone: 'America/Los_Angeles',
  hoursKnown: true,
  settings: { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 },
  days: Array.from({ length: 7 }, (_, i) => {
    const date = addDays(FROM, i);
    if (date === FRIDAY)
      return day(date, {
        18: {
          open: true,
          typicalOrders: 22,
          suggested: 3,
          planned: 1,
          partlyPlanned: 1,
          difference: -2,
          explanation:
            'Fri 6 PM: typical 22 orders over 6 Fridays (18, 20, 22, 23, 25, 31) ÷ 8 per person = 3',
        },
        19: {
          open: true,
          typicalOrders: 9,
          suggested: 2,
          planned: 3,
          difference: 1,
          explanation: 'Fri 7 PM: typical 9 orders over 6 Fridays ÷ 8 per person = 2',
        },
        // After closing, but someone is planned to clean up.
        0: { planned: 1, difference: 1, explanation: 'Fri 12 AM: the shop is closed, so 0' },
      });
    if (i === 6)
      return {
        ...day(date, {
          12: { open: true, typicalOrders: null, suggested: null, difference: null },
        }),
        enoughHistory: false,
        note: 'Not enough history: 2 Saturdays with orders out of the last 6 Saturdays (3 needed). Nothing is suggested for this day.',
      };
    return day(date);
  }),
};

async function openSchedule() {
  hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', WEEK_URL, { status: 200, body: plan })
    .on('GET', STAFFING_URL, { status: 200, body: staffing })
    .install();
  renderApp();
  fireEvent.click(await screen.findByRole('tab', { name: 'Schedule' }));
  await screen.findByRole('table', { name: 'Shifts this week' });
}

describe('staffing suggestions panel (M9-T11)', () => {
  it('is closed at first and asks the hub nothing until opened', async () => {
    await openSchedule();
    const toggle = screen.getByRole('button', { name: /How busy is it usually\?/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(hub.callsTo('GET', STAFFING_URL)).toHaveLength(0);
    fireEvent.click(toggle);
    await screen.findByRole('table', { name: `How busy ${dayHead(FRIDAY)}` });
    expect(hub.callsTo('GET', STAFFING_URL)).toHaveLength(1);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows typical, suggested, planned and short or over, and the reasons on demand', async () => {
    await openSchedule();
    fireEvent.click(screen.getByRole('button', { name: /How busy is it usually\?/ }));
    const friday = await screen.findByRole('table', { name: `How busy ${dayHead(FRIDAY)}` });
    const rows = within(friday)
      .getAllByRole('row')
      .map((r) =>
        within(r)
          .queryAllByRole('cell')
          .map((c) => c.textContent),
      )
      .filter((cells) => cells.length > 0);
    // Only the hours that are open or have someone planned; 12 AM after midnight last.
    expect(rows).toEqual([
      ['22', '3', '1 (+1 part of the hour)', 'Short 2'],
      ['9', '2', '3', 'Over 1'],
      ['0', 'Closed', '1', 'Over 1'],
    ]);
    expect(
      within(friday)
        .getAllByRole('rowheader')
        .map((h) => h.textContent),
    ).toEqual(['6 PM', '7 PM', '12 AM (night)']);
    expect(screen.queryByRole('list', { name: `Reasons ${dayHead(FRIDAY)}` })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Why these numbers, ${dayHead(FRIDAY)}` }));
    const reasons = screen.getByRole('list', { name: `Reasons ${dayHead(FRIDAY)}` });
    expect(within(reasons).getAllByRole('listitem')[0]?.textContent).toBe(
      'Fri 6 PM: typical 22 orders over 6 Fridays (18, 20, 22, 23, 25, 31) ÷ 8 per person = 3',
    );
    // Not enough history: the day says so and suggests nothing.
    const saturday = screen.getByRole('table', { name: `How busy ${dayHead(addDays(FROM, 6))}` });
    expect(screen.getByText(/^Not enough history: 2 Saturdays/)).toBeTruthy();
    expect(
      within(saturday)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['—', '—', '0', '—']);
    // A closed day with nobody planned has no table.
    expect(screen.queryByRole('table', { name: `How busy ${dayHead(FROM)}` })).toBeNull();
    expect(screen.getAllByText('Closed, and nobody planned.')).toHaveLength(5);
  });

  it('has no action that writes: every button only opens or closes, and only GETs are sent', async () => {
    await openSchedule();
    fireEvent.click(screen.getByRole('button', { name: /How busy is it usually\?/ }));
    await screen.findByRole('table', { name: `How busy ${dayHead(FRIDAY)}` });
    const panel = screen.getByRole('region', { name: /How busy is it usually\?/ });
    const buttons = within(panel).getAllByRole('button');
    for (const b of buttons) expect(b.getAttribute('aria-expanded')).not.toBeNull();
    // Every "Why these numbers?" (the first button is the panel's own toggle).
    for (const b of buttons.slice(1)) fireEvent.click(b);
    await waitFor(() => {
      expect(screen.getAllByRole('list', { name: /^Reasons/ }).length).toBeGreaterThan(0);
    });
    expect(hub.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(within(panel).queryByRole('button', { name: /publish|add|save|apply/i })).toBeNull();
  });

  it('says when the suggestions cannot be loaded', async () => {
    await openSchedule();
    hub.on('GET', STAFFING_URL, {
      status: 403,
      body: { error: { code: 'FORBIDDEN', message: 'Not allowed', retryable: false } },
    });
    fireEvent.click(screen.getByRole('button', { name: /How busy is it usually\?/ }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load the suggestions',
    );
  });
});
