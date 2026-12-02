import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DispatchBoard as Board, RouteSuggestionsResponse } from '@cassidys/contracts';
import { DispatchBoard } from '../src/dispatch/DispatchBoard';
import { getDispatchBoard, sendDispatchCommand } from '../src/api/dispatch';
import { getDriverRoster } from '../src/api/driver-shifts';
import { openDispatchBoardFeed } from '../src/api/realtime';
import { getRouteSuggestions } from '../src/api/route-suggestions';
import { ApiError } from '../src/api/request';
vi.mock('../src/api/dispatch', () => ({ getDispatchBoard: vi.fn(), sendDispatchCommand: vi.fn() }));
vi.mock('../src/api/driver-shifts', () => ({ getDriverRoster: vi.fn() }));
vi.mock('../src/api/realtime', () => ({ openDispatchBoardFeed: vi.fn() }));
vi.mock('../src/api/route-suggestions', () => ({ getRouteSuggestions: vi.fn() }));

const employeeId = '11111111-1111-4111-8111-111111111111',
  shiftId = '22222222-2222-4222-8222-222222222222',
  runId = '33333333-3333-4333-8333-333333333333';
const orderId = (n: number) => `00000000-0000-4000-8000-00000000000${String(n)}`;
function board(): Board {
  return {
    asOf: '2026-11-08T20:00:00Z',
    readyOrders: [1, 2, 3, 4].map((n) => ({
      id: orderId(n),
      revision: 4,
      displayNumber: 100 + n,
      businessDate: '2026-11-08',
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      totalCents: 2005,
      promisedAt: '2026-11-08T20:30:00Z',
      lineCount: 1,
      note: null,
      customer: null,
      zone: null,
      location: null,
    })),
    runs: [],
    truncated: { orders: false, runs: false },
  };
}
const stop = (n: number, revision = 4) => ({
  orderId: orderId(n),
  revision,
  displayNumber: 100 + n,
});
function suggestions(revision = 4): RouteSuggestionsResponse {
  return {
    status: 'OK',
    asOf: '2026-11-08T20:00:00Z',
    truncated: false,
    suggestions: [
      {
        kind: 'LATE',
        stops: [stop(4, revision)],
        spreadMeters: 0,
        waitMinutes: 0,
        reason: 'late, send now',
      },
      {
        kind: 'RUN',
        stops: [stop(3, revision), stop(1, revision)],
        spreadMeters: 800,
        waitMinutes: 0,
        reason: 'same direction, 0.5 miles apart',
      },
      {
        kind: 'ALONE',
        stops: [stop(2, revision)],
        spreadMeters: 0,
        waitMinutes: 0,
        reason: 'nothing else close in the same direction',
      },
    ],
  };
}
const mount = () =>
  render(
    <DispatchBoard
      employeeId={employeeId}
      deviceId="device"
      locationId="location"
      onBack={vi.fn()}
    />,
  );
const nextRun = () => {
  const list = document.querySelector('.pos-dispatch-selection');
  if (!(list instanceof HTMLElement)) throw new Error('Missing selection list');
  return within(list)
    .queryAllByRole('listitem')
    .map((item) => item.querySelector('strong')?.textContent);
};
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(getDispatchBoard).mockResolvedValue(board());
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE' },
      },
    ],
    truncated: false,
  });
  vi.mocked(openDispatchBoardFeed).mockReturnValue({ close: vi.fn() });
  vi.mocked(sendDispatchCommand).mockResolvedValue({ runId, version: 1 });
  vi.mocked(getRouteSuggestions).mockResolvedValue(suggestions());
});
afterEach(() => vi.restoreAllMocks());

it('shows runs and late orders in a strip, and leaves single orders to the board', async () => {
  mount();
  await screen.findByText('Suggested: #103 → #101 (same direction, 0.5 miles apart)');
  expect(screen.getByText('Suggested: #104 (late, send now)')).toBeTruthy();
  expect(screen.queryByText(/Suggested: #102/)).toBeNull();
});

it('Use fills the selection with exactly the suggested orders in drop order and assigns nothing', async () => {
  mount();
  // A manual pick is replaced, not added to.
  fireEvent.click(await screen.findByRole('button', { name: 'Add #102' }));
  expect(nextRun()).toEqual(['#102']);
  fireEvent.click(await screen.findByRole('button', { name: 'Use #103 → #101' }));
  expect(nextRun()).toEqual(['#103', '#101']);
  expect(screen.getByText('Next run · 2/3 stops')).toBeTruthy();
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  // No driver is chosen for the dispatcher; departure still needs a driver and a review.
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review departure' }).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Choose Driver One' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review departure' }));
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toMatchObject({
    type: 'DEPART',
    shiftId,
    expectedShiftVersion: 1,
    stops: [
      { orderId: orderId(3), expectedRevision: 4 },
      { orderId: orderId(1), expectedRevision: 4 },
    ],
  });
});

it('cannot use a suggestion whose orders changed on the board', async () => {
  vi.mocked(getRouteSuggestions).mockResolvedValue(suggestions(3));
  mount();
  const use = await screen.findByRole<HTMLButtonElement>('button', { name: 'Use #103 → #101' });
  expect(use.disabled).toBe(true);
  fireEvent.click(use);
  expect(nextRun()).toEqual([]);
});

it.each([
  ['the hub is away', () => Promise.reject(new ApiError(0, 'NETWORK', 'Cannot reach the hub'))],
  ['the call fails', () => Promise.reject(new ApiError(503, 'ROUTE_SUGGESTIONS_UNAVAILABLE', 'x'))],
  ['it is denied', () => Promise.reject(new ApiError(403, 'PERMISSION_DENIED', 'x'))],
  ['suggestions are off', () => Promise.resolve({ status: 'OFF' } as const)],
  ['the shop is not set up', () => Promise.resolve({ status: 'NOT_CONFIGURED' } as const)],
])('shows no strip and the board works as before when %s', async (_name, answer) => {
  vi.mocked(getRouteSuggestions).mockImplementation(answer);
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Add #101' }));
  await waitFor(() => {
    expect(getRouteSuggestions).toHaveBeenCalled();
  });
  expect(screen.queryByText(/Suggested:/)).toBeNull();
  expect(screen.queryByRole('region', { name: 'Suggested runs' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(nextRun()).toEqual(['#101']);
});

it('drops the strip when the board itself cannot be read', async () => {
  vi.mocked(getDispatchBoard).mockRejectedValue(new ApiError(0, 'NETWORK', 'Cannot reach the hub'));
  mount();
  await screen.findByRole('alert');
  expect(screen.queryByText(/Suggested:/)).toBeNull();
});
