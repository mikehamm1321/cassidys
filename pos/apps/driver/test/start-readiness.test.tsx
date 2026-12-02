import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// Q-82 (owner, 2026-11-22): the phone says what is missing before a run can start.
import { act, fireEvent, render, screen } from '@testing-library/react';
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

it('says what is missing when no run is planned because the driver is not clocked in or has no bank', async () => {
  vi.mocked(api.mine).mockResolvedValue({ ...assignment(null), needs: ['CLOCK_IN', 'CASH_BANK'] });
  view();
  expect(await screen.findByText('You cannot start a run yet.')).toBeTruthy();
  expect(
    screen.getByText('You are not clocked in. Clock in on the Time clock at the shop.'),
  ).toBeTruthy();
  expect(
    screen.getByText('You have no cash bank yet. Ask a manager for your starting bank.'),
  ).toBeTruthy();
  expect(screen.queryByText('No active run assigned.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
  // Once both are done the usual words come back.
  await reload(assignment(null));
  expect(await screen.findByText('No active run assigned.')).toBeTruthy();
  expect(screen.queryByText('You cannot start a run yet.')).toBeNull();
});

it.each([
  [
    'DRIVER_BANK_NOT_ISSUED',
    'Give Driver One their cash bank first (Drivers, Driver One, Issue bank).',
  ],
  ['DRIVER_NOT_CLOCKED_IN', 'Driver One is not clocked in. Clock in first.'],
])(
  'a Start refused with %s shows the hub’s words, not "your run changed", and keeps nothing',
  async (code, words) => {
    vi.mocked(api.start).mockRejectedValueOnce(new api.HubError(409, code, words, false));
    view();
    fireEvent.click(await startButton());
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByText('Your run changed. Check it again.')).toBeNull();
    expect(localStorage.length).toBe(0);
  },
);

it('a planned run still shows every stop in full, with what is missing beside Start', async () => {
  vi.mocked(api.mine).mockResolvedValue({ ...assignment(planned()), needs: ['CASH_BANK'] });
  view();
  await startButton();
  // Q-82 answer 3: nothing hidden before the run starts.
  expect(screen.getByText('1 A&B Street, Unit 2, Test, CA, 95076, US')).toBeTruthy();
  expect(screen.getByText('Ring bell')).toBeTruthy();
  expect(
    screen.getByText('You have no cash bank yet. Ask a manager for your starting bank.'),
  ).toBeTruthy();
});
