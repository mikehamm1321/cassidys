import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DispatchBoard as Board, DispatchRunDetail } from '@cassidys/contracts';
import { DispatchBoard } from '../src/dispatch/DispatchBoard';
import { getDispatchBoard, sendDispatchCommand } from '../src/api/dispatch';
import { getDriverRoster } from '../src/api/driver-shifts';
import { openDispatchBoardFeed } from '../src/api/realtime';
import { ApiError } from '../src/api/request';
import { dispatchPendingKey, readDispatchPending } from '../src/dispatch/pending';
vi.mock('../src/api/dispatch', () => ({ getDispatchBoard: vi.fn(), sendDispatchCommand: vi.fn() }));
vi.mock('../src/api/driver-shifts', () => ({ getDriverRoster: vi.fn() }));
vi.mock('../src/api/realtime', () => ({ openDispatchBoardFeed: vi.fn() }));
const employeeId = '11111111-1111-4111-8111-111111111111',
  shiftId = '22222222-2222-4222-8222-222222222222',
  runId = '33333333-3333-4333-8333-333333333333';
function board(): Board {
  return {
    asOf: '2026-11-08T20:00:00Z',
    readyOrders: [1, 2, 3, 4].map((n) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      revision: 4,
      displayNumber: 100 + n,
      businessDate: '2026-11-08',
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      totalCents: 2005,
      promisedAt: '2026-11-08T19:55:00Z',
      lineCount: 1,
      note: null,
      customer: {
        name: `Guest ${n}`,
        address: {
          label: 'Home',
          line1: `${n} Test Street`,
          line2: '',
          city: 'Test',
          region: 'CA',
          postalCode: '95076',
          country: 'US',
          instructions: 'Knock twice',
        },
      },
      zone: { id: 'nearby', name: 'Nearby' },
      location: null,
    })),
    runs: [],
    truncated: { orders: false, runs: false },
  };
}
function firstOrder() {
  const order = board().readyOrders[0];
  if (!order) throw new Error('Missing test order');
  return order;
}
function run(): DispatchRunDetail {
  return {
    run: {
      id: runId,
      locationId: employeeId,
      shiftId,
      employeeId,
      version: 1,
      status: 'DEPARTED',
      departedAt: '2026-11-08T19:50:00Z',
      returnedAt: null,
      stops: [{ orderId: firstOrder().id, position: 1, deliveredAt: null }],
    },
    orders: [{ ...firstOrder(), revision: 5, fulfillmentStatus: 'OUT_FOR_DELIVERY' }],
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
});
afterEach(() => vi.restoreAllMocks());
async function selectGroup() {
  fireEvent.click(await screen.findByRole('button', { name: 'Add #101' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add #102' }));
  fireEvent.click(screen.getByRole('button', { name: 'Choose Driver One' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review departure' }));
}
it.each(['RETRY', 'CANCEL'] as const)(
  'requires a manager reason for %s and retains the exact resolution after a lost reply',
  async (outcome) => {
    const failed = run();
    failed.run.stops = failed.run.stops.map((s) => ({
      ...s,
      failure: { reportedAt: '2026-11-08T20:00:00Z', reason: 'No answer' },
    }));
    vi.mocked(getDispatchBoard).mockResolvedValue({ ...board(), readyOrders: [], runs: [failed] });
    vi.mocked(sendDispatchCommand).mockRejectedValueOnce(new ApiError(0, 'NETWORK', 'Lost reply'));
    const first = mount();
    const verb = outcome === 'RETRY' ? 'Retry delivery' : 'Cancel delivery';
    fireEvent.click(await screen.findByRole('button', { name: `${verb} #101` }));
    const name = outcome === 'RETRY' ? 'Confirm retry' : 'Confirm cancellation';
    expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: ' Manager decision ' } });
    if (outcome === 'RETRY') {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('I confirmed the food is ready for another delivery'));
    }
    fireEvent.click(screen.getByRole('button', { name }));
    await screen.findByText('Cannot reach the hub. Check the network and try again.');
    const saved = readDispatchPending(dispatchPendingKey(employeeId, 'device'));
    expect(saved?.command).toEqual({
      type: `RESOLVE_${outcome}`,
      runId,
      expectedVersion: 1,
      orderId: firstOrder().id,
      expectedRevision: 5,
      reason: 'Manager decision',
      ...(outcome === 'RETRY' ? { foodReady: true } : {}),
    });
    first.unmount();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry saved dispatch change' }));
    await waitFor(() => {
      expect(sendDispatchCommand).toHaveBeenCalledTimes(2);
    });
    expect(vi.mocked(sendDispatchCommand).mock.calls[1]?.[0]).toEqual(saved);
  },
);
it('allows return after resolution and removes old contact details and delivery actions', async () => {
  const resolved = run();
  resolved.run.stops = resolved.run.stops.map((s) => ({
    ...s,
    failure: { reportedAt: '2026-11-08T20:00:00Z', reason: 'No answer' },
    resolution: { outcome: 'CANCEL', resolvedAt: '2026-11-08T20:01:00Z', reason: 'Cancelled' },
  }));
  vi.mocked(getDispatchBoard).mockResolvedValue({ ...board(), readyOrders: [], runs: [resolved] });
  mount();
  await screen.findByText('Cancelled by manager');
  expect(screen.queryByText(/Guest 1/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Mark #101 delivered' })).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Return Driver One' }).disabled,
  ).toBe(false);
});
it('clears stale board contacts before fallible cleanup of a conflicting report', async () => {
  vi.mocked(getDispatchBoard).mockResolvedValue({ ...board(), readyOrders: [], runs: [run()] });
  vi.mocked(sendDispatchCommand).mockRejectedValueOnce(
    new ApiError(409, 'CONFLICT', 'Run changed'),
  );
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Report problem with #101' }));
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'No answer' } });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new Error('Storage blocked');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm failure report' }));
  await screen.findByText(
    'Could not update the saved dispatch request. Keep it for recovery and retry when local storage is available.',
  );
  expect(screen.queryByText(/Guest 1/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Retry saved dispatch change' })).toBeTruthy();
});
it('shows hub totals, late/zone/contact details and limits groups to three explicit stops', async () => {
  mount();
  await screen.findByRole('button', { name: 'Add #101' });
  expect(screen.getAllByText(/\$20\.05/)).toHaveLength(4);
  expect(screen.getAllByText(/Late/).length).toBeGreaterThan(0);
  expect(screen.getAllByText('Nearby').length).toBeGreaterThan(0);
  for (const n of [101, 102, 103])
    fireEvent.click(screen.getByRole('button', { name: `Add #${n}` }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add #104' }).disabled).toBe(true);
  expect(sendDispatchCommand).not.toHaveBeenCalled();
});
it('requires confirmation and sends the reviewed stop order and exact expected revisions', async () => {
  mount();
  await selectGroup();
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toMatchObject({
    type: 'DEPART',
    shiftId,
    expectedShiftVersion: 1,
    stops: board()
      .readyOrders.slice(0, 2)
      .map((o) => ({ orderId: o.id, expectedRevision: 4 })),
  });
});
it('persists an uncertain command across reload and retries the same key and body', async () => {
  vi.mocked(sendDispatchCommand).mockRejectedValueOnce(new Error('Reply lost'));
  const first = mount();
  await selectGroup();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  await screen.findByRole('button', { name: 'Retry saved dispatch change' });
  const saved = readDispatchPending(dispatchPendingKey(employeeId, 'device'));
  expect(saved).toBeDefined();
  first.unmount();
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry saved dispatch change' }));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[1]?.[0]).toEqual(saved);
  await waitFor(() => {
    expect(readDispatchPending(dispatchPendingKey(employeeId, 'device'))).toBeUndefined();
  });
});
it('blocks changed selections until explicitly reviewed rather than silently adopting a new revision', async () => {
  mount();
  await selectGroup();
  const changed = board();
  changed.readyOrders = changed.readyOrders.map((order, i) =>
    i === 0 ? { ...order, revision: 5 } : order,
  );
  vi.mocked(getDispatchBoard).mockResolvedValue(changed);
  await act(() => {
    vi.mocked(openDispatchBoardFeed).mock.calls[0]?.[0].onRefresh();
    return Promise.resolve();
  });
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm departure' }).disabled,
  ).toBe(true);
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  expect((await screen.findAllByText(/selection changed/i)).length).toBeGreaterThan(0);
});
it('blocks writes when local storage fails', async () => {
  mount();
  await selectGroup();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Full');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  await screen.findByText(/Could not save the dispatch request/);
  expect(sendDispatchCommand).not.toHaveBeenCalled();
});
it('purges customer data after a denied read even when an older request finishes later', async () => {
  mount();
  await screen.findByText(/Guest 1/);
  let resolve: (value: Board) => void = () => undefined;
  const older = new Promise<Board>((r) => {
    resolve = r;
  });
  vi.mocked(getDispatchBoard)
    .mockReturnValueOnce(older)
    .mockRejectedValueOnce(new ApiError(403, 'PERMISSION_DENIED', 'Access removed'));
  const refresh = vi.mocked(openDispatchBoardFeed).mock.calls[0]?.[0].onRefresh;
  if (!refresh) throw new Error('Missing refresh callback');
  await act(() => {
    refresh();
    refresh();
    return Promise.resolve();
  });
  await screen.findByText('Access removed');
  await act(() => {
    resolve(board());
    return Promise.resolve();
  });
  expect(screen.queryByText(/Guest 1/)).toBeNull();
});
it('confirms delivery and refuses return while a stop is unresolved', async () => {
  vi.mocked(getDispatchBoard).mockResolvedValue({ ...board(), readyOrders: [], runs: [run()] });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Mark #101 delivered' }));
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delivery' }));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toEqual({
    type: 'DELIVER',
    runId,
    expectedVersion: 1,
    orderId: firstOrder().id,
    expectedRevision: 5,
  });
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Return Driver One' }).disabled,
  ).toBe(true);
});
it('preserves the dispatcher’s explicit stop ordering in the departure command', async () => {
  mount();
  await selectGroup();
  fireEvent.click(screen.getByRole('button', { name: 'Keep reviewing' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move #102 earlier' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review departure' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toMatchObject({
    stops: board()
      .readyOrders.slice(0, 2)
      .reverse()
      .map((o) => ({ orderId: o.id, expectedRevision: 4 })),
  });
});
it('requires a distinct confirmation before returning a fully delivered run', async () => {
  const detail = run();
  detail.run.version = 2;
  detail.run.stops = detail.run.stops.map((stop) => ({
    ...stop,
    deliveredAt: '2026-11-08T20:01:00Z',
  }));
  detail.orders = detail.orders.map((order) => ({
    ...order,
    revision: 6,
    fulfillmentStatus: 'DELIVERED',
  }));
  vi.mocked(getDispatchBoard).mockResolvedValue({ ...board(), readyOrders: [], runs: [detail] });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Return Driver One' }));
  expect(sendDispatchCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm return' }));
  await waitFor(() => {
    expect(sendDispatchCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDispatchCommand).mock.calls[0]?.[0].command).toEqual({
    type: 'RETURN',
    runId,
    expectedVersion: 2,
  });
});
it('retains a committed request if its acknowledgement arrives after sign-out/unmount', async () => {
  let finish: (value: { runId: string; version: number }) => void = () => undefined;
  vi.mocked(sendDispatchCommand).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const first = mount();
  await selectGroup();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm departure' }));
  const prefix = dispatchPendingKey(employeeId, 'device'),
    saved = readDispatchPending(prefix);
  expect(saved).toBeDefined();
  first.unmount();
  await act(() => {
    finish({ runId, version: 1 });
    return Promise.resolve();
  });
  expect(readDispatchPending(prefix)).toEqual(saved);
});
it('purges a late authorization denial even after its paired request already failed', async () => {
  mount();
  await screen.findByText(/Guest 1/);
  const refresh = vi.mocked(openDispatchBoardFeed).mock.calls[0]?.[0].onRefresh;
  if (!refresh) throw new Error('Missing refresh');
  let deny: (reason: unknown) => void = () => undefined;
  vi.mocked(getDispatchBoard).mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      deny = reject;
    }),
  );
  vi.mocked(getDriverRoster).mockRejectedValueOnce(
    new ApiError(0, 'NETWORK', 'Roster network failure'),
  );
  await act(() => {
    refresh();
    return Promise.resolve();
  });
  await screen.findAllByText('Cannot reach the hub. Check the network and try again.');
  await act(() => {
    refresh();
    return Promise.resolve();
  });
  await screen.findByText(/Guest 1/);
  await act(() => {
    deny(new ApiError(403, 'PERMISSION_DENIED', 'Access removed'));
    return Promise.resolve();
  });
  expect(screen.queryByText(/Guest 1/)).toBeNull();
  await screen.findByText('Access removed');
});
it('a driver with no driver shift says so, and never "not clocked in" (D-4)', async () => {
  // "Clocked in" is the time clock (Q-82). A driver who punched in but has no driver shift
  // yet used to read "Not clocked in" here.
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [{ employeeId, name: 'Driver One', eligible: true, shift: null }],
    truncated: false,
  });
  mount();
  await screen.findByRole('button', { name: 'Choose Driver One' });
  await screen.findByText('No driver shift yet');
  expect(screen.queryByText('Not clocked in')).toBeNull();
});
it('never offers a driver whose active run is outside the displayed board', async () => {
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE', activeRunId: runId },
      },
    ],
    truncated: false,
  });
  mount();
  expect(
    (await screen.findByRole<HTMLButtonElement>('button', { name: 'Choose Driver One' })).disabled,
  ).toBe(true);
  await screen.findByText('On a delivery run');
});
it('advances late warnings from hub time without background REST polling', async () => {
  const next = board();
  next.readyOrders = next.readyOrders.map((o) => ({ ...o, promisedAt: '2026-11-08T20:00:10Z' }));
  vi.mocked(getDispatchBoard).mockResolvedValue(next);
  vi.useFakeTimers();
  try {
    await act(() => {
      mount();
      return Promise.resolve();
    });
    expect(screen.queryByText(/Late/)).toBeNull();
    const reads = vi.mocked(getDispatchBoard).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(screen.getAllByText(/Late/).length).toBeGreaterThan(0);
    expect(getDispatchBoard).toHaveBeenCalledTimes(reads);
  } finally {
    vi.useRealTimers();
  }
});
