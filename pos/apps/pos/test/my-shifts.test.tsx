import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { MyPlannedShifts } from '@cassidys/contracts';
import { App } from '../src/App';
import { memoryOutbox } from '../src/outbox';
import { MyShifts } from '../src/shifts/MyShifts';
import { clock12, groupShifts, timesLabel } from '../src/shifts/myShiftsView';
import { DEVICE_TOKEN, DOWN, FakeHub, envelope } from './fake-hub';

const MINE = '/v1/shift-plan/mine';
const id = (n: number) => `019a0000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
type Shift = MyPlannedShifts['shifts'][number];
const shift = (n: number, over: Partial<Shift>): Shift => ({
  id: id(n),
  date: '2026-11-10',
  start: '11:00',
  end: '16:00',
  overnight: false,
  role: null,
  note: null,
  ...over,
});
/** Today is Tuesday 2026-11-10; the shop's weeks run Sunday to Saturday. */
const PLAN: MyPlannedShifts = {
  from: '2026-11-10',
  shifts: [
    // Out of order on purpose: the screen sorts by day and time.
    shift(5, { date: '2026-11-29', start: '10:00', end: '14:30' }),
    shift(2, { date: '2026-11-14', start: '17:00', end: '01:00', overnight: true, role: 'Closer' }),
    shift(3, { date: '2026-11-15', start: '09:30', end: '15:00', note: 'Inventory count' }),
    shift(1, { date: '2026-11-10', start: '17:00', end: '21:00', role: 'Driver' }),
    shift(4, { date: '2026-11-10', start: '10:00', end: '13:00' }),
  ],
};

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  // Read-only, and never anyone else's: the only shift call ever made is the person's own.
  for (const call of hub.calls.filter((c) => c.url.startsWith('/v1/shift')))
    expect(`${call.method} ${call.url}`).toBe(`GET ${MINE}`);
  vi.unstubAllGlobals();
});

function mount(onBack = vi.fn()) {
  hub.install();
  render(<MyShifts onBack={onBack} />);
  return onBack;
}

/** Presses a key once React has attached the screen's listeners. */
async function press(key: string): Promise<void> {
  await act(() => Promise.resolve());
  fireEvent.keyDown(window, { key });
}

describe('My shifts: what it shows', () => {
  it('writes times in 12-hour form', () => {
    expect(clock12('00:00')).toBe('12 AM');
    expect(clock12('09:30')).toBe('9:30 AM');
    expect(clock12('12:00')).toBe('12 PM');
    expect(clock12('17:05')).toBe('5:05 PM');
    expect(timesLabel({ start: '17:00', end: '01:00', overnight: true })).toBe(
      '5 PM to 1 AM (ends next day)',
    );
    expect(groupShifts({ from: '2026-11-10', shifts: [] })).toEqual([]);
  });

  it('says so when nothing is published for the person', async () => {
    hub.on('GET', MINE, { status: 200, body: { from: '2026-11-10', shifts: [] } });
    mount();
    expect((await screen.findByText('No shifts published for you yet.')).textContent).toBeTruthy();
    expect(hub.callsTo('GET', MINE)).toHaveLength(1);
  });

  it('groups by week (Sunday to Saturday), then by day, each day in time order', async () => {
    hub.on('GET', MINE, { status: 200, body: PLAN });
    mount();
    await screen.findByRole('heading', { name: /^This week/ });
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'This week · Nov 8 to Nov 14',
      'Next week · Nov 15 to Nov 21',
      'Week of Nov 29 · Nov 29 to Dec 5',
    ]);
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Today · Tuesday, Nov 10',
      'Saturday, Nov 14',
      'Sunday, Nov 15',
      'Sunday, Nov 29',
    ]);
    const thisWeek = screen.getByRole('region', { name: /^This week/ });
    // In page order: today, its two shifts, Saturday, its one shift.
    expect(
      within(thisWeek)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'Today · Tuesday, Nov 1010 AM to 1 PM5 PM to 9 PMDriver',
      '10 AM to 1 PM',
      '5 PM to 9 PMDriver',
      'Saturday, Nov 145 PM to 1 AM (ends next day)Closer',
      '5 PM to 1 AM (ends next day)Closer',
    ]);
  });

  it('marks a shift that passes midnight, with its role and note', async () => {
    hub.on('GET', MINE, { status: 200, body: PLAN });
    mount();
    expect(await screen.findByText('5 PM to 1 AM (ends next day)')).toBeTruthy();
    expect(screen.getByText('Closer')).toBeTruthy();
    expect(screen.getByText('Inventory count')).toBeTruthy();
    // The shift is listed on the day it starts.
    const saturday = screen.getByRole('heading', { name: 'Saturday, Nov 14' }).parentElement;
    expect(saturday?.textContent).toContain('5 PM to 1 AM (ends next day)');
  });

  it('offers no way to change a shift', async () => {
    hub.on('GET', MINE, { status: 200, body: PLAN });
    mount();
    await screen.findByText('5 PM to 1 AM (ends next day)');
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['BackEsc']);
    // Standing alone, the screen makes exactly one call: the person's own published shifts.
    expect(hub.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${MINE}`]);
  });
});

describe('My shifts: when the hub is away, and closing', () => {
  it('shows a plain message and Retry while the hub is away, then the shifts', async () => {
    let up = false;
    hub.on('GET', MINE, () => (up ? { status: 200, body: PLAN } : DOWN));
    mount();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'The hub is not answering, so your shifts cannot be shown right now.',
    );
    up = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('5 PM to 1 AM (ends next day)')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(hub.callsTo('GET', MINE)).toHaveLength(2);
  });

  it('says what went wrong on any other refusal', async () => {
    hub.on('GET', MINE, envelope(401, 'UNAUTHENTICATED', 'Sign in again'));
    mount();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Your shifts could not be loaded.',
    );
  });

  it('closes with Escape and with Back; focus starts on Back', async () => {
    hub.on('GET', MINE, { status: 200, body: PLAN });
    const onBack = mount();
    await screen.findByText('5 PM to 1 AM (ends next day)');
    const back = screen.getByRole('button', { name: 'Back' });
    expect(document.activeElement).toBe(back);
    await press('Escape');
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(2);
  });
});

describe('My shifts in the POS shell', () => {
  const HUB_UP = { status: 200, body: { status: 'ok' } };
  async function signIn() {
    localStorage.setItem('cassidys.pos.deviceToken', DEVICE_TOKEN);
    hub.withAuth().withOrders().on('GET', '/v1/health', HUB_UP);
    hub.on('GET', MINE, { status: 200, body: PLAN });
    hub.install();
    render(<App outbox={memoryOutbox()} />);
    await screen.findByRole('heading', { name: 'Sign in' });
    for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
    await act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      return Promise.resolve();
    });
    await screen.findByRole('heading', { name: 'Start a new order' });
  }

  it('opens from the header beside Sign out and returns where it was opened', async () => {
    await signIn();
    expect(hub.callsTo('GET', MINE)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'My shifts' }));
    expect(await screen.findByText('5 PM to 1 AM (ends next day)')).toBeTruthy();
    // The header button hides while the screen is open.
    expect(screen.queryByRole('button', { name: 'My shifts' })).toBeNull();
    await press('Escape');
    await screen.findByRole('heading', { name: 'Start a new order' });

    // From the open orders board, Back returns to the board.
    fireEvent.click(screen.getByRole('button', { name: /^Orders/ }));
    await screen.findByRole('button', { name: 'My shifts' });
    fireEvent.click(screen.getByRole('button', { name: 'My shifts' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('button', { name: 'My shifts' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Start a new order' })).toBeNull();
  });
});
