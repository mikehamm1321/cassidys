import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { PlannedShift, ShiftPlanWeek } from '@cassidys/contracts';
import { addDays, businessDate } from '../src/api/reports';
import { clockLabel, dayHead } from '../src/api/shift-plan';
import { weekStart } from '../src/api/time-clock';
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
const BEN = '019a0000-0000-7000-8000-0000000000a2';
const CLOSE = '019a0000-0000-7000-8000-0000000000b1';
const EARLY = '019a0000-0000-7000-8000-0000000000b2';
const NEW = '019a0000-0000-7000-8000-0000000000b3';
// The tab opens on next week.
const FROM = addDays(weekStart(businessDate(new Date())), 7);
const WEEK_URL = `/v1/shift-plan/weeks/${FROM}`;
const PUBLISH_URL = `${WEEK_URL}/publish`;

function shift(over: Partial<PlannedShift>): PlannedShift {
  return {
    id: CLOSE,
    employeeId: ANA,
    date: addDays(FROM, 5),
    start: '17:00',
    end: '01:00',
    overnight: true,
    role: 'Closer',
    note: null,
    state: 'DRAFT',
    revision: 1,
    ...over,
  };
}
function week(over: Partial<ShiftPlanWeek> = {}): ShiftPlanWeek {
  return {
    weekStart: FROM,
    weekEnd: addDays(FROM, 6),
    timeZone: 'America/Los_Angeles',
    published: null,
    draftCount: 2,
    employees: [
      { id: ANA, displayName: 'Ana', active: true },
      { id: BEN, displayName: 'Ben', active: true },
    ],
    shifts: [
      shift({}),
      shift({
        id: EARLY,
        date: addDays(FROM, 6),
        start: '00:00',
        end: '06:00',
        overnight: false,
        role: null,
      }),
    ],
    unavailable: [],
    conflicts: [
      {
        code: 'SHIFT_OVERLAP',
        shiftId: CLOSE,
        otherShiftId: EARLY,
        employeeId: ANA,
        message: 'Ana has two shifts at the same time',
      },
    ],
    ...over,
  };
}

function withPlan(plan: ShiftPlanWeek = week()) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', WEEK_URL, { status: 200, body: plan });
}

async function openTab() {
  fireEvent.click(await navItem('Schedule'));
  return screen.findByRole('table', { name: 'Shifts this week' });
}

describe('schedule for managers (M9-T09a)', () => {
  it('is a tab only for staff with TIME_MANAGE', async () => {
    hub.withDraft(smallMenu()).withPublished(smallMenu()).install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Schedule')).toBeNull();
  });

  it('shows next week as a grid with drafts, overnight shifts and the warnings', async () => {
    withPlan().install();
    renderApp();
    const grid = await openTab();
    expect(hub.calls.at(-1)?.url).toBe(WEEK_URL);
    expect(
      within(grid)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Person', ...Array.from({ length: 7 }, (_, i) => dayHead(addDays(FROM, i)))]);
    const close = within(grid).getByRole('button', {
      name: `Ana ${dayHead(addDays(FROM, 5))} 5 PM to 1 AM, not published, has a warning`,
    });
    expect(close.textContent).toContain('(next day)');
    expect(close.textContent).toContain('Closer');
    expect(
      within(screen.getByRole('region', { name: 'Warnings' })).getByText(
        'Ana has two shifts at the same time',
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Not published yet\. 2 shifts not published yet\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '← Previous week' }));
    await waitFor(() => {
      expect(hub.calls.at(-1)?.url).toBe(`/v1/shift-plan/weeks/${addDays(FROM, -7)}`);
    });
  });

  it('adds a shift; pressing Save twice sends one key, so the hub makes one shift', async () => {
    withPlan().on('POST', '/v1/shift-plan/shifts', () => ({
      status: 201,
      body: shift({
        id: NEW,
        employeeId: BEN,
        date: addDays(FROM, 1),
        start: '10:00',
        end: '16:00',
        overnight: false,
        role: null,
      }),
    }));
    hub.install();
    renderApp();
    const grid = await openTab();
    fireEvent.click(
      within(grid).getByRole('button', {
        name: `Add a shift for Ben on ${dayHead(addDays(FROM, 1))}`,
      }),
    );
    const form = screen.getByRole('form', { name: 'Add a shift for Ben' });
    // Without times nothing is sent.
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Enter a start and an end time',
    );
    fireEvent.change(within(form).getByLabelText('Start'), { target: { value: '10:00' } });
    fireEvent.change(within(form).getByLabelText(/^End/), { target: { value: '16:00' } });
    const save = within(form).getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => {
      expect(screen.queryByRole('form', { name: 'Add a shift for Ben' })).toBeNull();
    });
    const posts = hub.callsTo('POST', '/v1/shift-plan/shifts');
    expect(posts.length).toBeGreaterThanOrEqual(1);
    expect(new Set(posts.map((p) => p.headers['idempotency-key'])).size).toBe(1);
    expect(posts[0]?.body).toEqual({
      employeeId: BEN,
      date: addDays(FROM, 1),
      start: '10:00',
      end: '16:00',
      role: null,
      note: null,
    });
  });

  it('publishing with warnings asks first, then sends the acknowledgement with the same key', async () => {
    let n = 0;
    withPlan().on('POST', PUBLISH_URL, (call) => {
      n += 1;
      if ((call.body as { acknowledgeConflicts?: boolean }).acknowledgeConflicts !== true)
        return envelope(409, 'SHIFT_PLAN_CONFLICTS', 'This week has warnings', {
          details: { conflicts: week().conflicts },
        });
      return {
        status: 200,
        body: week({
          draftCount: 0,
          published: { at: '2026-11-10T18:00:00.000Z', byName: 'Manager' },
          shifts: week().shifts.map((s) => ({ ...s, state: 'PUBLISHED' as const })),
        }),
      };
    });
    hub.install();
    renderApp();
    await openTab();
    fireEvent.click(screen.getByRole('button', { name: 'Publish week' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Publish with warnings' });
    expect(within(ask).getByText('Ana has two shifts at the same time')).toBeTruthy();
    expect(n).toBe(1);
    fireEvent.click(within(ask).getByRole('button', { name: 'Publish anyway' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', PUBLISH_URL)).toHaveLength(2);
    });
    const [first, second] = hub.callsTo('POST', PUBLISH_URL);
    expect(first?.body).toEqual({});
    expect(second?.body).toEqual({ acknowledgeConflicts: true });
    expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
  });

  it('changes a published shift at the revision seen, and says staff see it at once', async () => {
    const published = week({
      draftCount: 0,
      conflicts: [],
      published: { at: '2026-11-10T18:00:00.000Z', byName: 'Manager' },
      shifts: [shift({ state: 'PUBLISHED', revision: 3 })],
    });
    withPlan(published).on('PUT', `/v1/shift-plan/shifts/${CLOSE}`, () => ({
      status: 200,
      body: shift({ state: 'PUBLISHED', revision: 4, end: '23:30', overnight: false }),
    }));
    hub.install();
    renderApp();
    const grid = await openTab();
    expect(screen.getByText('No warnings this week.')).toBeTruthy();
    fireEvent.click(
      within(grid).getByRole('button', {
        name: `Ana ${dayHead(addDays(FROM, 5))} ${clockLabel('17:00')} to ${clockLabel('01:00')}`,
      }),
    );
    const form = screen.getByRole('form', { name: "Change Ana's shift" });
    expect(within(form).getByText(/staff see a change at once/)).toBeTruthy();
    fireEvent.change(within(form).getByLabelText(/^End/), { target: { value: '23:30' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', `/v1/shift-plan/shifts/${CLOSE}`)).toHaveLength(1);
    });
    expect(hub.callsTo('PUT', `/v1/shift-plan/shifts/${CLOSE}`)[0]?.body).toEqual({
      employeeId: ANA,
      date: addDays(FROM, 5),
      start: '17:00',
      end: '23:30',
      role: 'Closer',
      note: null,
      expectedRevision: 3,
    });
  });

  it('sets when someone cannot work', async () => {
    withPlan().on('PUT', `/v1/shift-plan/availability/${BEN}`, (call) => ({
      status: 200,
      body: {
        unavailable: (call.body as { unavailable: object[] }).unavailable.map((u) => ({
          ...u,
          id: '019a0000-0000-7000-8000-0000000000c1',
          employeeId: BEN,
        })),
      },
    }));
    hub.install();
    renderApp();
    await openTab();
    fireEvent.click(screen.getByRole('button', { name: 'When Ben cannot work' }));
    const form = screen.getByRole('form', { name: 'When Ben cannot work' });
    fireEvent.click(within(form).getByRole('button', { name: 'Add a time' }));
    const row = within(form).getByRole('group', { name: 'Time 1' });
    fireEvent.change(within(row).getByLabelText('Day'), { target: { value: '2' } });
    fireEvent.click(within(row).getByLabelText('All day'));
    fireEvent.change(within(row).getByLabelText('From'), { target: { value: '09:00' } });
    fireEvent.change(within(row).getByLabelText('To'), { target: { value: '15:00' } });
    fireEvent.change(within(row).getByLabelText('Note'), { target: { value: 'School' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', `/v1/shift-plan/availability/${BEN}`)).toHaveLength(1);
    });
    expect(hub.callsTo('PUT', `/v1/shift-plan/availability/${BEN}`)[0]?.body).toEqual({
      unavailable: [{ weekday: 2, date: null, start: '09:00', end: '15:00', note: 'School' }],
    });
  });

  const closeButton = (grid: HTMLElement) =>
    within(grid).getByRole('button', {
      name: new RegExp(`^Ana ${dayHead(addDays(FROM, 5))} ${clockLabel('17:00')} to`),
    });

  // Backlog 9: a shift being changed joins the shared "Leave without saving?".
  it('asks before leaving a changed shift; another shift asks too; Cancel asks nothing', async () => {
    withPlan().install();
    renderApp();
    const grid = await openTab();
    fireEvent.click(closeButton(grid));
    const end = () =>
      within(
        screen.getByRole('form', { name: "Change Ana's shift" }),
      ).getByLabelText<HTMLInputElement>(/^End/);
    fireEvent.change(end(), { target: { value: '23:30' } });
    await expectAskedAndStay('Editor', 'the shift for Ana on Fri');
    expect(end().value).toBe('23:30');
    // Opening the other shift in its place asks too.
    fireEvent.click(within(grid).getByRole('button', { name: /^Ana .* 12 AM to 6 AM/ }));
    const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(end().value).toBe('23:30');
    // Typed back as it was: nothing to lose.
    fireEvent.change(end(), { target: { value: '01:00' } });
    await expectLeavesFreely('Editor', 'Menu: Editor');
  });

  // Backlog 10: deleting a shift is done on the hub at once, so it asks first.
  it('Delete shift asks, naming the shift, with Cancel focused; Cancel keeps it', async () => {
    withPlan().on('DELETE', `/v1/shift-plan/shifts/${CLOSE}`, { status: 204 });
    hub.install();
    renderApp();
    const grid = await openTab();
    fireEvent.click(closeButton(grid));
    const form = screen.getByRole('form', { name: "Change Ana's shift" });
    const remove = within(form).getByRole('button', { name: 'Delete shift' });
    remove.focus();
    fireEvent.click(remove);
    const ask = await screen.findByRole('alertdialog', { name: 'Delete this shift?' });
    expect(ask.textContent).toContain('Ana, Fri 5:00 PM to 1:00 AM');
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Cancel' }));
    // Everything behind the question is out of reach while it is open.
    expect(grid.closest('[inert]')).not.toBeNull();
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(hub.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    expect(grid.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(remove);

    // Escape keeps it too.
    fireEvent.click(remove);
    fireEvent.keyDown(
      within(await screen.findByRole('alertdialog', { name: 'Delete this shift?' })).getByRole(
        'button',
        { name: 'Cancel' },
      ),
      { key: 'Escape' },
    );
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(screen.getByRole('form', { name: "Change Ana's shift" })).toBeTruthy();

    fireEvent.click(remove);
    const again = await screen.findByRole('alertdialog', { name: 'Delete this shift?' });
    fireEvent.click(within(again).getByRole('button', { name: 'Delete shift' }));
    await waitFor(() => {
      expect(hub.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    });
    expect(hub.calls.find((c) => c.method === 'DELETE')?.url).toBe(
      `/v1/shift-plan/shifts/${CLOSE}?expectedRevision=1`,
    );
  });
});
