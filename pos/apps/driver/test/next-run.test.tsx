import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  DispatchOrder,
  DispatchRunDetail,
  DriverAssignment,
  PlannedRun,
} from '@cassidys/contracts';
import { MyRun } from '../src/MyRun';
import * as api from '../src/api';
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof api>()),
  mine: vi.fn(),
  send: vi.fn(),
  start: vi.fn(),
  feed: vi.fn(),
}));
const session: api.Session = {
  sessionId: 'session',
  deviceId: 'device',
  locationId: 'location',
  employee: { id: 'driver', displayName: 'Driver One' },
  permissions: ['DELIVERY_DISPATCH'],
  idleTimeoutSeconds: 120,
};
const shiftId = '00000000-0000-4000-8000-0000000000aa',
  firstId = '00000000-0000-4000-8000-000000000012',
  secondId = '00000000-0000-4000-8000-000000000013',
  runId = '00000000-0000-4000-8000-0000000000bb';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function order(id: string, displayNumber: number, paid: boolean): DispatchOrder {
  return {
    id,
    revision: 4,
    displayNumber,
    businessDate: '2026-11-14',
    fulfillmentStatus: 'READY',
    paymentStatus: paid ? 'PAID' : 'UNPAID',
    totalCents: paid ? 2450 : 1899,
    promisedAt: null,
    lineCount: 2,
    note: paid ? null : 'Extra napkins',
    customer: {
      name: paid ? 'Synthetic Second' : 'Synthetic First',
      phone: { number: paid ? '+18315550111' : '+18315550100', label: 'Mobile' },
      address: {
        label: 'Home',
        line1: paid ? '9 Test Lane' : '1 A&B Street',
        line2: paid ? '' : 'Unit 2',
        city: 'Test',
        region: 'CA',
        postalCode: '95076',
        country: 'US',
        instructions: paid ? '' : 'Ring bell',
      },
    },
    zone: null,
    location: null,
  };
}
function planned(firstReady = true, version = 3): PlannedRun {
  return {
    shiftId,
    employeeId: 'driver',
    driverName: 'Driver One',
    version,
    locked: false,
    waitMinutes: firstReady ? 0 : 4,
    reason: 'same direction, 0.5 miles apart',
    stops: [
      { order: order(firstId, 12, false), ready: firstReady },
      { order: order(secondId, 13, true), ready: true },
    ],
  };
}
const assignment = (
  next: PlannedRun | null,
  line: DriverAssignment['line'] = null,
  active: DispatchRunDetail | null = null,
): DriverAssignment => ({ active, next, line });
function departed(): DispatchRunDetail {
  return {
    run: {
      id: runId,
      locationId: 'location',
      shiftId,
      employeeId: 'driver',
      version: 1,
      status: 'DEPARTED',
      departedAt: '2026-11-14T18:00:00Z',
      returnedAt: null,
      stops: [
        { orderId: firstId, position: 1, deliveredAt: null },
        { orderId: secondId, position: 2, deliveredAt: null },
      ],
    },
    orders: [
      { ...order(firstId, 12, false), fulfillmentStatus: 'OUT_FOR_DELIVERY' },
      { ...order(secondId, 13, true), fulfillmentStatus: 'OUT_FOR_DELIVERY' },
    ],
  };
}
let refresh: () => void;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  sessionStorage.setItem(api.STAFF, 'synthetic-session');
  vi.mocked(api.mine).mockResolvedValue(assignment(planned()));
  vi.mocked(api.start).mockResolvedValue({ ok: true, runId, runVersion: 1 });
  vi.mocked(api.feed).mockImplementation((_location, changed) => {
    refresh = changed;
    return { close: vi.fn() };
  });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'vibrate');
});
const view = () => render(<MyRun session={session} />);
const startButton = () => screen.findByRole('button', { name: 'Start run' });
async function reload(value: DriverAssignment) {
  vi.mocked(api.mine).mockResolvedValue(value);
  await act(async () => {
    refresh();
    await Promise.resolve();
  });
}
const personal = /Synthetic|A&B Street|Test Lane|1831555|Ring bell|napkins/;

it('shows the next run: stops in drop order, what to collect, and the not-ready mark', async () => {
  vi.mocked(api.mine).mockResolvedValue(assignment(planned(false)));
  view();
  expect(await screen.findByRole('heading', { name: 'Your next run' })).toBeTruthy();
  expect(screen.getByText('2 stops')).toBeTruthy();
  expect(screen.getByText('Order 12 is about 4 min out')).toBeTruthy();
  const stops = screen.getAllByRole('listitem');
  expect(stops).toHaveLength(2);
  const [first, second] = stops as [HTMLElement, HTMLElement];
  expect(within(first).getByRole('heading', { name: 'Stop 1 · #12' })).toBeTruthy();
  expect(within(second).getByRole('heading', { name: 'Stop 2 · #13' })).toBeTruthy();
  expect(within(first).getByText('Synthetic First')).toBeTruthy();
  expect(within(first).getByText('1 A&B Street, Unit 2, Test, CA, 95076, US')).toBeTruthy();
  expect(within(first).getByText('Ring bell')).toBeTruthy();
  expect(within(first).getByText('Extra napkins')).toBeTruthy();
  expect(within(first).getByText('Collect $18.99')).toBeTruthy();
  expect(within(second).getByText('Paid')).toBeTruthy();
  expect(within(first).getByText('Not marked ready: check the rack')).toBeTruthy();
  expect(within(second).queryByText('Not marked ready: check the rack')).toBeNull();
  const map = within(first).getByRole('link', { name: 'Navigate in Google Maps' });
  expect(new URL(map.getAttribute('href') ?? '').searchParams.get('destination')).toBe(
    '1 A&B Street, Unit 2, Test, CA, 95076, US',
  );
  expect(map.getAttribute('href')).not.toContain('Synthetic');
  expect(
    within(second).getByRole('link', { name: 'Call (831) 555-0111' }).getAttribute('href'),
  ).toBe('tel:+18315550111');
  expect(screen.queryByText('No active run assigned.')).toBeNull();
});

it('hides the wait when every stop is up', async () => {
  view();
  await screen.findByRole('heading', { name: 'Your next run' });
  expect(screen.queryByText(/min out/)).toBeNull();
});

it('tells the driver their place in line, or that nothing is assigned', async () => {
  vi.mocked(api.mine).mockResolvedValue(assignment(null, { number: 1, of: 2 }));
  view();
  expect(await screen.findByRole('heading', { name: 'You are next' })).toBeTruthy();
  expect(screen.getByText('Your next run will show up here.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
  await reload(assignment(null, { number: 3, of: 4 }));
  expect(
    await screen.findByRole('heading', { name: 'You are number 3 of 4 in line' }),
  ).toBeTruthy();
  await reload(assignment(null));
  expect(await screen.findByRole('heading', { name: 'No run for you yet' })).toBeTruthy();
  expect(screen.getByText('No active run assigned.')).toBeTruthy();
});

it('starts a run with every stop ready without asking, then shows it as the active run', async () => {
  view();
  const button = await startButton();
  vi.mocked(api.mine).mockResolvedValue(assignment(null, null, departed()));
  fireEvent.click(button);
  expect(screen.queryByText('Is all the food for this run in your bag?')).toBeNull();
  await waitFor(() => {
    expect(api.start).toHaveBeenCalledTimes(1);
  });
  const saved = vi.mocked(api.start).mock.calls[0]?.[0];
  expect(saved?.key).toMatch(UUID);
  expect(saved?.command).toEqual({
    type: 'START',
    shiftId,
    expectedVersion: 3,
    runId: expect.stringMatching(UUID) as unknown,
    foodInHand: false,
  });
  expect(await screen.findByRole('button', { name: 'Mark #12 delivered' })).toBeTruthy();
  expect(api.mine).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('heading', { name: 'Your next run' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
  expect(localStorage.length).toBe(0);
});

it('asks about the bag only when a stop is not marked ready, and only Yes sends food in hand', async () => {
  vi.mocked(api.mine).mockResolvedValue(assignment(planned(false)));
  view();
  fireEvent.click(await startButton());
  const dialog = await screen.findByRole('dialog', {
    name: 'Is all the food for this run in your bag?',
  });
  expect(within(dialog).getByText(/Not marked ready: #12\./)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Not yet' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.start).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
  fireEvent.click(await startButton());
  fireEvent.click(await screen.findByRole('button', { name: 'Yes, start' }));
  await waitFor(() => {
    expect(api.start).toHaveBeenCalledTimes(1);
  });
  expect(vi.mocked(api.start).mock.calls[0]?.[0].command).toMatchObject({
    type: 'START',
    shiftId,
    expectedVersion: 3,
    foodInHand: true,
  });
});

it('keeps the same start across a lost reply and a reload, so a retry cannot start two runs', async () => {
  vi.mocked(api.start).mockRejectedValueOnce(
    new api.HubError(0, 'NETWORK', 'Cannot reach the hub. Reconnect and retry.', true),
  );
  const first = view();
  fireEvent.click(await startButton());
  expect(
    await screen.findByText(
      'Cannot reach the shop hub. Your run has not started. Reconnect and press Start run again.',
    ),
  ).toBeTruthy();
  const saved = vi.mocked(api.start).mock.calls[0]?.[0];
  // The button stays; nothing pretends the run left.
  expect(await startButton()).toBeTruthy();
  expect(screen.queryByRole('button', { name: /delivered/ })).toBeNull();
  // Only ids are kept, and nothing at all in session storage but the staff token.
  expect(localStorage.length).toBe(1);
  expect(JSON.stringify(localStorage)).not.toMatch(personal);
  expect(JSON.stringify(sessionStorage)).not.toMatch(personal);
  expect(Object.keys(sessionStorage)).toEqual([api.STAFF]);
  first.unmount();
  view();
  expect(await screen.findByText(/start was not confirmed/)).toBeTruthy();
  fireEvent.click(await startButton());
  await waitFor(() => {
    expect(api.start).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(api.start).mock.calls[1]?.[0]).toEqual(saved);
});

it('drops the saved start once the run it made shows up as active', async () => {
  vi.mocked(api.start).mockRejectedValueOnce(
    new api.HubError(502, 'UNREADABLE_RESPONSE', 'Hub reply could not be read.', true),
  );
  view();
  fireEvent.click(await startButton());
  await screen.findByText('The hub did not confirm the start. Press Start run again to check.');
  const saved = vi.mocked(api.start).mock.calls[0]?.[0];
  if (!saved) throw new Error('No start sent');
  const active = departed();
  active.run.id = saved.command.runId;
  await reload(assignment(null, null, active));
  await screen.findByRole('button', { name: 'Mark #12 delivered' });
  expect(localStorage.length).toBe(0);
});

it('reloads and tells the driver when the run changed under them', async () => {
  vi.mocked(api.start).mockRejectedValueOnce(
    new api.HubError(409, 'PLAN_CHANGED', 'The plan changed.', false),
  );
  view();
  fireEvent.click(await startButton());
  expect(await screen.findByText('Your run changed. Check it again.')).toBeTruthy();
  expect(api.mine).toHaveBeenCalledTimes(2);
  expect(localStorage.length).toBe(0);
  // A new press is a new start, not the refused one.
  fireEvent.click(await startButton());
  await waitFor(() => {
    expect(api.start).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(api.start).mock.calls[1]?.[0].key).not.toBe(
    vi.mocked(api.start).mock.calls[0]?.[0].key,
  );
});

it('shows the hub refusal when a stop is not marked ready and keeps nothing saved', async () => {
  vi.mocked(api.start).mockRejectedValueOnce(
    new api.HubError(422, 'NOT_MARKED_READY', 'Order #12 is not marked ready.', false),
  );
  view();
  fireEvent.click(await startButton());
  expect(await screen.findByText('Order #12 is not marked ready.')).toBeTruthy();
  expect(localStorage.length).toBe(0);
  expect(await startButton()).toBeTruthy();
});

it('buzzes when a run appears and when its stops change, not on an identical refresh', async () => {
  const vibrate = vi.fn(() => true);
  Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true });
  vi.mocked(api.mine).mockResolvedValue(assignment(null, { number: 1, of: 1 }));
  view();
  await screen.findByRole('heading', { name: 'You are next' });
  expect(vibrate).not.toHaveBeenCalled();
  await reload(assignment(planned()));
  expect(await screen.findByText('New run assigned')).toBeTruthy();
  expect(vibrate).toHaveBeenCalledTimes(1);
  expect(vibrate).toHaveBeenCalledWith([200, 100, 200]);
  expect(screen.getByText('New run assigned').getAttribute('aria-live')).toBe('polite');
  // Same stops, only the version moved (a lock): not news.
  await reload(assignment(planned(true, 4)));
  await screen.findByRole('heading', { name: 'Your next run' });
  expect(vibrate).toHaveBeenCalledTimes(1);
  const swapped = planned();
  swapped.stops.reverse();
  await reload(assignment(swapped));
  expect(await screen.findByText('Your run changed')).toBeTruthy();
  expect(vibrate).toHaveBeenCalledTimes(2);
});

it('does not buzz for the run already there when the page opens', async () => {
  const vibrate = vi.fn(() => true);
  Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true });
  view();
  await screen.findByRole('heading', { name: 'Your next run' });
  expect(vibrate).not.toHaveBeenCalled();
});

it('still announces a new run on a phone without vibration', async () => {
  expect('vibrate' in navigator).toBe(false);
  vi.mocked(api.mine).mockResolvedValue(assignment(null));
  view();
  await screen.findByRole('heading', { name: 'No run for you yet' });
  await reload(assignment(planned()));
  expect(await screen.findByText('New run assigned')).toBeTruthy();
});

it('also survives a vibration that throws', async () => {
  Object.defineProperty(navigator, 'vibrate', {
    value: () => {
      throw new Error('blocked');
    },
    configurable: true,
  });
  vi.mocked(api.mine).mockResolvedValue(assignment(null));
  view();
  await screen.findByRole('heading', { name: 'No run for you yet' });
  await reload(assignment(planned()));
  expect(await screen.findByText('New run assigned')).toBeTruthy();
});

it('refreshes when the page becomes visible again', async () => {
  view();
  await screen.findByRole('heading', { name: 'Your next run' });
  expect(api.mine).toHaveBeenCalledTimes(1);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
  expect(api.mine).toHaveBeenCalledTimes(2);
});

it('never shows a planned run that belongs to another driver', async () => {
  vi.mocked(api.mine).mockResolvedValue(
    assignment({ ...planned(), employeeId: 'someone-else', driverName: 'Other Driver' }),
  );
  view();
  expect(await screen.findByText('Run access changed. Refresh or sign in again.')).toBeTruthy();
  expect(screen.queryByText('Synthetic First')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
});

it('ignores a planned run while a run is on the road', async () => {
  vi.mocked(api.mine).mockResolvedValue(assignment(planned(), null, departed()));
  view();
  await screen.findByRole('button', { name: 'Mark #12 delivered' });
  expect(screen.queryByRole('heading', { name: 'Your next run' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
});

it('drops the planned run from the screen on a denial', async () => {
  view();
  await screen.findByText('Synthetic First');
  vi.mocked(api.mine).mockRejectedValue(new api.HubError(403, 'DENIED', 'Permission denied'));
  await act(async () => {
    refresh();
    await Promise.resolve();
  });
  await screen.findByText('Permission denied');
  expect(screen.queryByText('Synthetic First')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
});
